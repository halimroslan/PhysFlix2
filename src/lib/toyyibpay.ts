import crypto from "crypto";

export interface ToyyibPayConfig {
  secretKey: string;
  categoryCode: string;
  baseUrl: string;
}

export function getToyyibPayConfig(): ToyyibPayConfig | null {
  const secretKey = process.env.TOYYIBPAY_SECRET_KEY?.trim();
  const categoryCode = process.env.TOYYIBPAY_CATEGORY_CODE?.trim();
  const rawUrl = (process.env.TOYYIBPAY_URL || "https://toyyibpay.com").trim();

  if (!secretKey || !categoryCode) {
    return null;
  }

  let baseUrl = "https://toyyibpay.com";
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol === "https:" &&
      (parsed.hostname === "toyyibpay.com" || parsed.hostname.endsWith(".toyyibpay.com"))
    ) {
      baseUrl = parsed.origin;
    }
  } catch {
    baseUrl = "https://toyyibpay.com";
  }

  return { secretKey, categoryCode, baseUrl };
}

export interface VerifiedToyyibTransaction {
  paid: boolean;
  billCode: string;
  orderId: string;
  amount: number;
  invoiceNo?: string;
}

/**
 * Authoritatively verifies a ToyyibPay bill payment directly against ToyyibPay's
 * server-side getBillTransactions API. Never trust client query params or unverified POST bodies.
 */
export async function verifyToyyibPayTransaction(
  billCode: string,
  expectedOrderId?: string
): Promise<VerifiedToyyibTransaction | null> {
  const cleanBillCode = (billCode || "").trim();
  if (!cleanBillCode || !/^[A-Za-z0-9_-]{4,40}$/.test(cleanBillCode)) {
    return null;
  }

  const config = getToyyibPayConfig();
  if (!config) return null;

  try {
    const formData = new URLSearchParams({
      billCode: cleanBillCode,
      billpaymentStatus: "1", // 1 = successful payment only
    });

    const response = await fetch(`${config.baseUrl}/index.php/api/getBillTransactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "PhysFlix/1.0",
      },
      body: formData.toString(),
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) return null;
    const raw = await response.json();
    if (!Array.isArray(raw) || raw.length === 0) return null;

    for (const tx of raw) {
      const status = String(tx?.billpaymentStatus || "").trim();
      const refOrderId = String(tx?.billExternalReferenceNo || "").trim();
      const amount = Number.parseFloat(String(tx?.billpaymentAmount || "0"));

      if (status !== "1" || !Number.isFinite(amount) || amount <= 0) continue;
      if (expectedOrderId && refOrderId && refOrderId !== expectedOrderId) continue;

      const isDevOrder = refOrderId.startsWith("DEV-T5-");
      const minExpectedAmount = isDevOrder ? 1.99 : 30.0;
      if (amount + 0.001 < minExpectedAmount) continue;

      return {
        paid: true,
        billCode: cleanBillCode,
        orderId: refOrderId || expectedOrderId || "",
        amount,
        invoiceNo: typeof tx?.billpaymentInvoiceNo === "string" ? tx.billpaymentInvoiceNo : undefined,
      };
    }

    return null;
  } catch {
    return null;
  }
}

export function signReturnState(userId: string, orderId: string): string {
  const secret =
    process.env.TOYYIBPAY_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    "";
  if (!secret) return "";
  return crypto
    .createHmac("sha256", secret)
    .update(`${userId}:${orderId}`)
    .digest("hex");
}

export function verifyReturnState(userId: string, orderId: string, sig: string): boolean {
  if (!userId || !orderId || !sig) return false;
  const expected = signReturnState(userId, orderId);
  if (!expected) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(sig, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
