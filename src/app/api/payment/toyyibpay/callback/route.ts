import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdminClient, recordSecurityAuditLog } from "@/lib/serverAuth";
import { verifyToyyibPayTransaction } from "@/lib/toyyibpay";

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const status = formData.get("status")?.toString().trim(); // 1 = success
    const billcode = formData.get("billcode")?.toString().trim() || "";
    const orderId = formData.get("order_id")?.toString().trim() || "";

    if (status !== "1" || !billcode || !orderId) {
      return new NextResponse("OK", { status: 200 });
    }

    // Always re-verify payment status & paid amount directly with ToyyibPay API before mutating DB.
    const verified = await verifyToyyibPayTransaction(billcode, orderId);
    if (!verified?.paid) {
      console.warn("ToyyibPay callback rejected: transaction could not be verified.", { billcode, orderId });
      await recordSecurityAuditLog({
        action: "payment_callback_rejected_unverified",
        targetType: "payment_callback",
        targetId: orderId || billcode,
        metadata: { billcode },
      });
      return new NextResponse("Unverified", { status: 400 });
    }

    const adminClient = getSupabaseAdminClient();
    if (!adminClient) {
      console.error("SUPABASE_SERVICE_ROLE_KEY not configured; callback cannot update profiles.");
      return new NextResponse("Server misconfigured", { status: 500 });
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
      })
      .eq("premium_order_id", verified.orderId || orderId);

    if (error) {
      console.error("Callback database sync failed:", error.message);
      return new NextResponse("Error", { status: 500 });
    }

    await recordSecurityAuditLog({
      action: "premium_activated_callback",
      targetType: "profiles",
      targetId: verified.orderId || orderId,
      metadata: { billCode: verified.billCode, amount: verified.amount },
    });

    return new NextResponse("OK", { status: 200 });
  } catch (error) {
    console.error("Callback error:", error);
    return new NextResponse("Error", { status: 500 });
  }
}
