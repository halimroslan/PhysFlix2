-- Security Audit Hardening Migration (2026-12-08)
-- Non-destructive, idempotent database-layer security hardening for PhysFlix SPM.
-- Fixes:
--   C-01: Restrict public.profiles SELECT to row owner or verified superadmin (stops mass PII leak).
--   C-02: Prevent clients from modifying is_premium / premium_* / email on public.profiles.
--   C-05: Lock down public.video_stats (revoke anon/authenticated direct writes & deletes; route via RPCs).
--   H-02: Revoke excessive GRANT ALL / TRUNCATE / DELETE / TRIGGER from anon & authenticated;
--         harden handle_new_user() search_path & execute grants; enforce user_activity integrity.

BEGIN;

-- 1. Verified SuperAdmin helper (strictly checks verified auth.users email, never JWT metadata or profiles).
--    NOTE: Teacher approvals remain strictly restricted to is_teacher_approver() (two designated developers only).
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
  );
$$;

REVOKE ALL ON FUNCTION public.is_verified_superadmin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_verified_superadmin() TO authenticated;

-- 2. Harden public.handle_new_user() trigger function (lock search_path and revoke direct execution).
ALTER FUNCTION public.handle_new_user() SET search_path = '';
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;

-- 3. Harden public.profiles (PII isolation + immutable billing/email columns for client roles).
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.profiles TO authenticated;
GRANT INSERT (id, email, display_name, photo_url, phone_number, last_login) ON public.profiles TO authenticated;
GRANT UPDATE (id, email, display_name, photo_url, phone_number, last_login) ON public.profiles TO authenticated;

DROP POLICY IF EXISTS "Public profiles are viewable by authenticated users" ON public.profiles;
DROP POLICY IF EXISTS "Users can insert their own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS "profiles_select_own_or_admin" ON public.profiles;
DROP POLICY IF EXISTS "profiles_insert_own" ON public.profiles;
DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;

CREATE POLICY "profiles_select_own_or_admin" ON public.profiles
  FOR SELECT TO authenticated
  USING (auth.uid() = id OR public.is_verified_superadmin());

CREATE POLICY "profiles_insert_own" ON public.profiles
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = id);

CREATE POLICY "profiles_update_own" ON public.profiles
  FOR UPDATE TO authenticated
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id);

-- Defense-in-depth trigger: client roles (anon/authenticated) can never tamper with premium columns or spoof email.
CREATE OR REPLACE FUNCTION public.protect_profile_sensitive_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  verified_email text;
BEGIN
  IF current_setting('role', true) IN ('anon', 'authenticated')
     OR current_user IN ('anon', 'authenticated') THEN
    SELECT email INTO verified_email FROM auth.users WHERE id = NEW.id;
    IF verified_email IS NOT NULL THEN
      NEW.email := verified_email;
    END IF;

    IF TG_OP = 'INSERT' THEN
      NEW.is_premium := false;
      NEW.premium_activated_at := NULL;
      NEW.premium_expires_at := NULL;
      NEW.premium_billcode := NULL;
      NEW.premium_order_id := NULL;
    ELSIF TG_OP = 'UPDATE' THEN
      NEW.id := OLD.id;
      IF NOT (
        OLD.is_premium = true
        AND NEW.is_premium = false
        AND OLD.premium_expires_at IS NOT NULL
        AND OLD.premium_expires_at <= now()
      ) THEN
        NEW.is_premium := OLD.is_premium;
      END IF;
      NEW.premium_activated_at := OLD.premium_activated_at;
      NEW.premium_expires_at := OLD.premium_expires_at;
      NEW.premium_billcode := OLD.premium_billcode;
      NEW.premium_order_id := OLD.premium_order_id;
      NEW.created_at := OLD.created_at;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_profile_sensitive_columns() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS profiles_protect_sensitive_columns ON public.profiles;
CREATE TRIGGER profiles_protect_sensitive_columns
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_profile_sensitive_columns();

-- Safe RPC allowing a user's client to mark ONLY their own elapsed premium subscription as expired.
CREATE OR REPLACE FUNCTION public.expire_own_premium_if_elapsed()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  updated_count integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sila log masuk semula.' USING ERRCODE = '42501';
  END IF;

  UPDATE public.profiles
  SET is_premium = false
  WHERE id = auth.uid()
    AND is_premium = true
    AND premium_expires_at IS NOT NULL
    AND premium_expires_at <= now();

  GET DIAGNOSTICS updated_count = ROW_COUNT;
  RETURN updated_count > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_own_premium_if_elapsed() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expire_own_premium_if_elapsed() TO authenticated;

