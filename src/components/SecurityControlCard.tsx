'use client';

import { useCallback, useEffect, useState } from 'react';
import { ShieldCheck, ShieldAlert, KeyRound, ScrollText, RefreshCw } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/context/AuthContext';

interface AuditLogRow {
  id: string;
  actor_email: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export function SecurityControlCard() {
  const { isSuperAdmin } = useAuth();
  const [aal, setAal] = useState<string>('aal1');
  const [verifiedFactorId, setVerifiedFactorId] = useState<string | null>(null);
  const [enrolling, setEnrolling] = useState<{ factorId: string; qrCode: string; secret: string } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);

  const loadSecurityState = useCallback(async () => {
    if (!isSuperAdmin) return;
    try {
      const [{ data: aalData }, { data: factorsData }] = await Promise.all([
        supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
        supabase.auth.mfa.listFactors(),
      ]);
      setAal(aalData?.currentLevel || 'aal1');
      const verified = factorsData?.totp?.find((f) => f.status === 'verified') || null;
      setVerifiedFactorId(verified?.id || null);
    } catch {
      // ignore if MFA disabled
    }
  }, [isSuperAdmin]);

  const loadAuditLogs = useCallback(async () => {
    if (!isSuperAdmin) return;
    setLogsLoading(true);
    try {
      const { data, error: logErr } = await supabase
        .from('security_audit_logs')
        .select('id, actor_email, action, target_type, target_id, metadata, created_at')
        .order('created_at', { ascending: false })
        .limit(25);
      if (!logErr && Array.isArray(data)) {
        setLogs(data as AuditLogRow[]);
      }
    } finally {
      setLogsLoading(false);
    }
  }, [isSuperAdmin]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadSecurityState();
      void loadAuditLogs();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadSecurityState, loadAuditLogs]);

  async function startTotpEnrollment() {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const { data, error: enrollErr } = await supabase.auth.mfa.enroll({
        factorType: 'totp',
        friendlyName: 'PhysFlix Admin TOTP',
      });
      if (enrollErr || !data) throw enrollErr || new Error('Gagal memulakan pendaftaran 2FA.');
      setEnrolling({
        factorId: data.id,
        qrCode: data.totp.qr_code,
        secret: data.totp.secret,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memulakan 2FA.');
    } finally {
      setBusy(false);
    }
  }

  async function verifyTotp(event: React.FormEvent) {
    event.preventDefault();
    const targetFactorId = enrolling?.factorId || verifiedFactorId;
    if (!targetFactorId || !/^\d{6}$/.test(code.trim())) {
      setError('Masukkan kod 6 digit daripada aplikasi Authenticator anda.');
      return;
    }

    setBusy(true);
    setError('');
    setMessage('');
    try {
      const { error: verifyErr } = await supabase.auth.mfa.challengeAndVerify({
        factorId: targetFactorId,
        code: code.trim(),
      });
      if (verifyErr) throw verifyErr;

      setEnrolling(null);
      setCode('');
      setMessage('Pengesahan 2FA (AAL2) berjaya! Semua polisi DB & API pentadbir kini dikuatkuasakan dengan AAL2.');
      await loadSecurityState();
      await loadAuditLogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kod 2FA tidak sah.');
    } finally {
      setBusy(false);
    }
  }

  if (!isSuperAdmin) return null;

  const isAal2 = aal === 'aal2';
  const needsStepUp = Boolean(verifiedFactorId) && !isAal2;

  return (
    <details className="rounded-xl border border-slate-700 bg-slate-900/60 text-white">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-4 p-5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-400">
        <span className="flex items-center gap-3">
          {isAal2 ? (
            <ShieldCheck className="h-5 w-5 text-emerald-400 shrink-0" />
          ) : (
            <ShieldAlert className="h-5 w-5 text-amber-400 shrink-0" />
          )}
          <span>
            <span className="block font-semibold">Keselamatan Pentadbir (2FA / MFA & Log Audit)</span>
            <span className="mt-1 block text-xs text-slate-400">
              Urus pengesahan 2 langkah AAL2 dan semak jejak log audit kekal.
            </span>
          </span>
        </span>
        <span
          className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${
            isAal2
              ? 'bg-emerald-500/15 text-emerald-300'
              : needsStepUp
              ? 'bg-red-500/15 text-red-300'
              : 'bg-amber-500/15 text-amber-300'
          }`}
        >
          {isAal2 ? '2FA AAL2 Aktif' : needsStepUp ? 'Perlu Kod 2FA (AAL2)' : 'AAL1 · Sedia 2FA'}
        </span>
      </summary>

      <div className="space-y-6 border-t border-slate-800 p-5">
        {/* MFA / TOTP Section */}
        <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-emerald-400" />
              <h3 className="text-sm font-bold">Pengesahan 2 Faktor (TOTP / AAL2)</h3>
            </div>
            {!verifiedFactorId && !enrolling && (
              <button
                type="button"
                disabled={busy}
                onClick={startTotpEnrollment}
                className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy ? 'Menyediakan…' : 'Aktifkan 2FA (Google Authenticator)'}
              </button>
            )}
          </div>

          <p className="text-xs text-slate-400">
            Apabila 2FA diaktifkan, pangkalan data PostgreSQL (`is_teacher_approver` & `is_verified_superadmin`) dan semua API pentadbir secara automatik mewajibkan sesi AAL2.
          </p>

          {enrolling && (
            <div className="space-y-3 rounded-lg border border-slate-700 bg-slate-900 p-4">
              <p className="text-xs text-slate-300">
                1. Imbas kod QR di bawah dengan Google Authenticator / Authy / 1Password, atau masukkan kunci manual:
              </p>
              <div className="flex flex-wrap items-center gap-4">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={enrolling.qrCode}
                  alt="Kod QR 2FA TOTP"
                  className="h-36 w-36 rounded-lg bg-white p-2"
                />
                <div className="space-y-2 text-xs">
                  <span className="block text-slate-400">Kunci rahsia manual:</span>
                  <code className="block break-all rounded bg-slate-950 px-2.5 py-1.5 font-mono text-emerald-300">
                    {enrolling.secret}
                  </code>
                </div>
              </div>
            </div>
          )}

          {(enrolling || needsStepUp) && (
            <form onSubmit={verifyTotp} className="flex flex-wrap items-center gap-2 pt-1">
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="Kod 6 digit (cth: 123456)"
                className="w-48 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-sm text-white"
              />
              <button
                type="submit"
                disabled={busy}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy ? 'Mengesahkan…' : 'Sahkan Kod 2FA'}
              </button>
            </form>
          )}

          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          {message && <p role="status" className="text-xs text-emerald-400">{message}</p>}
        </div>

        {/* Immutable Security Audit Log Section */}
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ScrollText className="h-4 w-4 text-sky-400" />
              <h3 className="text-sm font-bold">Log Audit Keselamatan (Kekal / Append-Only)</h3>
            </div>
            <button
              type="button"
              disabled={logsLoading}
              onClick={loadAuditLogs}
              className="flex items-center gap-1.5 rounded-lg border border-slate-700 px-3 py-1.5 text-xs hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${logsLoading ? 'animate-spin' : ''}`} />
              Muat semula
            </button>
          </div>

          {logs.length === 0 ? (
            <p className="text-xs text-slate-400">
              {logsLoading ? 'Memuatkan log audit…' : 'Belum ada aktiviti keselamatan kritikal direkodkan.'}
            </p>
          ) : (
            <div className="max-h-64 overflow-y-auto rounded-lg border border-slate-800 divide-y divide-slate-800 text-xs">
              {logs.map((row) => (
                <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 p-3 bg-slate-950/40">
                  <div className="space-y-0.5">
                    <span className="font-mono font-bold text-sky-300">{row.action}</span>
                    <span className="ml-2 text-slate-400">
                      ({row.target_type}{row.target_id ? `:${row.target_id}` : ''})
                    </span>
                    <p className="text-[11px] text-slate-500">
                      Pelaku: {row.actor_email || 'sistem'}
                    </p>
                  </div>
                  <time dateTime={row.created_at} className="text-[11px] text-slate-500">
                    {new Date(row.created_at).toLocaleString('ms-MY')}
                  </time>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </details>
  );
}
