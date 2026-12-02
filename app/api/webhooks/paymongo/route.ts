import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { verifyPayMongoSignature } from "@/services/payments/paymongo";
import { claimWebhookEvent, releaseWebhookEvent } from "@/lib/payments/idempotency";
import {
  sendReservationNotificationEmail,
  sendReservationFeeEmail,
} from "@/services/email/notifications";
import { createNotification, broadcastStatusChange } from "@/services/notification";
import { encryptEntityId } from "@/lib/encryption";

export async function POST(req: Request) {
  let claimedEventId: string | null = null;
  try {
    const rawBody = await req.text();
    const signatureHeader =
      req.headers.get("paymongo-signature") || req.headers.get("Paymongo-Signature");
    const webhookSecret = process.env.PAYMONGO_WEBHOOK_SECRET;

    // 1. Cryptographic signature verification (fail closed when secret is missing or signature invalid)
    if (!webhookSecret) {
      console.error("[PayMongo Webhook] PAYMONGO_WEBHOOK_SECRET is not configured.");
      return NextResponse.json({ message: "Webhook secret not configured" }, { status: 500 });
    }

    if (!verifyPayMongoSignature(rawBody, signatureHeader, webhookSecret)) {
      console.warn("[PayMongo Webhook] Invalid or missing PayMongo signature.");
      return NextResponse.json({ message: "Invalid webhook signature" }, { status: 401 });
    }

    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ message: "Malformed JSON payload" }, { status: 400 });
    }

    const eventId: string | undefined = payload?.data?.id;
    const eventType: string | undefined = payload?.data?.attributes?.type;
    const resource = payload?.data?.attributes?.resource;
    const resourceId: string | undefined = resource?.id;
    const resourceAttrs = resource?.attributes || {};
    const checkoutSessionId: string | undefined =
      resourceAttrs.checkout_session_id || (resource?.type === "checkout_session" ? resourceId : undefined);

    const metadata = resourceAttrs.metadata || {};
    const inquiryId: string | undefined = metadata?.inquiryId;

    // 2. Atomic event deduplication via Redis SET NX EX
    if (eventId) {
      const claimed = await claimWebhookEvent(`paymongo:${eventId}`);
      if (!claimed) {
        return NextResponse.json({ ok: true, deduplicated: true });
      }
      claimedEventId = `paymongo:${eventId}`;
    }

    switch (eventType) {
      case "checkout_session.payment.paid": {
        if (!inquiryId) {
          console.error("[PayMongo Webhook] No inquiryId found in metadata");
          return NextResponse.json({ message: "Invalid metadata" }, { status: 400 });
        }

        const pendingReservation = await db.reservation.findFirst({
          where: { inquiryId, status: "PENDING_PAYMENT" },
          include: { room: true, inquiry: true },
        });

        if (!pendingReservation) {
          return NextResponse.json({ ok: true, alreadyFinalized: true });
        }

        const paymongoPaymentId =
          resourceAttrs.payments?.[0]?.id ||
          checkoutSessionId ||
          resourceId ||
          `PAYMONGO-${pendingReservation.id.slice(-8).toUpperCase()}`;

        const methodStr = String(
          metadata?.paymentMethod || pendingReservation.paymentMethod || "GCASH"
        ).toUpperCase();

        // 3. Atomic status transition: only ONE worker can flip PENDING_PAYMENT -> RESERVED
        const claimedRes = await db.reservation.updateMany({
          where: {
            id: pendingReservation.id,
            status: "PENDING_PAYMENT",
          },
          data: {
            status: "RESERVED",
            paymentStatus: "PAID",
            paymentMethod: methodStr as any,
            paymentReference: paymongoPaymentId,
          },
        });

        if (claimedRes.count === 0) {
          return NextResponse.json({ ok: true, alreadyFinalized: true });
        }

        // Keep inquiry synchronized
        await db.inquiry.update({
          where: { id: inquiryId },
          data: { paymentStatus: "PAID", status: "APPROVED" },
        });

        const updatedReservation = await db.reservation.findUnique({
          where: { id: pendingReservation.id },
          include: { listing: true, user: true, room: true },
        });

        if (!updatedReservation) {
          return NextResponse.json({ ok: true });
        }

        // 4. Atomic guarded room-slot decrement (supports isSoloBuyout + non-negative floor)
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
            // Floor to 0 instead of going negative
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
          revalidatePath(`/listings/${updatedReservation.listingId}`);
          try {
            await invalidateListingCaches({
              listingId: updatedReservation.listingId,
              landlordId: updatedReservation.listing.userId,
            });
          } catch (e) {
            console.error("Cache clear error in PayMongo webhook:", e);
          }
        }

        // 5. Trigger notifications (exactly once because of atomic reservation claim)
        try {
          const landlord = await db.user.findUnique({
            where: { id: updatedReservation.listing.userId },
            select: { email: true, name: true },
          });

          if (updatedReservation.user?.email) {
            await sendReservationNotificationEmail(
              updatedReservation.user,
              updatedReservation.listing,
              "RESERVED",
              "Booking Confirmed!",
              `Your payment was successful! Your reservation for ${updatedReservation.listing.title} is now secured.`
            );

            await createNotification({
              userId: updatedReservation.userId!,
              type: "reservation",
              title: "Booking Confirmed!",
              description: `Payment successful! Your reservation for ${updatedReservation.listing.title} is now secured.`,
              link: `/reservations?id=${updatedReservation.id}`,
            });
          }

          if (landlord?.email) {
            await sendReservationFeeEmail(
              landlord,
              updatedReservation.user!,
              updatedReservation.listing,
              updatedReservation.totalPrice
            );

            await createNotification({
              userId: updatedReservation.listing.userId,
              type: "reservation",
              title: "New Confirmed Reservation",
              description: `${updatedReservation.user?.name} has secured their reservation for ${updatedReservation.listing.title} via PayMongo.`,
              link: `/landlord/reservations?id=${encryptEntityId(updatedReservation.id)}`,
            });

            await broadcastStatusChange({
              tenantId: updatedReservation.userId!,
              landlordId: updatedReservation.listing.userId,
              entityType: "reservation",
              entityId: updatedReservation.id,
              status: "RESERVED",
              payload: updatedReservation,
            });
          }
        } catch (notifErr) {
          console.error("Failed PayMongo notifications:", notifErr);
        }
        break;
      }

      case "checkout_session.expired": {
        if (inquiryId) {
          // NEVER clobber a PAID / RESERVED / CHECKED_IN booking from an older abandoned checkout session!
          await db.reservation.updateMany({
            where: {
              inquiryId,
              status: "PENDING_PAYMENT",
              paymentStatus: { not: "PAID" },
              ...(checkoutSessionId ? { paymentReference: checkoutSessionId } : {}),
            },
            data: {
              status: "EXPIRED",
              paymentStatus: "FAILED",
            },
          });
        }
        break;
      }

      case "payment.failed": {
        if (inquiryId) {
          // Only mark failed if still PENDING_PAYMENT and not already PAID
          await db.reservation.updateMany({
            where: {
              inquiryId,
              status: "PENDING_PAYMENT",
              paymentStatus: { not: "PAID" },
            },
            data: {
              paymentStatus: "FAILED",
            },
          });
        }
        break;
      }

      default:
        break;
    }

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    if (claimedEventId) {
      await releaseWebhookEvent(claimedEventId);
    }
    console.error("PayMongo Webhook Error:", err?.message || err);
    return NextResponse.json({ message: "Webhook handler failed" }, { status: 500 });
  }
}
