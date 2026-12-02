import { NextResponse } from "next/server";
import { createStripeCheckoutSession } from "@/services/payments/stripe";
import { getPostHogClient } from "@/lib/posthog-server";
import { getCurrentUser } from "@/services/user";
import { db } from "@/lib/db";
import {
  acquireSingleFlightLock,
  releaseSingleFlightLock,
  getIdempotencyKeyFromRequest,
} from "@/lib/payments/idempotency";

export async function POST(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { inquiryId } = await request.json();

    if (!inquiryId || typeof inquiryId !== "string") {
      return NextResponse.json({ error: "Inquiry ID is required" }, { status: 400 });
    }

    const lockKey = `lock:checkout:inquiry:${user.id}:${inquiryId}`;
    const acquired = await acquireSingleFlightLock(lockKey, 20);
    if (!acquired) {
      return NextResponse.json(
        { error: "Checkout session creation is already in progress. Please wait." },
        { status: 409 }
      );
    }

    try {
      const reqIdemKey = getIdempotencyKeyFromRequest(request);
      const idempotencyKey =
        reqIdemKey || `stripe_inq_${inquiryId}_${Math.floor(Date.now() / 60000)}`;

      const session = await createStripeCheckoutSession(inquiryId, undefined, {
        idempotencyKey,
      });

      if (session?.id) {
        await db.reservation.updateMany({
          where: { inquiryId, userId: user.id, status: "PENDING_PAYMENT" },
          data: { paymentReference: session.id, paymentMethod: "STRIPE" },
        });
      }

      try {
        const posthog = getPostHogClient();
        posthog.capture({
          distinctId: user.id,
          event: "checkout_session_created",
          properties: {
            inquiry_id: inquiryId,
            stripe_session_id: session?.id,
          },
        });
        await posthog.flush();
      } catch (phErr) {
        console.error("PostHog checkout_session_created capture failed:", phErr);
      }

      return NextResponse.json(session);
    } finally {
      await releaseSingleFlightLock(lockKey);
    }
  } catch (error: any) {
    console.error("Error creating Stripe checkout session:", error);
    return NextResponse.json({ error: error.message || "Checkout failed" }, { status: 500 });
  }
}
