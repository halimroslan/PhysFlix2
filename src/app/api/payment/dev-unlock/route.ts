import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdminClient, getVerifiedRequestAuth } from "@/lib/serverAuth";

/**
 * Strictly developer-only simulation endpoint for instant Premium unlock testing.
 * Enforces verified Supabase JWT + confirmed email + DEV_TEST_EMAILS allowlist on the server.
 */
export async function POST(req: NextRequest) {
  const auth = await getVerifiedRequestAuth(req);
  if (!auth) {
    return NextResponse.json({ error: "Pengesahan diperlukan." }, { status: 401 });
  }

  if (!auth.isDevTest) {
    return NextResponse.json(
      { error: "Akses ditolak: Hanya akaun pembangun yang disahkan dibenarkan." },
      { status: 403 }
    );
  }

  const adminClient = getSupabaseAdminClient();
  if (!adminClient) {
    return NextResponse.json(
      { error: "SUPABASE_SERVICE_ROLE_KEY belum dikonfigurasi pada pelayan." },
      { status: 503 }
    );
  }

  const now = new Date();
  const oneYearLater = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  const { error } = await adminClient
    .from("profiles")
    .update({
      is_premium: true,
      premium_activated_at: now.toISOString(),
      premium_expires_at: oneYearLater.toISOString(),
      premium_order_id: `DEV-SIM-${Date.now()}`,
    })
    .eq("id", auth.user.id);

  if (error) {
    console.error("Dev unlock update error:", error.message);
    return NextResponse.json({ error: "Gagal mengaktifkan akses ujian." }, { status: 500 });
  }

  return NextResponse.json({
    success: true,
    expiresAt: oneYearLater.toISOString(),
  });
}