-- 4. Harden public.user_activity (revoke anon/DELETE/TRUNCATE, restrict policies to authenticated, protect trial & size).
ALTER TABLE public.user_activity ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_activity FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.user_activity TO authenticated;

DROP POLICY IF EXISTS "Users can view own activity" ON public.user_activity;
DROP POLICY IF EXISTS "Users can insert own activity" ON public.user_activity;
DROP POLICY IF EXISTS "Users can update own activity" ON public.user_activity;
DROP POLICY IF EXISTS "user_activity_select_own" ON public.user_activity;
DROP POLICY IF EXISTS "user_activity_insert_own" ON public.user_activity;
DROP POLICY IF EXISTS "user_activity_update_own" ON public.user_activity;

CREATE POLICY "user_activity_select_own" ON public.user_activity
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "user_activity_insert_own" ON public.user_activity
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "user_activity_update_own" ON public.user_activity
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE OR REPLACE FUNCTION public.protect_user_activity_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  payload_bytes integer;
  existing_trial jsonb;
  now_ts timestamptz := now();
BEGIN
  IF current_setting('role', true) IN ('anon', 'authenticated')
     OR current_user IN ('anon', 'authenticated') THEN
    payload_bytes :=
      COALESCE(pg_column_size(NEW.bookmarks), 0) +
      COALESCE(pg_column_size(NEW.watch_history), 0) +
      COALESCE(pg_column_size(NEW.video_stats), 0) +
      COALESCE(pg_column_size(NEW.quiz_results), 0);

    IF payload_bytes > 524288 THEN
      RAISE EXCEPTION 'Saiz data aktiviti melebihi had yang dibenarkan.' USING ERRCODE = '22023';
    END IF;

    IF TG_OP = 'UPDATE' THEN
      NEW.user_id := OLD.user_id;
      existing_trial := OLD.video_stats -> 't5_free_trial';
      IF existing_trial IS NOT NULL AND existing_trial <> 'null'::jsonb THEN
        -- Once a 6-month trial has started, lock its window so it cannot be reset or extended.
        NEW.video_stats := jsonb_set(
          COALESCE(NEW.video_stats, '{}'::jsonb),
          '{t5_free_trial}',
          existing_trial,
          true
        );
      ELSIF NEW.video_stats ? 't5_free_trial' THEN
        -- First-time trial activation: stamp authoritative server start and 6-month expiry.
        NEW.video_stats := jsonb_set(
          NEW.video_stats,
          '{t5_free_trial}',
          jsonb_build_object(
            'started_at', to_char(now_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'expires_at', to_char((now_ts + interval '6 months') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'is_active', true
          ),
          true
        );
      END IF;
    ELSIF TG_OP = 'INSERT' AND NEW.video_stats ? 't5_free_trial' THEN
      NEW.video_stats := jsonb_set(
        NEW.video_stats,
        '{t5_free_trial}',
        jsonb_build_object(
          'started_at', to_char(now_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'expires_at', to_char((now_ts + interval '6 months') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'is_active', true
        ),
        true
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_user_activity_integrity() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS user_activity_protect_integrity ON public.user_activity;
CREATE TRIGGER user_activity_protect_integrity
  BEFORE INSERT OR UPDATE ON public.user_activity
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_user_activity_integrity();

-- 5. Harden public.video_stats (stop unauthenticated wipe, arbitrary writes, and raw qa_q email reads).
ALTER TABLE public.video_stats ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.video_stats FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.video_stats TO authenticated;

DROP POLICY IF EXISTS "Allow public read on video_stats" ON public.video_stats;
DROP POLICY IF EXISTS "Allow public insert/update on video_stats" ON public.video_stats;
DROP POLICY IF EXISTS "video_stats_select_authenticated" ON public.video_stats;

CREATE POLICY "video_stats_select_authenticated" ON public.video_stats
  FOR SELECT TO authenticated
  USING (id NOT LIKE 'qa_%' OR public.is_verified_superadmin());

-- Controlled RPCs for video view/like stats (atomic, authenticated-only, cannot touch qa_% rows).
CREATE OR REPLACE FUNCTION public.increment_video_view(p_video_id text)
RETURNS TABLE(likes integer, views integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  clean_id text := btrim(COALESCE(p_video_id, ''));
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sila log masuk semula.' USING ERRCODE = '42501';
  END IF;
  IF clean_id = '' OR char_length(clean_id) > 120 OR clean_id LIKE 'qa_%' OR clean_id !~ '^[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'ID video tidak sah.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.video_stats (id, likes, views, updated_at)
  VALUES (clean_id, 0, 1, now())
  ON CONFLICT (id) DO UPDATE
    SET views = COALESCE(public.video_stats.views, 0) + 1,
        updated_at = now();

  RETURN QUERY
    SELECT v.likes, v.views FROM public.video_stats v WHERE v.id = clean_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.toggle_video_like(p_video_id text, p_delta integer)
RETURNS TABLE(likes integer, views integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  clean_id text := btrim(COALESCE(p_video_id, ''));
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sila log masuk semula.' USING ERRCODE = '42501';
  END IF;
  IF clean_id = '' OR char_length(clean_id) > 120 OR clean_id LIKE 'qa_%' OR clean_id !~ '^[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'ID video tidak sah.' USING ERRCODE = '22023';
  END IF;
  IF p_delta IS NULL OR p_delta NOT IN (-1, 1) THEN
    RAISE EXCEPTION 'Perubahan suka tidak sah.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.video_stats (id, likes, views, updated_at)
  VALUES (clean_id, GREATEST(0, p_delta), 0, now())
  ON CONFLICT (id) DO UPDATE
    SET likes = GREATEST(0, COALESCE(public.video_stats.likes, 0) + p_delta),
        updated_at = now();

  RETURN QUERY
    SELECT v.likes, v.views FROM public.video_stats v WHERE v.id = clean_id;
END;
$$;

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
  RETURN deleted_count;
END;
$$;

-- Controlled Q&A RPCs (for environments before/alongside service_role; blocks wildcard injection & unauthorized delete).
CREATE OR REPLACE FUNCTION public.list_qa_video_rows(p_video_id text DEFAULT NULL)
RETURNS TABLE(id text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
STABLE
AS $$
DECLARE
  clean_vid text;
  escaped_vid text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sila log masuk semula.' USING ERRCODE = '42501';
  END IF;

  IF p_video_id IS NULL THEN
    IF NOT public.is_verified_superadmin() THEN
      RAISE EXCEPTION 'Hanya Superadmin dibenarkan memuatkan semua rekod Q&A.' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      SELECT v.id FROM public.video_stats v WHERE v.id LIKE 'qa_q:%';
    RETURN;
  END IF;

  clean_vid := btrim(p_video_id);
  IF clean_vid = '' OR char_length(clean_vid) > 120 OR clean_vid !~ '^[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'ID video tidak sah.' USING ERRCODE = '22023';
  END IF;

  escaped_vid := replace(replace(replace(clean_vid, '\', '\\'), '%', '\%'), '_', '\_');
  RETURN QUERY
    SELECT v.id FROM public.video_stats v WHERE v.id LIKE ('qa_q:' || escaped_vid || ':%') ESCAPE '\';
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_qa_video_row(
  p_video_id text,
  p_question_id text,
  p_payload jsonb,
  p_likes integer DEFAULT 0
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  clean_vid text := btrim(COALESCE(p_video_id, ''));
  clean_qid text := btrim(COALESCE(p_question_id, ''));
  escaped_prefix text;
  sanitized_payload jsonb;
  sanitized_replies jsonb := '[]'::jsonb;
  reply_elem jsonb;
  caller_is_admin boolean := public.is_verified_superadmin();
  row_id text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sila log masuk semula.' USING ERRCODE = '42501';
  END IF;
  IF clean_vid = '' OR char_length(clean_vid) > 120 OR clean_vid !~ '^[A-Za-z0-9_-]+$'
     OR clean_qid = '' OR char_length(clean_qid) > 120 OR clean_qid !~ '^[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'Parameter Q&A tidak sah.' USING ERRCODE = '22023';
  END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' OR pg_column_size(p_payload) > 32768 THEN
    RAISE EXCEPTION 'Kandungan Q&A tidak sah.' USING ERRCODE = '22023';
  END IF;
  IF p_likes IS NULL OR p_likes < 0 OR p_likes > 1000000 THEN
    RAISE EXCEPTION 'Bilangan suka tidak sah.' USING ERRCODE = '22023';
  END IF;

  -- Strip authorEmail from question payload and enforce role integrity for non-superadmins.
  sanitized_payload := (p_payload - 'authorEmail') || jsonb_build_object('id', clean_qid, 'videoId', clean_vid);
  IF NOT caller_is_admin AND (sanitized_payload->>'authorRole') = 'guru' THEN
    sanitized_payload := sanitized_payload || jsonb_build_object('authorRole', 'pelajar');
  END IF;

  IF jsonb_typeof(sanitized_payload->'replies') = 'array' THEN
    FOR reply_elem IN SELECT value FROM jsonb_array_elements(sanitized_payload->'replies') LOOP
      IF jsonb_typeof(reply_elem) = 'object' THEN
        reply_elem := reply_elem - 'authorEmail';
        IF NOT caller_is_admin AND COALESCE((reply_elem->>'isAi')::boolean, false) = false THEN
          reply_elem := reply_elem || jsonb_build_object('isSuperadmin', false, 'isVerified', false);
          IF (reply_elem->>'authorRole') = 'guru' THEN
            reply_elem := reply_elem || jsonb_build_object('authorRole', 'pelajar');
          END IF;
        END IF;
        sanitized_replies := sanitized_replies || jsonb_build_array(reply_elem);
      END IF;
    END LOOP;
  END IF;
  sanitized_payload := sanitized_payload || jsonb_build_object('replies', sanitized_replies);

  escaped_prefix :=
    'qa_q:' ||
    replace(replace(replace(clean_vid, '\', '\\'), '%', '\%'), '_', '\_') ||
    ':' ||
    replace(replace(replace(clean_qid, '\', '\\'), '%', '\%'), '_', '\_') ||
    ':%';

  row_id := 'qa_q:' || clean_vid || ':' || clean_qid || ':' || sanitized_payload::text;
  IF char_length(row_id) > 36000 THEN
    RAISE EXCEPTION 'Saiz rekod Q&A melebihi had.' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.video_stats WHERE id LIKE escaped_prefix ESCAPE '\';
  INSERT INTO public.video_stats (id, likes, views, updated_at)
  VALUES (row_id, p_likes, 0, now())
  ON CONFLICT (id) DO UPDATE
    SET likes = EXCLUDED.likes,
        updated_at = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_qa_video_row(p_video_id text, p_question_id text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  clean_vid text := btrim(COALESCE(p_video_id, ''));
  clean_qid text := btrim(COALESCE(p_question_id, ''));
  escaped_prefix text;
  deleted_count integer;
BEGIN
  IF NOT public.is_verified_superadmin() THEN
    RAISE EXCEPTION 'Akses ditolak: Hanya Superadmin dibenarkan memadam komen.' USING ERRCODE = '42501';
  END IF;
  IF clean_vid = '' OR char_length(clean_vid) > 120 OR clean_vid !~ '^[A-Za-z0-9_-]+$'
     OR clean_qid = '' OR char_length(clean_qid) > 120 OR clean_qid !~ '^[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'Parameter Q&A tidak sah.' USING ERRCODE = '22023';
  END IF;

  escaped_prefix :=
    'qa_q:' ||
    replace(replace(replace(clean_vid, '\', '\\'), '%', '\%'), '_', '\_') ||
    ':' ||
    replace(replace(replace(clean_qid, '\', '\\'), '%', '\%'), '_', '\_') ||
    ':%';

  DELETE FROM public.video_stats WHERE id LIKE escaped_prefix ESCAPE '\';
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION
  public.increment_video_view(text),
  public.toggle_video_like(text, integer),
  public.reset_video_stats(),
  public.list_qa_video_rows(text),
  public.upsert_qa_video_row(text, text, jsonb, integer),
  public.delete_qa_video_row(text, text)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.increment_video_view(text),
  public.toggle_video_like(text, integer),
  public.reset_video_stats(),
  public.list_qa_video_rows(text),
  public.upsert_qa_video_row(text, text, jsonb, integer),
  public.delete_qa_video_row(text, text)
TO authenticated;

COMMIT;
