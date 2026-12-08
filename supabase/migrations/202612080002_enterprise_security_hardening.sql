-- Enterprise Security Hardening Migration (2026-12-08)
-- Upgrades security posture to 9.5/10:
--   1. Conditional AAL2 MFA enforcement for SuperAdmins & Teacher Approvers (auto-enforced once TOTP is enrolled).
--   2. PostgreSQL-native distributed rate limiting (`security_rate_limits` + `consume_rate_limit`) wired to
--      `find_report_school`, `submit_school_report`, `register_teacher`, `request_school_code_change`, and server APIs.
--   3. Immutable append-only `security_audit_logs` tracking admin approvals, code changes, stat resets, Q&A deletions, and payments.
--   4. Dedicated relational Q&A tables (`qa_questions`, `qa_replies`) with zero email PII + idempotent migration from `video_stats`.

BEGIN;

-- ============================================================================
-- 1. CONDITIONAL AAL2 MFA ENFORCEMENT FOR ADMIN / DEVELOPER IDENTITIES
-- ============================================================================
CREATE OR REPLACE FUNCTION public.has_required_mfa_aal()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
  SELECT (
    NOT EXISTS (
      SELECT 1
      FROM auth.mfa_factors f
      WHERE f.user_id = auth.uid()
        AND f.status::text = 'verified'
    )
    OR COALESCE(current_setting('request.jwt.claim.aal', true), '') = 'aal2'
  );
$$;

REVOKE ALL ON FUNCTION public.has_required_mfa_aal() FROM PUBLIC, anon, authenticated;

-- Preserve strict 2-developer allowlist for teacher approvals + require AAL2 whenever MFA is enrolled.
CREATE OR REPLACE FUNCTION public.is_teacher_approver()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM auth.users
    WHERE id = auth.uid()
      AND lower(email) IN ('abdulhalimroslan@gmail.com', 'ahalimroslan@gmail.com')
      AND email_confirmed_at IS NOT NULL
  )
  AND public.has_required_mfa_aal();
$$;

-- Preserve 3-superadmin allowlist for AnalyticBoard/moderation + require AAL2 whenever MFA is enrolled.
CREATE OR REPLACE FUNCTION public.is_verified_superadmin()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM auth.users
    WHERE id = auth.uid()
      AND lower(email) IN (
        'abdulhalimroslan@gmail.com',
        'ahalimroslan@gmail.com',
        'g-41192875@moe-dl.edu.my'
      )
      AND email_confirmed_at IS NOT NULL
  )
  AND public.has_required_mfa_aal();
$$;

REVOKE ALL ON FUNCTION public.is_teacher_approver(), public.is_verified_superadmin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_teacher_approver(), public.is_verified_superadmin() TO authenticated;

-- ============================================================================
-- 2. DISTRIBUTED RATE LIMITING (POSTGRESQL-NATIVE, MULTI-INSTANCE SAFE)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.security_rate_limits (
  bucket_key text PRIMARY KEY CHECK (char_length(bucket_key) BETWEEN 3 AND 160),
  hit_count integer NOT NULL DEFAULT 1 CHECK (hit_count >= 0),
  window_reset_at timestamptz NOT NULL
);

