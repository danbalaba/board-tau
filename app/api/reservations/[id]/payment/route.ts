import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/services/user";
import { createStripeCheckoutSession } from "@/services/payments/stripe";
import { createPayMongoCheckoutSession } from "@/services/payments/paymongo";
import {
  acquireSingleFlightLock,
  releaseSingleFlightLock,
  getIdempotencyKeyFromRequest,
} from "@/lib/payments/idempotency";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const resolvedParams = await params;
    const reservationId = resolvedParams.id;

    if (!reservationId) {
      return NextResponse.json({ message: "Missing reservation ID" }, { status: 400 });
    }

    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    // Per-reservation single-flight mutex prevents rapid double-clicks from spawning parallel checkout sessions
    const lockKey = `lock:payment:${reservationId}`;
    const acquired = await acquireSingleFlightLock(lockKey, 20);
    if (!acquired) {
      return NextResponse.json(
        { message: "A payment session is already being prepared. Please wait a moment." },
        { status: 409 }
      );
    }

    try {
      const reservation = await db.reservation.findUnique({
        where: { id: reservationId },
        include: {
          inquiry: true,
          listing: true,
          room: true,
        },
      });

      if (!reservation) {
        return NextResponse.json({ message: "Reservation not found" }, { status: 404 });
      }

      if (reservation.userId !== user.id) {
        return NextResponse.json({ message: "Unauthorized" }, { status: 403 });
      }

      if (
        (reservation.status as string) !== "PENDING_PAYMENT" ||
        (reservation.paymentStatus as string) === "PAID"
      ) {
        return NextResponse.json(
          { message: "Reservation is already paid or not pending payment" },
          { status: 409 }
        );
      }

      // Verify room still has enough available slots BEFORE charging the student
      const requiredSlots = reservation.isSoloBuyout
        ? reservation.room?.capacity || 1
        : reservation.occupantsCount || 1;
      if (!reservation.room || reservation.room.availableSlots < requiredSlots) {
        return NextResponse.json(
          { message: "This room is no longer available for your requested occupancy." },
          { status: 409 }
        );
      }

      let paymentMethod: string | undefined;
      try {
        const data = await request.json();
        paymentMethod = data.paymentMethod;
      } catch {
        return NextResponse.json({ message: "Invalid request body" }, { status: 400 });
      }

      const upperMethod = (paymentMethod || "STRIPE").toUpperCase();
      if (!["STRIPE", "GCASH", "MAYA"].includes(upperMethod)) {
        return NextResponse.json({ message: "Invalid payment method" }, { status: 400 });
      }

      if (!reservation.inquiryId) {
        return NextResponse.json(
          { message: "No associated inquiry found for this reservation" },
          { status: 400 }
        );
      }

      const reqIdemKey = getIdempotencyKeyFromRequest(request);
      const idempotencyKey =
        reqIdemKey || `res_pay_${reservationId}_${upperMethod}_${Math.floor(Date.now() / 60000)}`;

      if (upperMethod === "STRIPE") {
        const stripeSession = await createStripeCheckoutSession(
          reservation.inquiryId,
          reservation.totalPrice,
          { reservationId, idempotencyKey }
        );

        await db.reservation.update({
          where: { id: reservationId },
          data: {
            paymentMethod: "STRIPE" as any,
            ...(stripeSession.id ? { paymentReference: stripeSession.id } : {}),
          },
        });

        return NextResponse.json(stripeSession);
      }

      const paymongoSession = await createPayMongoCheckoutSession({
        amount: reservation.totalPrice,
        description: `Reservation for ${reservation.listing.title} - ${reservation.room.name}`,
        name: user.name || "BoardTAU User",
        email: user.email || "",
        inquiryId: reservation.inquiryId,
        reservationId,
        paymentMethod: upperMethod as "GCASH" | "MAYA",
        idempotencyKey,
      });

      await db.reservation.update({
        where: { id: reservationId },
        data: {
          paymentMethod: upperMethod as any,
          ...(paymongoSession.sessionId ? { paymentReference: paymongoSession.sessionId } : {}),
        },
      });

      return NextResponse.json(paymongoSession);
    } finally {
      await releaseSingleFlightLock(lockKey);
    }
  } catch (error: any) {
    console.error("Error processing payment:", error);
    return NextResponse.json(
      { message: error?.message || "Internal server error" },
      { status: 500 }
    );
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const resolvedParams = await params;
    const reservationId = resolvedParams.id;

    if (!reservationId) {
      return NextResponse.json({ message: "Missing reservation ID" }, { status: 400 });
    }
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const reservation = await db.reservation.findUnique({
      where: { id: reservationId },
      include: {
        listing: true,
        room: true,
      },
    });

    if (!reservation) {
      return NextResponse.json({ message: "Reservation not found" }, { status: 404 });
    }

    if (reservation.userId !== user.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 403 });
    }

    return NextResponse.json({
      reservationId: reservation.id,
      totalPrice: reservation.totalPrice,
      status: reservation.status,
      paymentStatus: reservation.paymentStatus,
      paymentMethods: [
        { id: "STRIPE", name: "Credit/Debit Card (Stripe)", enabled: true },
        { id: "GCASH", name: "GCash", enabled: true },
        { id: "MAYA", name: "Maya", enabled: true },
      ],
    });
  } catch (error) {
    console.error("Error getting payment options:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
