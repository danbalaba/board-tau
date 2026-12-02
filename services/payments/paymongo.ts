import axios from "axios";
import crypto from "crypto";

function getPayMongoAuthHeader() {
  const secretKey = process.env.PAYMONGO_SECRET_KEY;
  if (!secretKey) {
    throw new Error("PayMongo Secret Key not configured in environment variables (PAYMONGO_SECRET_KEY).");
  }
  return {
    Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`,
    "Content-Type": "application/json",
  };
}

export const createPayMongoCheckoutSession = async ({
  amount,
  description,
  name,
  email,
  inquiryId,
  reservationId,
  paymentMethod,
  idempotencyKey,
}: {
  amount: number;
  description: string;
  name: string;
  email: string;
  inquiryId: string;
  reservationId?: string;
  paymentMethod: "GCASH" | "MAYA";
  idempotencyKey?: string;
}) => {
  const authHeader = getPayMongoAuthHeader();

  try {
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
    const paymongoMethod = paymentMethod === "GCASH" ? "gcash" : "paymaya";

    const response = await axios.post(
      "https://api.paymongo.com/v1/checkout_sessions",
      {
        data: {
          attributes: {
            send_email_receipt: true,
            show_description: true,
            show_line_items: true,
            description,
            billing: {
              name: name || "BoardTAU User",
              email: email || undefined,
            },
            line_items: [
              {
                amount: Math.round(amount * 100), // PayMongo uses centavos
                currency: "PHP",
                description,
                name: "Reservation Fee",
                quantity: 1,
              },
            ],
            payment_method_types: [paymongoMethod],
            success_url: `${baseUrl}/reservations?status=success&method=${paymentMethod}`,
            cancel_url: `${baseUrl}/reservations?status=cancelled`,
            metadata: {
              inquiryId,
              ...(reservationId ? { reservationId } : {}),
              paymentMethod,
            },
          },
        },
      },
      {
        headers: {
          ...authHeader,
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
      }
    );

    const sessionId: string | undefined = response.data?.data?.id;
    const checkoutUrl: string | undefined = response.data?.data?.attributes?.checkout_url;

    return { url: checkoutUrl, sessionId };
  } catch (error: any) {
    console.error("PayMongo Error:", error.response?.data || error.message);
    throw new Error(error.response?.data?.errors?.[0]?.detail || "Failed to create PayMongo session");
  }
};

/**
 * Retrieves a PayMongo checkout session live from PayMongo API to verify payment status server-side.
 */
export const retrievePayMongoCheckoutSession = async (sessionId: string) => {
  if (!sessionId || !sessionId.startsWith("cs_")) {
    return null;
  }
  const authHeader = getPayMongoAuthHeader();
  const response = await axios.get(
    `https://api.paymongo.com/v1/checkout_sessions/${encodeURIComponent(sessionId)}`,
    { headers: authHeader }
  );
  return response.data?.data ?? null;
};

/**
 * Cryptographically verifies a PayMongo webhook signature header (`Paymongo-Signature`).
 * Format: `t=<unix_timestamp>,te=<test_hmac_hex>,li=<live_hmac_hex>`
 * Signed payload: `${t}.${rawPayload}` using HMAC-SHA256 with `PAYMONGO_WEBHOOK_SECRET`.
 */
export const verifyPayMongoSignature = (
  rawPayload: string,
  signatureHeader: string | null | undefined,
  webhookSecret: string | null | undefined,
  toleranceSeconds = 300
): boolean => {
  if (!rawPayload || !signatureHeader || !webhookSecret) {
    return false;
  }

  try {
    const parts = signatureHeader.split(",").reduce<Record<string, string>>((acc, segment) => {
      const idx = segment.indexOf("=");
      if (idx > 0) {
        const key = segment.slice(0, idx).trim();
        const val = segment.slice(idx + 1).trim();
        if (key && val) acc[key] = val;
      }
      return acc;
    }, {});

    const timestamp = parts["t"];
    if (!timestamp || !/^\d+$/.test(timestamp)) {
      return false;
    }

    // Replay-attack window protection
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (toleranceSeconds > 0 && Math.abs(nowSeconds - Number(timestamp)) > toleranceSeconds) {
      return false;
    }

    const isLiveKey = (process.env.PAYMONGO_SECRET_KEY || "").startsWith("sk_live_");
    const candidateSigs = isLiveKey
      ? [parts["li"]].filter(Boolean)
      : [parts["te"], parts["li"]].filter(Boolean);

    if (candidateSigs.length === 0) {
      return false;
    }

    const expectedHex = crypto
      .createHmac("sha256", webhookSecret.trim())
      .update(`${timestamp}.${rawPayload}`, "utf8")
      .digest("hex");

    const expectedBuf = Buffer.from(expectedHex, "hex");

    return candidateSigs.some((sig) => {
      if (!/^[0-9a-fA-F]+$/.test(sig) || sig.length !== expectedHex.length) {
        return false;
      }
      const sigBuf = Buffer.from(sig, "hex");
      return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
    });
  } catch {
    return false;
  }
};
