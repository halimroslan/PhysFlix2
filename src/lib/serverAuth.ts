import type { NextRequest } from "next/server";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import crypto from "crypto";
import { SUPERADMIN_EMAILS } from "@/types/qa";

const supabaseUrl =
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  "https://yzurojadggyoxyxmmwof.supabase.co";

const supabaseAnonKey =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  "sb_publishable_b9VUCvcm1hs8CY_-LiA3rA_axJx4z54";

export const VERIFIED_DEV_TEST_EMAILS = [
  "ahalimroslan@gmail.com",
  "abdulhalimroslan@gmail.com",
  "g-41192875@moe-dl.edu.my",
  "aimkmb@gmail.com",
];

export const VERIFIED_TEACHER_APPROVER_EMAILS = [
  "abdulhalimroslan@gmail.com",
  "ahalimroslan@gmail.com",
];

export interface VerifiedRequestAuth {
  user: User;
  token: string;
  email: string;
  emailVerified: boolean;
  isSuperAdmin: boolean;
  isDevTest: boolean;
  isTeacherApprover: boolean;
}

export function extractBearerToken(req: NextRequest): string | null {
  const header = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export async function getVerifiedRequestAuth(req: NextRequest): Promise<VerifiedRequestAuth | null> {
  const token = extractBearerToken(req);
  if (!token) return null;

  try {
    const authClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await authClient.auth.getUser(token);
    if (error || !data?.user) return null;

    const user = data.user;
    const email = (user.email || "").toLowerCase().trim();
    const emailVerified = Boolean(user.email_confirmed_at);

    return {
      user,
      token,
      email,
      emailVerified,
      isSuperAdmin: emailVerified && SUPERADMIN_EMAILS.includes(email),
      isDevTest: emailVerified && VERIFIED_DEV_TEST_EMAILS.includes(email),
      isTeacherApprover: emailVerified && VERIFIED_TEACHER_APPROVER_EMAILS.includes(email),
    };
  } catch {
    return null;
  }
}

export function createUserSupabaseClient(token: string): SupabaseClient {
  return createClient(supabaseUrl, supabaseAnonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
}

export function getSupabaseAdminClient(): SupabaseClient | null {
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!serviceRoleKey || !supabaseUrl) return null;

  return createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function resolveSafeAppOrigin(req: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  const allowedOrigins = new Set<string>([
    "https://physflix.vercel.app",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
  ]);
  if (configured) {
    try {
      allowedOrigins.add(new URL(configured).origin);
    } catch {
      // ignore invalid env URL
    }
  }

  const candidate = req.nextUrl.origin;
  if (allowedOrigins.has(candidate)) {
    return candidate;
  }
  return configured || "https://physflix.vercel.app";
}

// Escape SQL LIKE wildcards so PostgREST .like() cannot be abused for wildcard deletion/enumeration.
export function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

export function isValidResourceId(id: unknown, maxLength = 120): id is string {
  return (
    typeof id === "string" &&
    id.length >= 1 &&
    id.length <= maxLength &&
    /^[A-Za-z0-9_-]+$/.test(id)
  );
}

// Server-side HMAC signer to verify genuine AI replies from /api/ai-answer before saving to /api/qa.
function getInternalSigningSecret(): string {
  return (
    process.env.INTERNAL_API_SIGNING_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.TOYYIBPAY_SECRET_KEY ||
    process.env.OPENROUTER_API_KEY3 ||
    process.env.OPENROUTER_API_KEY ||
    process.env.GEMINI_API_KEY ||
    "physflix-ephemeral-runtime-secret"
  );
}

export function signAiReplyPayload(questionId: string, answerText: string, expiresAtMs: number): string {
  const hmac = crypto.createHmac("sha256", getInternalSigningSecret());
  hmac.update(`${questionId}:${expiresAtMs}:${answerText}`);
  return `${expiresAtMs}.${hmac.digest("hex")}`;
}

export function verifyAiReplySignature(questionId: string, answerText: string, signature: unknown): boolean {
  if (typeof signature !== "string" || !signature.includes(".")) return false;
  const [expStr, providedHex] = signature.split(".");
  const expiresAtMs = Number(expStr);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs < Date.now() || !providedHex) return false;

  const expected = signAiReplyPayload(questionId, answerText, expiresAtMs);
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(signature, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

// Lightweight sliding-window rate limiter per authenticated user/route.
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = rateBuckets.get(key);

  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }

  if (!entry || entry.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (entry.count >= maxRequests) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }

  entry.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}
