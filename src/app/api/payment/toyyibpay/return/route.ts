import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdminClient, recordSecurityAuditLog, resolveSafeAppOrigin } from "@/lib/serverAuth";
import { verifyReturnState, verifyToyyibPayTransaction } from "@/lib/toyyibpay";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  const origin = resolveSafeAppOrigin(req);

  try {
    const searchParams = req.nextUrl.searchParams;
    const statusId = searchParams.get("status_id"); // 1: Success, 2: Pending, 3: Failed
    const billcode = (searchParams.get("billcode") || "").trim();
    const orderId = (searchParams.get("order_id") || searchParams.get("orderId") || "").trim();
    const userId = (searchParams.get("userId") || "").trim();
    const sig = (searchParams.get("sig") || "").trim();

    if (statusId === "1") {
      // 1. Validate HMAC return state so userId/orderId cannot be tampered with in query params.
      if (!UUID_REGEX.test(userId) || !verifyReturnState(userId, orderId, sig)) {
        await recordSecurityAuditLog({
          action: "payment_return_rejected_hmac",
          targetType: "payment_return",
          targetId: orderId || billcode || "unknown",
          metadata: { billcode, statusId },
        });
        const failUrl = new URL("/", origin);
        failUrl.searchParams.set("payment", "unverified");
        return NextResponse.redirect(failUrl);
      }

      // 2. Authoritatively verify settlement directly with ToyyibPay API.
      const verified = await verifyToyyibPayTransaction(billcode, orderId);
      if (!verified?.paid) {
        await recordSecurityAuditLog({
          actorId: userId,
          action: "payment_return_rejected_unverified",
          targetType: "payment_return",
          targetId: orderId || billcode || "unknown",
          metadata: { billcode },
        });
        const failUrl = new URL("/", origin);
        failUrl.searchParams.set("payment", "unverified");
        return NextResponse.redirect(failUrl);
      }

      // 3. Activate premium strictly via server-side Supabase Service Role client.
      const adminClient = getSupabaseAdminClient();
      if (!adminClient) {
        console.error("SUPABASE_SERVICE_ROLE_KEY not configured; cannot activate premium on return.");
        const pendingUrl = new URL("/", origin);
        pendingUrl.searchParams.set("payment", "pending");
        return NextResponse.redirect(pendingUrl);
      }

      const now = new Date();
      const oneYearLater = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

      const { error } = await adminClient
        .from("profiles")
        .update({
          is_premium: true,
          premium_activated_at: now.toISOString(),
          premium_expires_at: oneYearLater.toISOString(),
          premium_billcode: verified.billCode,
          premium_order_id: verified.orderId || orderId,
        })
        .eq("id", userId);

      if (error) {
        console.error("Database update error on verified payment return:", error.message);
        const pendingUrl = new URL("/", origin);
        pendingUrl.searchParams.set("payment", "pending");
        return NextResponse.redirect(pendingUrl);
      }

      await recordSecurityAuditLog({
        actorId: userId,
        action: "premium_activated_return",
        targetType: "profiles",
        targetId: userId,
        metadata: { billCode: verified.billCode, orderId: verified.orderId || orderId, amount: verified.amount },
      });

      const redirectUrl = new URL("/", origin);
      redirectUrl.searchParams.set("payment", "success");
      return NextResponse.redirect(redirectUrl);
    }

    const redirectUrl = new URL("/", origin);
    redirectUrl.searchParams.set("payment", statusId === "2" ? "pending" : "failed");
    return NextResponse.redirect(redirectUrl);
  } catch (error) {
    console.error("Return route error:", error);
    return NextResponse.redirect(new URL("/?payment=error", origin));
  }
}
