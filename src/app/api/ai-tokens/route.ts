import { NextRequest, NextResponse } from "next/server";
import { getVerifiedRequestAuth } from "@/lib/serverAuth";

export const dynamic = "force-dynamic";

export interface KeyInfo {
  label: string;
  maskedKey: string;
  isConfigured: boolean;
  status: "active" | "exhausted" | "rate_limited" | "not_configured" | "error";
  isFreeTier: boolean;
  totalCredits: number | null;
  totalUsage: number | null;
  dailyUsage: number | null;
  weeklyUsage: number | null;
  monthlyUsage: number | null;
  limit: number | null;
  limitRemaining: number | null;
  error?: string;
}

async function fetchOpenRouterKeyDetails(key: string | undefined): Promise<KeyInfo> {
  if (!key) {
    return {
      label: "Tidak Dikonfigurasi",
      maskedKey: "Tiada Kunci",
      isConfigured: false,
      status: "not_configured",
      isFreeTier: true,
      totalCredits: 0,
      totalUsage: 0,
      dailyUsage: 0,
      weeklyUsage: 0,
      monthlyUsage: 0,
      limit: null,
      limitRemaining: null,
    };
  }

  const maskedKey = `...${key.slice(-4)}`;

  try {
    const [authRes, credRes] = await Promise.all([
      fetch("https://openrouter.ai/api/v1/auth/key", {
        headers: { Authorization: `Bearer ${key}` },
        cache: "no-store",
        signal: AbortSignal.timeout(6000),
      }),
      fetch("https://openrouter.ai/api/v1/credits", {
        headers: { Authorization: `Bearer ${key}` },
        cache: "no-store",
        signal: AbortSignal.timeout(6000),
      }),
    ]);

    let authData: Record<string, unknown> | null = null;
    let credData: Record<string, unknown> | null = null;

    if (authRes.ok) {
      const parsed = await authRes.json();
      authData = parsed?.data ?? null;
    }
    if (credRes.ok) {
      const parsed = await credRes.json();
      credData = parsed?.data ?? null;
    }

    const isFreeTier = Boolean(authData?.is_free_tier ?? true);
    const totalCredits = Number(credData?.total_credits ?? 0);
    const totalUsage = Number(authData?.usage ?? credData?.total_usage ?? 0);
    const dailyUsage = Number(authData?.usage_daily ?? 0);
    const weeklyUsage = Number(authData?.usage_weekly ?? 0);
    const monthlyUsage = Number(authData?.usage_monthly ?? 0);
    const limit = typeof authData?.limit === "number" ? authData.limit : null;
    const limitRemaining = typeof authData?.limit_remaining === "number" ? authData.limit_remaining : null;

    let status: KeyInfo["status"] = "active";
    if (authRes.status === 401) {
      status = "error";
    } else if (limitRemaining !== null && limitRemaining <= 0) {
      status = "exhausted";
    }

    return {
      label: typeof authData?.label === "string" && authData.label ? authData.label : maskedKey,
      maskedKey,
      isConfigured: true,
      status,
      isFreeTier,
      totalCredits,
      totalUsage,
      dailyUsage,
      weeklyUsage,
      monthlyUsage,
      limit,
      limitRemaining,
    };
  } catch {
    return {
      label: "Ralat Sambungan",
      maskedKey,
      isConfigured: true,
      status: "error",
      isFreeTier: true,
      totalCredits: 0,
      totalUsage: 0,
      dailyUsage: 0,
      weeklyUsage: 0,
      monthlyUsage: 0,
      limit: null,
      limitRemaining: null,
      error: "Tidak dapat menghubungi pelayan OpenRouter.",
    };
  }
}

export async function GET(req: NextRequest) {
  const auth = await getVerifiedRequestAuth(req);
  if (!auth) {
    return NextResponse.json({ error: "Pengesahan akaun diperlukan." }, { status: 401 });
  }
  if (auth.mfaRequired) {
    return NextResponse.json(
      { error: "Pengesahan 2FA (AAL2) diperlukan untuk mengakses telemetri AI.", code: "MFA_REQUIRED" },
      { status: 403 }
    );
  }
  if (!auth.isSuperAdmin) {
    return NextResponse.json(
      { error: "Akses ditolak: Hanya Superadmin yang disahkan dibenarkan mengakses telemetri AI." },
      { status: 403 }
    );
  }

  try {
    const primaryKey = process.env.OPENROUTER_API_KEY3 || process.env.OPENROUTER_API_KEY;
    const backupKey = process.env.OPENROUTER_BACKUP_API_KEY3 || process.env.OPENROUTER_BACKUP_API_KEY;
    const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

    const [primaryInfo, backupInfo] = await Promise.all([
      fetchOpenRouterKeyDetails(primaryKey),
      fetchOpenRouterKeyDetails(backupKey),
    ]);

    const geminiConfigured = Boolean(geminiKey);

    return NextResponse.json({
      timestamp: new Date().toISOString(),
      primary: primaryInfo,
      backup: backupInfo,
      gemini: {
        isConfigured: geminiConfigured,
        directAvailable: geminiConfigured,
        model: "google/gemini-2.5-flash",
        status: "ready",
        note: geminiConfigured
          ? "Kunci Google AI Studio dikesan (1,500 RPD percuma selamanya)"
          : "Sedia melalui failover OpenRouter Gemini (750ms latency)",
      },
      fallbackModels: [
        { name: "Ox Alpha (Utama)", id: "z-ai/glm-5.3-flash", role: "AI Utama Soal Jawab & Moderasi SPM", maxTokens: 1800, reasoningLimit: 120 },
        { name: "Google Gemini 2.5 Flash", id: "google/gemini-2.5-flash", role: "Fallback Kelajuan Tinggi (~750ms)", maxTokens: 1800, reasoningLimit: 0 },
        { name: "Google Gemini 2.5 Flash Lite", id: "google/gemini-2.5-flash-lite", role: "Fallback Ringan & Jimat Kuota", maxTokens: 1800, reasoningLimit: 0 },
      ],
      totalUsageUsd: Number((primaryInfo.totalUsage || 0) + (backupInfo.totalUsage || 0)).toFixed(6),
      totalDailyUsd: Number((primaryInfo.dailyUsage || 0) + (backupInfo.dailyUsage || 0)).toFixed(6),
    });
  } catch (err) {
    console.error("Error in ai-tokens route:", err);
    return NextResponse.json(
      { error: "Gagal mengambil maklumat status token AI." },
      { status: 500 }
    );
  }
}
