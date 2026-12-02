import { NextResponse } from "next/server";
import { getCurrentUser } from "@/services/user";
import { db } from "@/lib/db";
import { stripe } from "@/lib/stripe";
import { retrievePayMongoCheckoutSession } from "@/services/payments/paymongo";
import { acquireSingleFlightLock, releaseSingleFlightLock } from "@/lib/payments/idempotency";
import { sendReservationNotificationEmail } from "@/services/email/notifications";
import { createNotification, broadcastStatusChange } from "@/services/notification";
import { encryptEntityId } from "@/lib/encryption";

async function verifyPaymentWithProvider(params: {
  sessionId?: string | null;
  storedReference?: string | null;
  paymentMethod?: string | null;
  inquiryId?: string | null;
  reservationId: string;
}): Promise<{ verified: boolean; paymentReference?: string; paymentMethod?: string }> {
  const candidateRef = params.sessionId || params.storedReference || "";

  // 1. Verify against Stripe API when a Stripe Checkout Session ID is present
  if (candidateRef.startsWith("cs_test_") || candidateRef.startsWith("cs_live_")) {
    if (!stripe) return { verified: false };
    try {
      const stripeSession = await stripe.checkout.sessions.retrieve(candidateRef);
      const stripeInquiryId = stripeSession.metadata?.inquiryId;
      const stripeReservationId = stripeSession.metadata?.reservationId;
      const matchesInquiry = Boolean(
        params.inquiryId && stripeInquiryId && stripeInquiryId === params.inquiryId
      );
      const matchesReservation = Boolean(
        params.reservationId && stripeReservationId && stripeReservationId === params.reservationId
      );
      const metadataMatches = matchesInquiry || matchesReservation;

      if (metadataMatches && stripeSession.payment_status === "paid") {
        const ref =
          (typeof stripeSession.payment_intent === "string"
            ? stripeSession.payment_intent
            : stripeSession.payment_intent?.id) || stripeSession.id;
        return { verified: true, paymentReference: ref, paymentMethod: "STRIPE" };
      }
      return { verified: false };
    } catch (err) {
      console.error("[SyncPayment] Stripe verification failed:", err);
      return { verified: false };
    }
  }

  // 2. Verify against PayMongo API when a PayMongo Checkout Session ID is present
  if (candidateRef.startsWith("cs_")) {
    try {
      const pmSession = await retrievePayMongoCheckoutSession(candidateRef);
      const attrs = pmSession?.attributes;
      const pmInquiryId = attrs?.metadata?.inquiryId;
      const pmReservationId = attrs?.metadata?.reservationId;
      const matchesInquiry = Boolean(
        params.inquiryId && pmInquiryId && pmInquiryId === params.inquiryId
      );
      const matchesReservation = Boolean(
        params.reservationId && pmReservationId && pmReservationId === params.reservationId
      );
      const metadataMatches = matchesInquiry || matchesReservation;
      const paymentIntentStatus = attrs?.payment_intent?.attributes?.status;
      const paymentsList = Array.isArray(attrs?.payments) ? attrs.payments : [];
      const paidPayment = paymentsList.find((p: any) => p?.attributes?.status === "paid");

      if (metadataMatches && (paymentIntentStatus === "succeeded" || paidPayment)) {
        const ref = paidPayment?.id || candidateRef;
        const method = String(
          attrs?.metadata?.paymentMethod || params.paymentMethod || "GCASH"
        ).toUpperCase();
        return { verified: true, paymentReference: ref, paymentMethod: method };
      }
      return { verified: false };
    } catch (err) {
      console.error("[SyncPayment] PayMongo verification failed:", err);
      return { verified: false };
    }
  }

  return { verified: false };
}