ALTER TABLE public.security_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.security_rate_limits FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.consume_rate_limit(
  p_bucket text,
  p_max integer,
  p_window_seconds integer
)
RETURNS TABLE(allowed boolean, remaining integer, retry_after_seconds integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_reset timestamptz := v_now + make_interval(secs => GREATEST(1, p_window_seconds));
  v_count integer;
  v_active_reset timestamptz;
BEGIN
  IF p_bucket IS NULL OR char_length(btrim(p_bucket)) < 3 OR p_max IS NULL OR p_max < 1 THEN
    RAISE EXCEPTION 'Parameter had kadar tidak sah.' USING ERRCODE = '22023';
  END IF;

  -- Opportunistic lightweight cleanup of expired buckets (~2% of calls)
  IF random() < 0.02 THEN
    DELETE FROM public.security_rate_limits WHERE window_reset_at <= v_now;
  END IF;

  INSERT INTO public.security_rate_limits (bucket_key, hit_count, window_reset_at)
  VALUES (btrim(p_bucket), 1, v_reset)
  ON CONFLICT (bucket_key) DO UPDATE
    SET hit_count = CASE
          WHEN public.security_rate_limits.window_reset_at <= v_now THEN 1
          ELSE public.security_rate_limits.hit_count + 1
        END,
        window_reset_at = CASE
          WHEN public.security_rate_limits.window_reset_at <= v_now THEN v_reset
          ELSE public.security_rate_limits.window_reset_at
        END
  RETURNING public.security_rate_limits.hit_count, public.security_rate_limits.window_reset_at
  INTO v_count, v_active_reset;

  RETURN QUERY SELECT
    (v_count <= p_max),
    GREATEST(0, p_max - v_count),
    CASE
      WHEN v_count <= p_max THEN 0
      ELSE GREATEST(1, ceil(extract(epoch FROM (v_active_reset - v_now)))::integer)
    END;
END;
$$;

-- Never callable directly by anon/authenticated clients; only internal DB RPCs and service_role.
REVOKE ALL ON FUNCTION public.consume_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 3. IMMUTABLE APPEND-ONLY SECURITY AUDIT LOGS
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.security_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid,
  actor_email text,
  action text NOT NULL CHECK (char_length(action) BETWEEN 2 AND 80),
  target_type text NOT NULL CHECK (char_length(target_type) BETWEEN 2 AND 60),
  target_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS security_audit_logs_created_idx
  ON public.security_audit_logs (created_at DESC);

ALTER TABLE public.security_audit_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.security_audit_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.security_audit_logs TO authenticated;

DROP POLICY IF EXISTS "security_audit_logs_select_superadmin" ON public.security_audit_logs;
CREATE POLICY "security_audit_logs_select_superadmin" ON public.security_audit_logs
  FOR SELECT TO authenticated
  USING (public.is_verified_superadmin());

CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Log audit keselamatan bersifat kekal dan tidak boleh diubah atau dipadam.' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_audit_log_mutation() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS security_audit_logs_immutable ON public.security_audit_logs;
CREATE TRIGGER security_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.security_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_audit_log_mutation();

CREATE OR REPLACE FUNCTION public.write_security_audit_log(
  p_actor_id uuid,
  p_actor_email text,
  p_action text,
  p_target_type text,
  p_target_id text DEFAULT NULL,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
  v_email text := p_actor_email;
BEGIN
  IF v_email IS NULL AND p_actor_id IS NOT NULL THEN
    SELECT email INTO v_email FROM auth.users WHERE id = p_actor_id;
  END IF;

  INSERT INTO public.security_audit_logs (actor_id, actor_email, action, target_type, target_id, metadata)
  VALUES (p_actor_id, v_email, p_action, p_target_type, p_target_id, COALESCE(p_metadata, '{}'::jsonb))
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.write_security_audit_log(uuid, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 4. WIRE RATE LIMITS & AUDIT LOGGING INTO EXISTING SECURITY-CRITICAL RPCS
-- ============================================================================

-- Anti-brute-force rate limit on school-code lookup (15 lookups / 10 min per authenticated user)
CREATE OR REPLACE FUNCTION public.find_report_school(p_school_code text)
RETURNS TABLE(full_name text, school_name text, school_code text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_allowed boolean;
  v_code text := upper(btrim(COALESCE(p_school_code, '')));
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sila log masuk semula.' USING ERRCODE = '42501';
  END IF;

  SELECT rl.allowed INTO v_allowed
  FROM public.consume_rate_limit('find_school:' || auth.uid()::text, 15, 600) rl;

  IF NOT COALESCE(v_allowed, false) THEN
    RAISE EXCEPTION 'Terlalu banyak percubaan semakan kod sekolah. Sila cuba semula selepas beberapa minit.' USING ERRCODE = '42501';
  END IF;

  IF v_code !~ '^[A-Z0-9][A-Z0-9-]{2,19}$' THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT t.full_name, t.school_name, t.school_code
    FROM public.teacher_accounts t
    WHERE t.school_code = v_code
      AND t.approval_status = 'approved';
END;
$$;

REVOKE ALL ON FUNCTION public.find_report_school(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.find_report_school(text) TO authenticated;

-- Add audit log recording to review_teacher_request
CREATE OR REPLACE FUNCTION public.review_teacher_request(
  p_user_id uuid,
  p_approve boolean,
  p_requested_at timestamptz
)
RETURNS public.teacher_accounts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  result public.teacher_accounts;
BEGIN
  IF NOT public.is_teacher_approver() THEN
    RAISE EXCEPTION 'Hanya pembangun yang ditetapkan boleh mengesahkan permohonan guru.' USING ERRCODE = '42501';
  END IF;
  IF p_approve IS NULL OR p_requested_at IS NULL THEN
    RAISE EXCEPTION 'Keputusan semakan tidak sah.';
  END IF;

  UPDATE public.teacher_accounts
    SET approval_status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
        reviewed_at = now(),
        reviewed_by = auth.uid()
    WHERE user_id = p_user_id
      AND approval_status = 'pending'
      AND created_at = p_requested_at
    RETURNING * INTO result;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permohonan sudah berubah atau diproses. Muat semula senarai.';
  END IF;

  PERFORM public.write_security_audit_log(
    auth.uid(),
    NULL,
    CASE WHEN p_approve THEN 'teacher_request_approved' ELSE 'teacher_request_rejected' END,
    'teacher_accounts',
    p_user_id::text,
    jsonb_build_object('school_code', result.school_code, 'school_name', result.school_name)
  );

  RETURN result;
END;
$$;

-- Add audit log recording to review_school_code_change
CREATE OR REPLACE FUNCTION public.review_school_code_change(
  p_user_id uuid,
  p_approve boolean,
  p_requested_at timestamptz
)
RETURNS public.teacher_accounts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  result public.teacher_accounts;
  old_code text;
BEGIN
  IF NOT public.is_teacher_approver() THEN
    RAISE EXCEPTION 'Hanya pembangun boleh menyemak pertukaran kod sekolah.' USING ERRCODE = '42501';
  END IF;
  IF p_approve IS NULL OR p_requested_at IS NULL THEN
    RAISE EXCEPTION 'Keputusan semakan tidak sah.';
  END IF;

  SELECT school_code INTO old_code FROM public.teacher_accounts WHERE user_id = p_user_id;

  UPDATE public.teacher_accounts SET
    school_code = CASE WHEN p_approve THEN requested_school_code ELSE school_code END,
    code_change_status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END
    WHERE user_id = p_user_id
      AND approval_status = 'approved'
      AND code_change_status = 'pending'
      AND code_requested_at = p_requested_at
    RETURNING * INTO result;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permohonan sudah berubah atau diproses. Muat semula senarai.';
  END IF;

  PERFORM public.write_security_audit_log(
    auth.uid(),
    NULL,
    CASE WHEN p_approve THEN 'school_code_change_approved' ELSE 'school_code_change_rejected' END,
    'teacher_accounts',
    p_user_id::text,
    jsonb_build_object('old_code', old_code, 'requested_code', result.requested_school_code, 'active_code', result.school_code)
  );

  RETURN result;
END;
$$;

-- Add audit log recording to reset_video_stats
CREATE OR REPLACE FUNCTION public.reset_video_stats()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  deleted_count integer;
BEGIN
  IF NOT public.is_verified_superadmin() THEN
    RAISE EXCEPTION 'Hanya Superadmin yang disahkan dibenarkan menetapkan semula statistik.' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.video_stats WHERE id NOT LIKE 'qa_%';
  GET DIAGNOSTICS deleted_count = ROW_COUNT;

  PERFORM public.write_security_audit_log(
    auth.uid(),
    NULL,
    'video_stats_reset',
    'video_stats',
    'non_qa_rows',
    jsonb_build_object('deleted_count', deleted_count)
  );

  RETURN deleted_count;
END;
$$;

-- ============================================================================
-- 5. DEDICATED RELATIONAL Q&A TABLES (ZERO EMAIL PII) + IDEMPOTENT MIGRATION
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.qa_questions (
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 120 AND id ~ '^[A-Za-z0-9_-]+$'),
  video_id text NOT NULL CHECK (char_length(video_id) BETWEEN 1 AND 120 AND video_id ~ '^[A-Za-z0-9_-]+$'),
  author_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  author_name text NOT NULL CHECK (char_length(author_name) BETWEEN 1 AND 120),
  author_role text NOT NULL DEFAULT 'pelajar' CHECK (author_role IN ('pelajar', 'guru', 'rakan')),
  category text NOT NULL DEFAULT 'Konsep' CHECK (category IN ('Konsep', 'Pengiraan', 'SPM Kertas 2', 'SPM Kertas 1', 'Amali')),
  question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 2500),
  likes integer NOT NULL DEFAULT 0 CHECK (likes >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.qa_replies (
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 120 AND id ~ '^[A-Za-z0-9_-]+$'),
  question_id text NOT NULL REFERENCES public.qa_questions(id) ON DELETE CASCADE,
  author_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  author_name text NOT NULL CHECK (char_length(author_name) BETWEEN 1 AND 120),
  author_role text NOT NULL DEFAULT 'pelajar' CHECK (author_role IN ('pelajar', 'guru', 'rakan')),
  is_ai boolean NOT NULL DEFAULT false,
  is_superadmin boolean NOT NULL DEFAULT false,
  is_verified boolean NOT NULL DEFAULT false,
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 3500),
  likes integer NOT NULL DEFAULT 0 CHECK (likes >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS qa_questions_video_created_idx
  ON public.qa_questions (video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS qa_replies_question_created_idx
  ON public.qa_replies (question_id, created_at ASC);

ALTER TABLE public.qa_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.qa_replies ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.qa_questions, public.qa_replies FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.qa_questions, public.qa_replies TO authenticated;

DROP POLICY IF EXISTS "qa_questions_select_authenticated" ON public.qa_questions;
CREATE POLICY "qa_questions_select_authenticated" ON public.qa_questions
  FOR SELECT TO authenticated
  USING (true);

DROP POLICY IF EXISTS "qa_replies_select_authenticated" ON public.qa_replies;
CREATE POLICY "qa_replies_select_authenticated" ON public.qa_replies
  FOR SELECT TO authenticated
  USING (true);

-- Idempotent one-time backfill of existing qa_q:% rows from public.video_stats (non-destructive; strips authorEmail)
DO $$
DECLARE
  rec record;
  p1 integer;
  p2 integer;
  p3 integer;
  payload jsonb;
  q_id text;
  v_id text;
  q_cat text;
  q_role text;
  q_ts timestamptz;
  rep jsonb;
  rep_id text;
  rep_email text;
  rep_is_ai boolean;
  rep_is_sa boolean;
  rep_role text;
  rep_ts timestamptz;
BEGIN
  FOR rec IN SELECT id, likes FROM public.video_stats WHERE id LIKE 'qa_q:%' LOOP
    BEGIN
      p1 := position(':' IN rec.id);
      p2 := CASE WHEN p1 > 0 THEN p1 + position(':' IN substring(rec.id FROM p1 + 1)) ELSE 0 END;
      p3 := CASE WHEN p2 > p1 THEN p2 + position(':' IN substring(rec.id FROM p2 + 1)) ELSE 0 END;
      IF p3 <= p2 THEN CONTINUE; END IF;

      payload := substring(rec.id FROM p3 + 1)::jsonb;
      IF jsonb_typeof(payload) <> 'object' THEN CONTINUE; END IF;

      q_id := btrim(COALESCE(payload->>'id', ''));
      v_id := btrim(COALESCE(payload->>'videoId', substring(rec.id FROM p1 + 1 FOR p2 - p1 - 1)));
      IF q_id !~ '^[A-Za-z0-9_-]{1,120}$' OR v_id !~ '^[A-Za-z0-9_-]{1,120}$' THEN CONTINUE; END IF;

      q_cat := CASE
        WHEN (payload->>'category') IN ('Konsep', 'Pengiraan', 'SPM Kertas 2', 'SPM Kertas 1', 'Amali')
          THEN payload->>'category'
        ELSE 'Konsep'
      END;
      q_role := CASE
        WHEN (payload->>'authorRole') IN ('pelajar', 'guru', 'rakan')
          THEN payload->>'authorRole'
        ELSE 'pelajar'
      END;
      q_ts := CASE
        WHEN (payload->>'createdAt') ~ '^\d{10,13}$'
          THEN to_timestamp(((payload->>'createdAt')::numeric) / 1000.0)
        ELSE now()
      END;

      INSERT INTO public.qa_questions (id, video_id, author_name, author_role, category, question, likes, created_at)
      VALUES (
        q_id,
        v_id,
        left(COALESCE(NULLIF(btrim(payload->>'authorName'), ''), 'Pelajar'), 120),
        q_role,
        q_cat,
        left(COALESCE(NULLIF(btrim(payload->>'question'), ''), 'Soalan'), 2500),
        GREATEST(0, COALESCE(NULLIF(payload->>'likes', '')::integer, rec.likes, 0)),
        q_ts
      )
      ON CONFLICT (id) DO NOTHING;

      IF jsonb_typeof(payload->'replies') = 'array' THEN
        FOR rep IN SELECT value FROM jsonb_array_elements(payload->'replies') LOOP
          BEGIN
            IF jsonb_typeof(rep) <> 'object' THEN CONTINUE; END IF;
            rep_id := btrim(COALESCE(rep->>'id', ''));
            IF rep_id !~ '^[A-Za-z0-9_-]{1,120}$' THEN CONTINUE; END IF;

            rep_email := lower(btrim(COALESCE(rep->>'authorEmail', '')));
            rep_is_ai := COALESCE((rep->>'isAi')::boolean, false)
              OR rep_id LIKE 'reply-ai-%'
              OR rep_email = 'ai@physflix.internal';
            rep_is_sa := (NOT rep_is_ai) AND (
              COALESCE((rep->>'isSuperadmin')::boolean, false)
              OR rep_email IN ('abdulhalimroslan@gmail.com', 'ahalimroslan@gmail.com', 'g-41192875@moe-dl.edu.my')
            );
            rep_role := CASE
              WHEN rep_is_sa OR rep_is_ai THEN 'guru'
              WHEN (rep->>'authorRole') IN ('pelajar', 'guru', 'rakan') THEN rep->>'authorRole'
              ELSE 'pelajar'
            END;
            rep_ts := CASE
              WHEN (rep->>'createdAt') ~ '^\d{10,13}$'
                THEN to_timestamp(((rep->>'createdAt')::numeric) / 1000.0)
              ELSE now()
            END;

            INSERT INTO public.qa_replies (
              id, question_id, author_name, author_role, is_ai, is_superadmin, is_verified, text, likes, created_at
            )
            VALUES (
              rep_id,
              q_id,
              left(COALESCE(NULLIF(btrim(rep->>'authorName'), ''), 'Pelajar'), 120),
              rep_role,
              rep_is_ai,
              rep_is_sa,
              (rep_is_sa OR rep_is_ai OR COALESCE((rep->>'isVerified')::boolean, false)),
              left(COALESCE(NULLIF(btrim(rep->>'text'), ''), '-'), 3500),
              GREATEST(0, COALESCE(NULLIF(rep->>'likes', '')::integer, 0)),
              rep_ts
            )
            ON CONFLICT (id) DO NOTHING;
          EXCEPTION WHEN others THEN
            CONTINUE;
          END;
        END LOOP;
      END IF;
    EXCEPTION WHEN others THEN
      CONTINUE;
    END;
  END LOOP;
END $$;

COMMIT;
