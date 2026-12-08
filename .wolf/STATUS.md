# STATUS — PhysFlix SPM

Last updated: 2026-12-08

## ✅ Done
- Teacher requests from account menu: full name, school name and unique school code with Developer-approved change requests; pending/approved/rejected lifecycle.
- Only verified `abdulhalimroslan@gmail.com` and `ahalimroslan@gmail.com` can approve/reject via **Permohonan Akaun Guru** in Analytic Board; other superadmin accounts cannot review.
- Dashboard Guru shown after MyHomePhysics Lab only after approval. Teacher can check status; rejected requests can resubmit. Changed approved name/school requires reapproval.
- Minimal expandable report cards in Score Board and T4/T5 statistics retain school code, full name, class, stable PF-UUID, consent and explicit Send.
- Teacher dashboard reports are collapsed by default. Clicking student name/header expands or collapses video/quiz progress; name, class, ID, scope and timestamp remain visible. Native details/summary supports Enter/Space and mobile. Separate snapshots by all/T4/T5; resubmission updates same scope.
- Quiz results persist with timestamp reconciliation, account-isolated cache and safe remote sync.
- Application release `dca5a85` pushed to all three remotes; Vercel production deployment `dpl_5w5swjACfawKHctK2kSdjdX5hg2r` READY at https://physflix.vercel.app. Documentation handoff `f72f372` also pushed.
- **PRODUCTION DATABASE ACTIVE:** migrations `202611250001_teacher_reports.sql` and `202611250002_teacher_approval.sql` applied atomically to `yzurojadggyoxyxmmwof`, recorded in `supabase_migrations.schema_migrations`; PostgREST schema reload notified.
- Verified real production DB roles: registration pending, exact verified developer-only review, reject/resubmit/approve, stale-review rejection, student report submission/resubmission, correct video/quiz values, RLS isolation, reapproval access lock. Entire test transaction rolled back; no test fixtures retained.
- Anonymous REST requests now resolve the new RPCs and correctly return 401/42501 instead of missing-function PGRST202.
- Earlier checks passed: Next production build, TypeScript, focused ESLint, PGlite approval suite, mocked desktop/mobile UI including status refresh and report design.

## 🚀 Next quest
Monitor first real teacher request and student report through the live UI.

Acceptance:
1. Teacher submits actual name/school/code and sees pending status.
2. Developer logs in as `abdulhalimroslan@gmail.com` or `ahalimroslan@gmail.com`, opens Analytic Board → Permohonan Akaun Guru, reviews and approves/rejects.
3. Approved teacher sees dashboard; student sends name/class/ID/video/quiz statistics using school code.
4. Monitor first live submissions; no further migration/deployment required for activation.

## Context
- Supabase CLI login confirmed. Project PhysFlix ACTIVE_HEALTHY; designated developer already has verified application auth account.
- Management API SQL works without DB password: `supabase db query --linked --project-ref yzurojadggyoxyxmmwof --file <sql>`.
- Schema snapshot, atomic apply SQL, source migrations and rollback-only production verification SQL saved outside repo at `/Users/halimroslan/NEW CIDS SUITES PRO/PhysFlix-SPM-production-activation-20261125/`.
- No auth users/profiles changed by production tests. Test teacher/report records rolled back; no messages sent.
- Vercel project `physflix`, scope `abdulhalimroslan-3945s-projects`. DB-only activation needs no application redeploy.
- Remotes: origin PhysFlix4, physflix2-origin PhysFlix2, old-origin PhysicsSPMFlix; main. Supabase local `.temp` cache ignored.
- Existing legacy lint violations remain outside scope; no new application dependencies or product code changes this activation turn.

## Dashboard collapse update
- Student report disclosure implemented with native details/summary; no JS state or dependencies.
- Production build, focused ESLint and mocked desktop/mobile browser checks passed (default closed, click open/close, Enter/Space, independent reports, video/quiz values).

## Additional Developer — 2026-11-25
- Added `ahalimroslan@gmail.com` alongside existing developer to teacher-request UI and database approver allowlist. Both auth accounts confirmed verified in production.
- Migration `202611250003_second_developer.sql` applied atomically with migration history and schema reload; verified auth.users identity remains mandatory. Other superadmins receive no new permission.
- School-report checks, PGlite approval/RLS suite, focused ESLint and production build passed. Production permission checks passed for all existing auth identities, with spoofed JWT email rejected and anonymous execution disabled. Application commit `29d5912` pushed to all three remotes; Vercel production deployment `dpl_7n19t7pA2aZxLBgXPrfA25DCQbfp` READY at https://physflix.vercel.app.

## School-code change requests — 2026-11-28
- Approved teachers can request a new unique code in Menu akaun → Profil Guru → Mohon Tukar Kod Sekolah, check status, and revise/resubmit requests.
- Existing code and approved teacher access remain active pending review. Developer reviews current/requested code in Permohonan Akaun Guru. Approval atomically changes routing; rejection keeps old code. Reports remain bound to teacher UUID.
- Migration `202611280001_school_code_requests.sql` applied and recorded in production; anonymous access denied, verified Developer checks retained, stale reviews and code collisions rejected.
- Checks passed: PGlite authorization/approval/rejection/collision/routing/report-preservation suite, focused lint, production build, mocked mobile/desktop UI including status refresh, production migration/permission checks.
- Commit `c92f773` pushed to all three remotes. Vercel production `dpl_4VNUkMm2i6qqXuNj1ghhSM2fiBED` READY at https://physflix.vercel.app. Next: monitor first real school-code request and Developer decision.

