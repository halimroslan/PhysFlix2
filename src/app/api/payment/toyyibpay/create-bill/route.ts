import { NextRequest, NextResponse } from "next/server";
import {
  checkDistributedRateLimit,
  createUserSupabaseClient,
  getSupabaseAdminClient,
  getVerifiedRequestAuth,
  recordSecurityAuditLog,
  resolveSafeAppOrigin,
} from "@/lib/serverAuth";
import { getToyyibPayConfig, signReturnState } from "@/lib/toyyibpay";

export async function POST(req: NextRequest) {
  try {
    const auth = await getVerifiedRequestAuth(req);
    if (!auth) {
      return NextResponse.json(
        { error: "Pengesahan akaun diperlukan. Sila log masuk semula." },
        { status: 401 }
      );
    }

    const limit = await checkDistributedRateLimit(`create-bill:${auth.user.id}`, 10, 10 * 60 * 1000);
    if (!limit.allowed) {
      return NextResponse.json(
        { error: "Terlalu banyak cubaan mencipta bil. Sila tunggu sebentar." },
        { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } }
      );
    }

    const config = getToyyibPayConfig();
    if (!config) {
      console.error("ToyyibPay configuration missing in environment variables.");
      return NextResponse.json(
        { error: "Konfigurasi gerbang pembayaran tidak lengkap di pelayan." },
        { status: 500 }
      );
    }

    const body = await req.json();
    const { userName, userPhone } = body || {};

    // Always derive identity & pricing tier from the verified Supabase JWT, never from client body.
    const userId = auth.user.id;
    const emailClean = auth.email;
    const isDev = auth.isDevTest;

    // Validation for User Name and Phone Number (Wajib diisi secara manual)
    const cleanName = typeof userName === "string" ? userName.trim().slice(0, 120) : "";
    const rawPhone = (userPhone ?? "").toString().trim().replace(/[-\s]/g, "");
    const phoneDigits = rawPhone.replace(/\D/g, "");

    if (!cleanName || cleanName.length < 3) {
      return NextResponse.json(
        { error: "Sila masukkan nama penuh anda (sekurang-kurangnya 3 huruf)." },
        { status: 400 }
      );
    }

    if (!phoneDigits || phoneDigits.length < 10 || phoneDigits.length > 11 || !phoneDigits.startsWith("01")) {
      return NextResponse.json(
        { error: "Sila masukkan nombor telefon yang sah (contoh: 0123456789 atau 01112345678)." },
        { status: 400 }
      );
    }

    const cleanPhone = phoneDigits;
    const orderId = isDev ? `DEV-T5-${Date.now()}` : `PFX-T5-${Date.now()}`;

    // Save/update payer's own display_name & phone_number via authenticated RLS client.
    try {
      const userClient = createUserSupabaseClient(auth.token);
      await userClient
        .from("profiles")
        .update({
          display_name: cleanName,
          phone_number: cleanPhone,
        })
        .eq("id", userId);
    } catch (err) {
      console.warn("Could not save phone_number to profile:", err);
    }

    // Record pending order ID server-side when service role is configured so webhook callback can match reliably.
    const adminClient = getSupabaseAdminClient();
    if (adminClient) {
      try {
        await adminClient
          .from("profiles")
          .update({ premium_order_id: orderId })
          .eq("id", userId);
      } catch (err) {
        console.warn("Could not record pending premium_order_id:", err);
      }
    }

    const origin = resolveSafeAppOrigin(req);
    const sig = signReturnState(userId, orderId);

    const returnUrl = `${origin}/api/payment/toyyibpay/return?userId=${encodeURIComponent(userId)}&orderId=${encodeURIComponent(orderId)}&sig=${encodeURIComponent(sig)}`;
    const callbackUrl = `${origin}/api/payment/toyyibpay/callback`;

    // 199 cents (RM 1.99) strictly for verified developer accounts, 3000 cents (RM 30.00) for public
    const billAmountCents = isDev ? "199" : "3000";
    const billName = isDev ? "PhysFlix T5 SPM (Ujian Dev)" : "PhysFlix T5 SPM (1 Tahun)";
    const billDescription = isDev
      ? "Ujian Transaksi FPX Pembangun PhysFlix"
      : "Akses Penuh 29 Modul Video Fizik SPM Tingkatan 5";

    const formData = new URLSearchParams({
      userSecretKey: config.secretKey,
      categoryCode: config.categoryCode,
      billName,
      billDescription,
      billPriceSetting: "1",
      billPayorInfo: "1",
      billAmount: billAmountCents,
      billReturnUrl: returnUrl,
      billCallbackUrl: callbackUrl,
      billExternalReferenceNo: orderId,
      billTo: cleanName,
      billEmail: emailClean || "pelajar@physflix.com",
      billPhone: cleanPhone,
      billPaymentChannel: "0", // FPX
    });

    const response = await fetch(`${config.baseUrl}/index.php/api/createBill`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "PhysFlix/1.0",
      },
      body: formData.toString(),
      signal: AbortSignal.timeout(10000),
    });

    const rawText = await response.text();
    let data: unknown;
    try {
      data = JSON.parse(rawText);
    } catch {
      console.error("Failed to parse ToyyibPay createBill response.");
      return NextResponse.json(
        { error: "Ralat komunikasi dengan gerbang ToyyibPay." },
        { status: 502 }
      );
    }

    if (Array.isArray(data) && typeof data[0]?.BillCode === "string" && /^[A-Za-z0-9_-]{4,40}$/.test(data[0].BillCode)) {
      const billCode = data[0].BillCode;
      const paymentUrl = `${config.baseUrl}/${billCode}`;
      await recordSecurityAuditLog({
        actorId: userId,
        actorEmail: emailClean,
        action: "payment_bill_created",
        targetType: "profiles",
        targetId: userId,
        metadata: { orderId, billCode, amount: isDev ? "1.99" : "30.00", isDev },
      });
      return NextResponse.json({
        success: true,
        billCode,
        paymentUrl,
        orderId,
        amount: isDev ? "RM 1.99" : "RM 30.00",
        isDev,
      });
    }

    if (typeof data === "object" && data !== null && "status" in data && (data as { status?: string }).status === "error") {
      return NextResponse.json(
        { error: "Gagal mencipta bil ToyyibPay. Sila semak maklumat dan cuba lagi." },
        { status: 400 }
      );
    }

    return NextResponse.json(
      { error: "Maklum balas tidak dijangka dari ToyyibPay." },
      { status: 502 }
    );
  } catch (error) {
    console.error("ToyyibPay createBill API error:", error);
    return NextResponse.json(
      { error: "Ralat pelayan dalaman semasa mencipta bil." },
      { status: 500 }
    );
  }
}
