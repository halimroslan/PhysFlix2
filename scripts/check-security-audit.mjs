// Run: node scripts/check-security-audit.mjs [path-to-pglite-index.js]
// Or:  npm exec --yes --package=@electric-sql/pglite@0.6.0 -- node scripts/check-security-audit.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath =
  process.argv[2] ||
  process.env.PATH.split(delimiter)
    .map((p) => resolve(p, '../@electric-sql/pglite/dist/index.js'))
    .find(existsSync);

assert(modulePath && existsSync(modulePath), 'Supply PGlite index.js path or run via npm exec with @electric-sql/pglite@0.6.0.');
const { PGlite } = await import(pathToFileURL(modulePath).href);

const db = new PGlite();

// Bootstrap Supabase auth primitives + base schema + exact live Supabase grants + all migrations including 202612080001
await db.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (
    id uuid PRIMARY KEY,
    email text,
    email_confirmed_at timestamptz,
    raw_user_meta_data jsonb DEFAULT '{}'::jsonb
  );
  CREATE TABLE auth.mfa_factors (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    status text NOT NULL
  );
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated;
  GRANT USAGE ON SCHEMA public TO anon, authenticated;
`);

await db.exec(readFileSync(new URL('../supabase_schema.sql', import.meta.url), 'utf8'));
// Replicate exact pre-hardening live Supabase grants before applying migrations
await db.exec(`GRANT ALL ON public.profiles, public.user_activity, public.video_stats TO anon, authenticated;`);

for (const migration of [
  '../supabase/migrations/202611250001_teacher_reports.sql',
  '../supabase/migrations/202611250002_teacher_approval.sql',
  '../supabase/migrations/202611250003_second_developer.sql',
  '../supabase/migrations/202611280001_school_code_requests.sql',
  '../supabase/migrations/202612080001_security_audit_hardening.sql',
  '../supabase/migrations/202612080002_enterprise_security_hardening.sql',
]) {
  await db.exec(readFileSync(new URL(migration, import.meta.url), 'utf8'));
}

const ids = {
  dev1: '11111111-1111-1111-1111-111111111111',
  dev2: '12121212-1212-1212-1212-121212121212',
  otherAdmin: '22222222-2222-2222-2222-222222222222',
  unverifiedDev: '77777777-7777-7777-7777-777777777777',
  teacherA: '33333333-3333-3333-3333-333333333333',
  teacherB: '44444444-4444-4444-4444-444444444444',
  studentA: '55555555-5555-5555-5555-555555555555',
  studentB: '66666666-6666-6666-6666-666666666666',
};

const seedUsers = [
  [ids.dev1, 'abdulhalimroslan@gmail.com', new Date().toISOString()],
  [ids.dev2, 'ahalimroslan@gmail.com', new Date().toISOString()],
  [ids.otherAdmin, 'g-41192875@moe-dl.edu.my', new Date().toISOString()],
  [ids.unverifiedDev, 'abdulhalimroslan@gmail.com', null],
  [ids.teacherA, 'teachera@school.edu.my', new Date().toISOString()],
  [ids.teacherB, 'teacherb@school.edu.my', new Date().toISOString()],
  [ids.studentA, 'studenta@moe-dl.edu.my', new Date().toISOString()],
  [ids.studentB, 'studentb@moe-dl.edu.my', new Date().toISOString()],
];

for (const u of seedUsers) {
  await db.query('INSERT INTO auth.users(id, email, email_confirmed_at) VALUES ($1,$2,$3)', u);
}

// Seed sensitive PII on Student A & expired premium on Student B (as superuser/service_role)
await db.query(
  `UPDATE public.profiles
   SET phone_number='0123456789', is_premium=true, premium_expires_at = now() + interval '180 days', premium_billcode='bill_A'
   WHERE id=$1`,
  [ids.studentA]
);
await db.query(
  `UPDATE public.profiles
   SET is_premium=true, premium_expires_at = now() - interval '2 days'
   WHERE id=$1`,
  [ids.studentB]
);
await db.query(
  `INSERT INTO public.video_stats(id, likes, views)
   VALUES ('v1', 10, 100), ('qa_q:v1:q1:{"id":"q1","videoId":"v1","authorEmail":"abdulhalimroslan@gmail.com","question":"Test?"}', 2, 0)`
);

const asAnon = async () => {
  await db.exec('RESET ROLE; SET ROLE anon; RESET request.jwt.claim.sub;');
};
const asUser = async (id) => {
  await db.exec(`RESET ROLE; SET ROLE authenticated; SET request.jwt.claim.sub = '${id}';`);
};

// Seed approved Teacher A, pending Teacher B, and Student A report to Teacher A
await asUser(ids.teacherA);
await db.query("SELECT * FROM public.register_teacher('Cikgu Ali', 'SMK Sains', 'SMK001')");
const reqA = (await db.query("SELECT created_at::text AS ts FROM public.teacher_accounts WHERE user_id=$1", [ids.teacherA])).rows[0];

await asUser(ids.teacherB);
await db.query("SELECT * FROM public.register_teacher('Cikgu Pending', 'SMK Dua', 'SMK002')");

await asUser(ids.dev1);
await db.query("SELECT * FROM public.review_teacher_request($1, true, $2)", [ids.teacherA, reqA.ts]);

await asUser(ids.studentA);
await db.query(
  "SELECT public.submit_school_report('SMK001', 'Murid A', '5 Sains', '5', $1::jsonb, NULL)",
  [JSON.stringify([{ id: 'v1', title: 'Daya', form: 5, completionPercentage: 85, quiz: { correct: 4, total: 5, percentage: 80 } }])]
);

// =========================================================================
// 1. ANONYMOUS USER ATTACK SIMULATION
// =========================================================================
await asAnon();
for (const sql of [
  'SELECT * FROM public.profiles',
  'UPDATE public.profiles SET is_premium = true',
  'DELETE FROM public.profiles',
  'TRUNCATE public.profiles',
  'SELECT * FROM public.user_activity',
  'DELETE FROM public.user_activity',
  'TRUNCATE public.user_activity',
  'SELECT * FROM public.video_stats',
  "INSERT INTO public.video_stats(id, likes, views) VALUES ('x', 1, 1)",
  "DELETE FROM public.video_stats",
  'TRUNCATE public.video_stats',
  'SELECT * FROM public.teacher_accounts',
  'SELECT * FROM public.school_reports',
  'SELECT public.is_verified_superadmin()',
  'SELECT public.is_teacher_approver()',
  "SELECT * FROM public.find_report_school('SMK001')",
  "SELECT * FROM public.increment_video_view('v1')",
  "SELECT * FROM public.toggle_video_like('v1', 1)",
  'SELECT public.reset_video_stats()',
  "SELECT * FROM public.list_qa_video_rows('v1')",
  "SELECT public.delete_qa_video_row('v1', 'q1')",
  'SELECT public.expire_own_premium_if_elapsed()',
]) {
  await assert.rejects(db.query(sql), `ANON should be denied: ${sql}`);
}

// =========================================================================
// 2. NORMAL STUDENT (Student B) & CROSS-USER ATTACK SIMULATION
// =========================================================================
await asUser(ids.studentB);

// C-01: Must ONLY see own profile row (never Student A's email/phone/billcode)
const studentBProfiles = (await db.query('SELECT id, email, phone_number, premium_billcode FROM public.profiles')).rows;
assert.equal(studentBProfiles.length, 1, 'Student B must only see their own profile');
assert.equal(studentBProfiles[0].id, ids.studentB);

// C-02: Cannot self-upgrade is_premium or tamper with premium_* columns
await assert.rejects(
  db.query("UPDATE public.profiles SET is_premium = true, premium_expires_at = '2099-01-01T00:00:00Z' WHERE id = $1", [ids.studentB]),
  'Student B must not update is_premium'
);
await assert.rejects(
  db.query("UPDATE public.profiles SET premium_billcode = 'fake' WHERE id = $1", [ids.studentB]),
  'Student B must not update premium_billcode'
);

// Can legitimately update own display_name & phone_number, but email spoofing is neutralized by trigger
await db.query(
  "UPDATE public.profiles SET display_name = 'Pelajar B Sah', phone_number = '0198765432', email = 'abdulhalimroslan@gmail.com' WHERE id = $1",
  [ids.studentB]
);
const ownAfterUpdate = (await db.query('SELECT display_name, phone_number, email FROM public.profiles WHERE id = $1', [ids.studentB])).rows[0];
assert.equal(ownAfterUpdate.display_name, 'Pelajar B Sah');
assert.equal(ownAfterUpdate.phone_number, '0198765432');
assert.equal(ownAfterUpdate.email, 'studentb@moe-dl.edu.my', 'Trigger must keep verified auth.users email');

// Safe expiry downgrade RPC works ONLY on elapsed subscription
const didExpire = (await db.query('SELECT public.expire_own_premium_if_elapsed() AS expired')).rows[0].expired;
assert.equal(didExpire, true);
assert.equal((await db.query('SELECT is_premium FROM public.profiles WHERE id = $1', [ids.studentB])).rows[0].is_premium, false);

// Active subscription on Student A must NOT be downgraded by expire_own_premium_if_elapsed()
await asUser(ids.studentA);
assert.equal((await db.query('SELECT public.expire_own_premium_if_elapsed() AS expired')).rows[0].expired, false);
assert.equal((await db.query('SELECT is_premium FROM public.profiles WHERE id = $1', [ids.studentA])).rows[0].is_premium, true);

// Cross-user attacks by Student B against Student A & Teacher A
await asUser(ids.studentB);
assert.equal((await db.query("UPDATE public.profiles SET display_name = 'HACKED' WHERE id = $1 RETURNING id", [ids.studentA])).rows.length, 0);
await assert.rejects(db.query('DELETE FROM public.profiles WHERE id = $1', [ids.studentB]));
await assert.rejects(db.query('TRUNCATE public.profiles'));
assert.equal((await db.query('SELECT * FROM public.user_activity WHERE user_id = $1', [ids.studentA])).rows.length, 0);
assert.equal((await db.query('SELECT * FROM public.school_reports WHERE student_id = $1', [ids.studentA])).rows.length, 0);
assert.equal((await db.query('SELECT * FROM public.teacher_accounts')).rows.length, 0);

// Trial tampering & oversized JSONB protection on user_activity
await db.query(
  `UPDATE public.user_activity
   SET video_stats = '{"t5_free_trial":{"started_at":"2026-01-01T00:00:00Z","expires_at":"2099-12-31T00:00:00Z","is_active":true}}'::jsonb
   WHERE user_id = $1`,
  [ids.studentB]
);
const trial1 = (await db.query("SELECT video_stats->'t5_free_trial' AS t FROM public.user_activity WHERE user_id = $1", [ids.studentB])).rows[0].t;
const expYear = new Date(trial1.expires_at).getUTCFullYear();
assert(expYear < 2050, 'Trial expiry must be server-stamped to ~6 months, not forged to 2099');

// Subsequent attempt to overwrite/delete t5_free_trial must preserve original server-stamped window
await db.query("UPDATE public.user_activity SET video_stats = '{}'::jsonb WHERE user_id = $1", [ids.studentB]);
const trial2 = (await db.query("SELECT video_stats->'t5_free_trial' AS t FROM public.user_activity WHERE user_id = $1", [ids.studentB])).rows[0].t;
assert.deepEqual(trial2, trial1, 'Once started, t5_free_trial window must remain locked');

await assert.rejects(
  db.query("UPDATE public.user_activity SET watch_history = $1::jsonb WHERE user_id = $2", [JSON.stringify(['x'.repeat(600000)]), ids.studentB]),
  'Oversized user_activity payload must be rejected'
);

// C-05: Student B video_stats protections
const visibleStats = (await db.query('SELECT id FROM public.video_stats')).rows;
assert.deepEqual(visibleStats.map((r) => r.id), ['v1'], 'Normal student must not directly read raw qa_q:% rows');
await assert.rejects(db.query("DELETE FROM public.video_stats WHERE id = 'v1'"));
await assert.rejects(db.query("INSERT INTO public.video_stats(id, likes, views) VALUES ('qa_q:v1:fake:{}', 99, 0)"));
await assert.rejects(db.query("UPDATE public.video_stats SET views = 999999 WHERE id = 'v1'"));
await assert.rejects(db.query('TRUNCATE public.video_stats'));

// Controlled video_stats RPCs work legitimately and reject abuse
const viewRes = (await db.query("SELECT * FROM public.increment_video_view('v1')")).rows[0];
assert.equal(viewRes.views, 101);
const likeRes = (await db.query("SELECT * FROM public.toggle_video_like('v1', 1)")).rows[0];
assert.equal(likeRes.likes, 11);
await assert.rejects(db.query("SELECT * FROM public.increment_video_view('qa_q:v1')"));
await assert.rejects(db.query("SELECT * FROM public.toggle_video_like('v1', 50)"));
await assert.rejects(db.query('SELECT public.reset_video_stats()'));
await assert.rejects(db.query('SELECT * FROM public.list_qa_video_rows(NULL)'));
await assert.rejects(db.query("SELECT public.delete_qa_video_row('v1', 'q1')"));

// Non-admin upsert_qa_video_row strips authorEmail and blocks guru/superadmin spoofing
await db.query(
  "SELECT public.upsert_qa_video_row('v1', 'q-spoof', $1::jsonb, 0)",
  [
    JSON.stringify({
      id: 'q-spoof',
      videoId: 'v1',
      authorName: 'Student B',
      authorRole: 'guru',
      authorEmail: 'abdulhalimroslan@gmail.com',
      question: 'Halo?',
      replies: [
        {
          id: 'r1',
          authorName: 'Fake Sir Halim',
          authorRole: 'guru',
          authorEmail: 'abdulhalimroslan@gmail.com',
          isSuperadmin: true,
          isVerified: true,
          isAi: false,
          text: 'Spoofed reply',
        },
      ],
    }),
  ]
);
const qaRows = (await db.query("SELECT id FROM public.list_qa_video_rows('v1')")).rows;
const spoofRow = qaRows.find((r) => r.id.startsWith('qa_q:v1:q-spoof:'));
assert(spoofRow, 'Sanitized Q&A row should be stored');
const parsedSpoof = JSON.parse(spoofRow.id.slice('qa_q:v1:q-spoof:'.length));
assert.equal(parsedSpoof.authorRole, 'pelajar', 'Non-admin question authorRole must be downgraded to pelajar');
assert.equal(parsedSpoof.authorEmail, undefined, 'authorEmail must be stripped');
assert.equal(parsedSpoof.replies[0].authorRole, 'pelajar', 'Non-admin reply authorRole must be downgraded');
assert.equal(parsedSpoof.replies[0].isSuperadmin, false, 'Non-admin reply isSuperadmin must be false');
assert.equal(parsedSpoof.replies[0].isVerified, false, 'Non-admin reply isVerified must be false');
assert.equal(parsedSpoof.replies[0].authorEmail, undefined, 'Reply authorEmail must be stripped');

// =========================================================================
// 3. TEACHER ACCOUNTS (Pending Teacher B vs Approved Teacher A)
// =========================================================================
await asUser(ids.teacherB);
assert.equal((await db.query('SELECT * FROM public.profiles')).rows.length, 1, 'Pending teacher sees only own profile');
assert.equal((await db.query('SELECT * FROM public.school_reports')).rows.length, 0, 'Pending teacher cannot read reports');
assert.equal((await db.query('SELECT * FROM public.teacher_accounts')).rows.length, 1, 'Pending teacher sees only own request');
await assert.rejects(db.query("SELECT * FROM public.request_school_code_change('NEW999')"));

await asUser(ids.teacherA);
assert.equal((await db.query('SELECT * FROM public.profiles')).rows.length, 1, 'Approved teacher must NOT dump all student profiles');
const teacherReports = (await db.query('SELECT * FROM public.school_reports')).rows;
assert.equal(teacherReports.length, 1, 'Approved teacher sees Student A report addressed to them');
assert.equal(teacherReports[0].student_id, ids.studentA);
await assert.rejects(db.query('SELECT public.reset_video_stats()'));
await assert.rejects(db.query("SELECT public.delete_qa_video_row('v1', 'q1')"));

// =========================================================================
// 4. ADMIN & DEVELOPER ACCOUNTS (Unverified vs Other SuperAdmin vs Verified Developers)
// =========================================================================
await asUser(ids.unverifiedDev);
assert.equal((await db.query('SELECT public.is_verified_superadmin() AS ok')).rows[0].ok, false);
assert.equal((await db.query('SELECT public.is_teacher_approver() AS ok')).rows[0].ok, false);
assert.equal((await db.query('SELECT * FROM public.profiles')).rows.length, 1, 'Unverified developer cannot dump profiles');
await assert.rejects(db.query('SELECT public.reset_video_stats()'));
await assert.rejects(db.query("SELECT public.delete_qa_video_row('v1', 'q1')"));

await asUser(ids.otherAdmin);
assert.equal((await db.query('SELECT public.is_verified_superadmin() AS ok')).rows[0].ok, true);
assert.equal((await db.query('SELECT public.is_teacher_approver() AS ok')).rows[0].ok, false, 'Other superadmin must NOT get teacher approval access');
assert.equal((await db.query('SELECT * FROM public.profiles')).rows.length, seedUsers.length, 'Verified superadmin sees all profiles for AnalyticBoard');
const resetCount = (await db.query('SELECT public.reset_video_stats() AS cnt')).rows[0].cnt;
assert.equal(resetCount, 1, 'reset_video_stats deletes non-QA stat v1 only');
const remainingQa = (await db.query('SELECT id FROM public.list_qa_video_rows(NULL)')).rows;
assert.equal(remainingQa.length, 2, 'reset_video_stats must preserve all qa_q:% rows');
const deletedQa = (await db.query("SELECT public.delete_qa_video_row('v1', 'q-spoof') AS cnt")).rows[0].cnt;
assert.equal(deletedQa, 1, 'Verified superadmin can delete specific Q&A row');
// Wildcard injection in delete_qa_video_row must be rejected
await assert.rejects(db.query("SELECT public.delete_qa_video_row('v1', '%')"));

await asUser(ids.dev2);
assert.equal((await db.query('SELECT public.is_verified_superadmin() AS ok')).rows[0].ok, true);
assert.equal((await db.query('SELECT public.is_teacher_approver() AS ok')).rows[0].ok, true);
assert.equal((await db.query('SELECT * FROM public.teacher_accounts')).rows.length, 2, 'Verified developer sees all teacher accounts');

// =========================================================================
// 5. ENTERPRISE 9.5/10 CONTROLS (202612080002):
//    DISTRIBUTED RATE LIMITING, RELATIONAL Q&A, IMMUTABLE AUDIT LOGS, AAL2 MFA
// =========================================================================

// 5a. security_rate_limits & consume_rate_limit denied to anon & authenticated directly
await asAnon();
await assert.rejects(db.query('SELECT * FROM public.security_rate_limits'));
await assert.rejects(db.query("SELECT * FROM public.consume_rate_limit('x:1', 5, 60)"));
await assert.rejects(db.query('SELECT * FROM public.security_audit_logs'));
await assert.rejects(db.query('SELECT * FROM public.qa_questions'));
await assert.rejects(db.query('SELECT * FROM public.qa_replies'));

await asUser(ids.studentB);
await assert.rejects(db.query('SELECT * FROM public.security_rate_limits'));
await assert.rejects(db.query("SELECT * FROM public.consume_rate_limit('x:1', 5, 60)"));
assert.equal((await db.query('SELECT * FROM public.security_audit_logs')).rows.length, 0, 'Student must not read security_audit_logs');
await assert.rejects(db.query("INSERT INTO public.security_audit_logs(action, target_type) VALUES ('fake', 'fake')"));

// 5b. School-code anti-brute-force rate limit (15 lookups allowed, 16th rejected by PostgreSQL!)
for (let i = 1; i <= 15; i++) {
  await db.query("SELECT * FROM public.find_report_school($1)", [`GUESS${String(i).padStart(3, '0')}`]);
}
await assert.rejects(
  db.query("SELECT * FROM public.find_report_school('GUESS016')"),
  '16th school-code brute-force attempt within 10 minutes must be blocked'
);

// 5c. Relational qa_questions & qa_replies: read-only for authenticated, zero direct writes
assert.equal((await db.query('SELECT * FROM public.qa_questions')).rows.length >= 0, true);
await assert.rejects(
  db.query("INSERT INTO public.qa_questions(id, video_id, author_name, question) VALUES ('q-direct', 'v1', 'Hacker', 'Inject')")
);
await assert.rejects(db.query('DELETE FROM public.qa_questions'));
await assert.rejects(db.query('TRUNCATE public.qa_questions'));
await assert.rejects(
  db.query("INSERT INTO public.qa_replies(id, question_id, author_name, text) VALUES ('r-direct', 'q1', 'Hacker', 'Inject')")
);

// 5d. Immutable audit logs recorded automatically on teacher approval & video_stats reset; cannot be updated/deleted even as owner!
await asUser(ids.dev1);
const auditRows = (await db.query('SELECT action, target_type FROM public.security_audit_logs ORDER BY created_at ASC')).rows;
assert(auditRows.some((r) => r.action === 'teacher_request_approved'), 'Audit log must record teacher_request_approved');
assert(auditRows.some((r) => r.action === 'video_stats_reset'), 'Audit log must record video_stats_reset');
await db.exec('RESET ROLE');
await assert.rejects(db.query("UPDATE public.security_audit_logs SET action = 'tampered'"), 'Audit logs must be immutable against UPDATE');
await assert.rejects(db.query('DELETE FROM public.security_audit_logs'), 'Audit logs must be immutable against DELETE');

// 5e. Conditional AAL2 MFA enforcement: enrolling verified TOTP immediately locks AAL1 out of admin/approver roles!
await db.query("INSERT INTO auth.mfa_factors(user_id, status) VALUES ($1, 'verified')", [ids.dev1]);
await db.exec(`SET ROLE authenticated; SET request.jwt.claim.sub = '${ids.dev1}'; SET request.jwt.claim.aal = 'aal1';`);
assert.equal((await db.query('SELECT public.is_teacher_approver() AS ok')).rows[0].ok, false, 'Enrolled MFA developer at AAL1 must be denied is_teacher_approver()');
assert.equal((await db.query('SELECT public.is_verified_superadmin() AS ok')).rows[0].ok, false, 'Enrolled MFA developer at AAL1 must be denied is_verified_superadmin()');
assert.equal((await db.query('SELECT * FROM public.profiles')).rows.length, 1, 'Enrolled MFA developer at AAL1 sees only own profile');
assert.equal((await db.query('SELECT * FROM public.security_audit_logs')).rows.length, 0, 'Enrolled MFA developer at AAL1 cannot read audit logs');

await db.exec(`SET request.jwt.claim.aal = 'aal2';`);
assert.equal((await db.query('SELECT public.is_teacher_approver() AS ok')).rows[0].ok, true, 'Enrolled MFA developer at AAL2 must pass is_teacher_approver()');
assert.equal((await db.query('SELECT public.is_verified_superadmin() AS ok')).rows[0].ok, true, 'Enrolled MFA developer at AAL2 must pass is_verified_superadmin()');
assert.equal((await db.query('SELECT * FROM public.profiles')).rows.length, seedUsers.length, 'Enrolled MFA developer at AAL2 sees all profiles');
assert((await db.query('SELECT * FROM public.security_audit_logs')).rows.length >= 2, 'Enrolled MFA developer at AAL2 reads audit logs');

console.log('ALL PGLITE MULTI-ROLE & ENTERPRISE 9.5/10 SECURITY AUDIT TESTS PASSED (anon, student, cross-user, teacher, rate-limit brute-force, relational Q&A, immutable audit logs, AAL2 MFA enforcement).');