async function handleSyncPayment(req: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const url = new URL(req.url);
    let sessionId = url.searchParams.get("session_id");
    let reservationId = url.searchParams.get("reservationId");

    if (req.method === "POST") {
      try {
        const body = await req.json();
        if (body?.sessionId) sessionId = String(body.sessionId);
        if (body?.reservationId) reservationId = String(body.reservationId);
      } catch {
        // Optional body
      }
    }

    const pendingReservation = await db.reservation.findFirst({
      where: {
        userId: user.id,
        status: "PENDING_PAYMENT",
        ...(reservationId ? { id: reservationId } : {}),
      },
      orderBy: { createdAt: "desc" },
      include: { room: true, inquiry: true },
    });

    if (!pendingReservation) {
      return NextResponse.json({
        success: true,
        message: "No pending payments found",
        alreadyFinalized: true,
      });
    }

    const lockKey = `lock:sync-payment:${pendingReservation.id}`;
    const acquired = await acquireSingleFlightLock(lockKey, 20);
    if (!acquired) {
      return NextResponse.json(
        { success: false, message: "Payment verification already in progress" },
        { status: 409 }
      );
    }

    try {
      // CRITICAL SECURITY FIX: Always verify payment live with Stripe or PayMongo before confirming!
      const verification = await verifyPaymentWithProvider({
        sessionId,
        storedReference: pendingReservation.paymentReference,
        paymentMethod: pendingReservation.paymentMethod,
        inquiryId: pendingReservation.inquiryId,
        reservationId: pendingReservation.id,
      });

      if (!verification.verified) {
        return NextResponse.json(
          {
            success: false,
            status: "PENDING_PAYMENT",
            message: "Payment is still awaiting confirmation from the payment provider.",
          },
          { status: 202 }
        );
      }

      const finalRef =
        verification.paymentReference ||
        pendingReservation.paymentReference ||
        `REF-${pendingReservation.id.slice(-8).toUpperCase()}`;
      const finalMethod = verification.paymentMethod || pendingReservation.paymentMethod || "GCASH";

      // Prevent replaying a previously redeemed Stripe/PayMongo paymentReference across reservations
      const alreadyRedeemed = await db.reservation.findFirst({
        where: {
          id: { not: pendingReservation.id },
          paymentReference: finalRef,
          paymentStatus: "PAID",
        },
        select: { id: true },
      });
      if (alreadyRedeemed) {
        return NextResponse.json(
          {
            success: false,
            error: "This payment reference has already been redeemed for another reservation.",
          },
          { status: 409 }
        );
      }

      // ATOMIC STATUS TRANSITION: Prevents race with webhook handlers
      const claimed = await db.reservation.updateMany({
        where: {
          id: pendingReservation.id,
          status: "PENDING_PAYMENT",
        },
        data: {
          status: "RESERVED",
          paymentStatus: "PAID",
          paymentMethod: finalMethod as any,
          paymentReference: finalRef,
        },
      });

      if (claimed.count === 0) {
        return NextResponse.json({
          success: true,
          message: "Payment already synchronized via webhook",
          reservationId: pendingReservation.id,
        });
      }

      if (pendingReservation.inquiryId) {
        await db.inquiry.update({
          where: { id: pendingReservation.inquiryId },
          data: {
            status: "APPROVED" as any,
            paymentStatus: "PAID",
          },
        });
      }

      const updatedReservation = await db.reservation.findUnique({
        where: { id: pendingReservation.id },
        include: { listing: true, user: true, room: true },
      });

      if (!updatedReservation) {
        return NextResponse.json({ success: true, reservationId: pendingReservation.id });
      }

      // ATOMIC INVENTORY LOCK (handles isSoloBuyout + non-negative floor)
      if (updatedReservation.room) {
        const isSoloBuyout = Boolean(
          updatedReservation.isSoloBuyout || pendingReservation.inquiry?.isSoloBuyout
        );
        const slotsToSubtract = isSoloBuyout
          ? updatedReservation.room.capacity
          : Number(pendingReservation.inquiry?.occupantsCount || updatedReservation.occupantsCount) || 1;

        const decRes = await db.room.updateMany({
          where: {
            id: updatedReservation.roomId,
            availableSlots: { gte: slotsToSubtract },
          },
          data: {
            availableSlots: { decrement: slotsToSubtract },
          },
        });

        if (decRes.count === 0) {
          await db.room.update({
            where: { id: updatedReservation.roomId },
            data: { availableSlots: 0, status: "FULL" },
          });
        } else {
          const refreshedRoom = await db.room.findUnique({
            where: { id: updatedReservation.roomId },
            select: { availableSlots: true },
          });
          if (refreshedRoom && refreshedRoom.availableSlots <= 0) {
            await db.room.update({
              where: { id: updatedReservation.roomId },
              data: { status: "FULL" },
            });
          }
        }

        const { revalidatePath } = await import("next/cache");
        const { invalidateListingCaches } = await import("@/lib/redis");
        revalidatePath(`/listings/${pendingReservation.listingId}`);
        try {
          await invalidateListingCaches({
            listingId: pendingReservation.listingId,
            landlordId: updatedReservation.listing.userId,
          });
        } catch (e) {
          console.error("Cache clear error in sync-payment:", e);
        }
      }

      try {
        const listing = updatedReservation.listing;
        if (listing) {
          await createNotification({
            userId: listing.userId,
            type: "reservation",
            title: "New Confirmed Reservation",
            description: `${user.name || "A student"} paid the reservation fee for ${listing.title}. Room is now RESERVED!`,
            link: `/landlord/reservations?id=${encryptEntityId(updatedReservation.id)}`,
          });

          await broadcastStatusChange({
            tenantId: updatedReservation.userId!,
            landlordId: listing.userId,
            entityType: "reservation",
            entityId: updatedReservation.id,
            status: "RESERVED",
            payload: updatedReservation,
          });

          const landlord = await db.user.findUnique({
            where: { id: listing.userId },
            select: { email: true, name: true },
          });

          if (updatedReservation.user?.email) {
            await sendReservationNotificationEmail(
              updatedReservation.user,
              updatedReservation.listing,
              "RESERVED",
              "Booking Confirmed!",
              `Success! Your payment for ${updatedReservation.listing.title} has been verified and your stay is now secured.`
            );

            await createNotification({
              userId: updatedReservation.userId!,
              type: "reservation",
              title: "Booking Confirmed!",
              description: `Success! Your payment for ${updatedReservation.listing.title} has been verified and your stay is now secured.`,
              link: `/reservations?id=${updatedReservation.id}`,
            });
          }

          if (landlord?.email) {
            await sendReservationNotificationEmail(
              landlord,
              updatedReservation.listing,
              "RESERVED",
              "New Confirmed Reservation",
              `${updatedReservation.user?.name} has finalized their payment for ${updatedReservation.listing.title}.`,
              true
            );
          }
        }
      } catch (notifError) {
        console.error("Failed to create payment notification:", notifError);
      }

      return NextResponse.json({
        success: true,
        message: "Payment verified and synchronized successfully",
        reservationId: pendingReservation.id,
      });
    } finally {
      await releaseSingleFlightLock(lockKey);
    }
  } catch (error: any) {
    console.error("[SYNC_PAYMENT_ERROR]", error);
    return NextResponse.json({ error: "Internal Error" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  return handleSyncPayment(req);
}