## Hub checkpoint — 2026-11-29
- PROJECT_FLOW.md dan ROADMAP.md diselaraskan dengan release produksi; checkpoint PhysFlix SPM dihantar ke http://localhost:20130.
- Next quest: pantau permohonan kod sebenar dan tunggu prompt pembangunan baharu.

## Handoff — 2026-12-08
- Context loaded and verified; working tree clean at `7e36ead` (`main` synced across `origin`, `physflix2-origin`, `old-origin`).

## Full Security Audit & Production Hardening — 2026-12-08
- **Production DB Migration Applied:** `202612080001_security_audit_hardening.sql` applied atomically to `yzurojadggyoxyxmmwof` with migration history recorded and PostgREST schema reload notified. Verified via rollback-only live DB role tests and live PostgREST `401/42501` anonymous probes; zero real rows modified (`400` profiles, `400` user_activity, `73` video_stats, `2` teacher_accounts, `1` school_reports).
  - Closed mass PII exposure on `public.profiles` (SELECT restricted to own row or `is_verified_superadmin()`), locked billing/email columns (`is_premium`, `premium_*`, `email`) via column grants + trigger, added `expire_own_premium_if_elapsed()`.
  - Locked `public.user_activity` (revoked `anon`/`DELETE`/`TRUNCATE`, 512KB payload cap, server-locked `t5_free_trial` window).
  - Locked `public.video_stats` (revoked `anon` and direct client writes/deletes, hidden raw `qa_%` rows from non-admins, added controlled RPCs `increment_video_view`, `toggle_video_like`, `reset_video_stats`, `list_qa_video_rows`, `upsert_qa_video_row`, `delete_qa_video_row`).
  - Hardened `public.handle_new_user()` (`SET search_path = ''`, revoked execute from `PUBLIC`/`anon`/`authenticated`); preserved `is_teacher_approver()` (two designated developers only) and school-report RLS unchanged.
- **Server, API & Frontend Hardening:** Removed hardcoded ToyyibPay/Firebase secrets; enforced server-side Supabase JWT verification across all API routes (`/api/qa`, `/api/ai-answer`, `/api/moderate-comment`, `/api/ai-tokens`, `/api/payment/toyyibpay/*`, `/api/payment/dev-unlock`); verified ToyyibPay settlements via `getBillTransactions` + HMAC return state; removed `?payment=success` and `physflix_local_user` bypasses; replaced `eval()` in `CalculatorModal` with safe parser; added `trust: false` + HTML escaping in `MathFormula`; added CSP & security headers in `next.config.ts`.
- **Dependencies & Env:** Upgraded `next` & `eslint-config-next` to `16.5.1`, removed unused `firebase`, `src/lib/firebase.ts`, and `list_users.js` (`npm audit`: **0 vulnerabilities**, down from 29). Provisioned `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `TOYYIBPAY_*` silently on Vercel Production. Backups saved to `/Users/halimroslan/NEW CIDS SUITES PRO/PhysFlix-SPM-security-audit-20261208/`.
- **Release & Live Verification:** Commit `4f3755f` pushed to all three remotes (`origin`, `physflix2-origin`, `old-origin`); Vercel production `dpl_34E7r721akTvvqgz1cqaDZB1ANbZ` READY at https://physflix.vercel.app. 10/10 live HTTP security verifications, 6/6 live PostgREST anon checks, PGlite multi-role security/approval suites, school-report checks, `tsc --noEmit`, ESLint, and `next build --webpack` all passed.
- **Remaining Admin Actions (External Dashboards):**
  1. Rotate exposed `TOYYIBPAY_SECRET_KEY` in ToyyibPay merchant dashboard and update Vercel Production + `.env.local`.
  2. Audit/lock or delete legacy Firebase project `ai-studio-applet-webapp-88eca` Firestore rules/data in Firebase Console.

## Enterprise 9.5/10 Security Upgrade — 2026-12-08
- **Production DB Migration `202612080002_enterprise_security_hardening.sql` ACTIVE:**
  - PostgreSQL-native distributed rate limiting (`security_rate_limits` + `consume_rate_limit`) wired to `find_report_school` (15/10m school-code anti-brute-force) and all Next.js AI/Q&A/Payment API routes across serverless instances.
  - Dedicated relational Q&A tables (`qa_questions`, `qa_replies`) with zero email PII, read-only `authenticated` RLS, and idempotent backfill of existing production records (`12` questions, `13` replies) without modifying legacy rows.
  - Immutable append-only `security_audit_logs` (UPDATE/DELETE blocked by trigger even as superuser; read-only for verified superadmins) automatically recording teacher approvals, school-code changes, stat resets, Q&A deletions, and payment events.
  - Conditional AAL2 MFA enforcement (`has_required_mfa_aal()`) in `is_teacher_approver()`, `is_verified_superadmin()`, and `serverAuth.ts`, plus built-in TOTP 2FA enrollment & audit log viewer (`SecurityControlCard`) in AnalyticBoard.
- **Per-Request Nonce CSP (`src/proxy.ts` + `src/app/layout.tsx`):** Replaced static `'unsafe-inline'` `script-src` with per-request cryptographic `'nonce-...' 'strict-dynamic'` + `COOP` + `X-DNS-Prefetch-Control`.
- **Release & Live Verification:** Commit `8bd2281` pushed to all three remotes; Vercel production `dpl_AZySh1DcrgBW9NX2ejKun5iPjM1p` READY at https://physflix.vercel.app. Verified live: `11/11` HTML `<script>` tags carry unique per-request matching nonces with zero `'unsafe-inline'` in `script-src`, 10/10 PostgREST anonymous denials (`401/42501`), rollback-only live DB verification of rate-limit brute-force lock, audit log immutability, and AAL2 MFA enforcement, plus PGlite & regression suites.
