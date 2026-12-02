import { stripe } from "@/lib/stripe";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/services/user";
import {
  sendReservationNotificationEmail,
  sendReservationFeeEmail,
} from "@/services/email/notifications";
import { createNotification, broadcastStatusChange } from "@/services/notification";
import { encryptEntityId } from "@/lib/encryption";

export const createStripeCheckoutSession = async (
  inquiryId: string,
  customAmount?: number,
  options?: { reservationId?: string; idempotencyKey?: string }
) => {
  if (!stripe) {
    throw new Error("Stripe not configured");
  }

  const user = await getCurrentUser();
  if (!user) {
    throw new Error("Unauthorized");
  }

  const inquiry = await db.inquiry.findUnique({
    where: { id: inquiryId },
    include: {
      listing: true,
      room: true,
    },
  });

  if (!inquiry) {
    throw new Error("Reservation request not found");
  }

  if (inquiry.userId !== user.id) {
    throw new Error("Unauthorized");
  }

  if (inquiry.status !== "APPROVED") {
    throw new Error("This inquiry must be approved by the landlord before payment.");
  }

  if (inquiry.paymentStatus === "PAID") {
    throw new Error("This reservation has already been paid.");
  }

  const requiredSlots = inquiry.isSoloBuyout
    ? inquiry.room?.capacity || 1
    : inquiry.occupantsCount || 1;
  if (!inquiry.room || inquiry.room.availableSlots < requiredSlots) {
    throw new Error("This room no longer has enough available slots for your booking.");
  }

  const totalPrice =
    customAmount && customAmount > 0
      ? customAmount
      : (inquiry as any).reservationFee || inquiry.room?.reservationFee || inquiry.listing.price || 0;

  if (totalPrice <= 0) {
    throw new Error("Invalid payment amount");
  }

  const baseUrl =
    process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.NODE_ENV === "production"
      ? "https://board-tau-rho.vercel.app"
      : "http://localhost:3000");

  const stripeSession = await stripe.checkout.sessions.create(
    {
      success_url: `${baseUrl}/reservations?status=success&method=STRIPE&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/reservations?status=cancelled`,
      payment_method_types: ["card"],
      mode: "payment",
      customer_email: user.email || undefined,
      client_reference_id: options?.reservationId || inquiryId,
      payment_intent_data: {
        receipt_email: user.email || undefined,
      },
      metadata: {
        inquiryId,
        ...(options?.reservationId ? { reservationId: options.reservationId } : {}),
        listingId: inquiry.listingId,
        roomId: inquiry.roomId,
        userId: user.id,
        totalPrice: String(totalPrice),
      },
      line_items: [
        {
          price_data: {
            currency: "php",
            unit_amount: Math.round(totalPrice * 100),
            product_data: {
              name: inquiry.listing.title,
              description: `Reservation for ${inquiry.listing.title} - ${inquiry.room?.name || "Room"}`,
              ...(inquiry.listing.imageSrc?.startsWith("http")
                ? { images: [inquiry.listing.imageSrc] }
                : {}),
            },
          },
          quantity: 1,
        },
      ],
      locale: "auto",
    },
    options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined
  );

  return { url: stripeSession.url, id: stripeSession.id };
};

export const handleStripeWebhook = async (session: any) => {
  const { inquiryId, listingId, roomId, userId, totalPrice } = session.metadata || {};

  if (!inquiryId || !listingId || !roomId || !userId || !totalPrice) {
    throw new Error("Invalid session metadata");
  }

  if (session.payment_status && session.payment_status !== "paid") {
    return { success: false, message: "Session is not paid" };
  }

  const pendingReservation = await db.reservation.findFirst({
    where: { inquiryId, status: "PENDING_PAYMENT" },
    include: { room: true, inquiry: true },
  });

  if (!pendingReservation) {
    return { success: true, alreadyProcessed: true };
  }

  const stripePaymentRef =
    (typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id) ||
    session.id ||
    `STRIPE-${pendingReservation.id.slice(-8).toUpperCase()}`;

  // 1. ATOMIC CLAIM: Only ONE concurrent caller (webhook retry or sync-payment) can flip PENDING_PAYMENT -> RESERVED
  const claimed = await db.reservation.updateMany({
    where: {
      id: pendingReservation.id,
      status: "PENDING_PAYMENT",
    },
    data: {
      status: "RESERVED",
      paymentStatus: "PAID",
      paymentMethod: "STRIPE" as any,
      paymentReference: stripePaymentRef,
    },
  });

  if (claimed.count === 0) {
    return { success: true, alreadyProcessed: true };
  }

  await db.inquiry.update({
    where: { id: inquiryId },
    data: {
      paymentStatus: "PAID",
      status: "APPROVED",
    },
  });

  const updatedReservation = await db.reservation.findUnique({
    where: { id: pendingReservation.id },
    include: {
      listing: true,
      user: true,
      room: true,
    },
  });

  if (!updatedReservation) {
    return { success: true };
  }

  // 2. ATOMIC INVENTORY DECREMENT: Supports isSoloBuyout and non-negative floor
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
    revalidatePath(`/listings/${listingId}`);
    try {
      await invalidateListingCaches({
        listingId,
        landlordId: updatedReservation.listing.userId,
      });
    } catch (e) {
      console.error("Cache clear error in Stripe webhook:", e);
    }
  }

  // 3. Trigger notifications (exactly once because of atomic reservation claim)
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
        `Success! Your reservation for ${updatedReservation.listing.title} is now confirmed. We look forward to your stay!`
      );

      await createNotification({
        userId: updatedReservation.userId!,
        type: "reservation",
        title: "Booking Confirmed!",
        description: `Your reservation for ${updatedReservation.listing.title} is now secured and confirmed.`,
        link: `/reservations?id=${encryptEntityId(updatedReservation.id)}`,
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
        description: `${updatedReservation.user?.name} has secured their reservation for ${updatedReservation.listing.title} via Stripe.`,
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
  } catch (emailError) {
    console.error("Failed to send reservation confirmation emails:", emailError);
  }

  return { success: true };
};
