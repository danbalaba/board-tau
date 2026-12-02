import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/services/user";
import { sendReservationNotificationEmail } from "@/services/email/notifications";
import { recordCancellationStrike } from "@/lib/strikes";
import { getPostHogClient } from "@/lib/posthog-server";

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: reservationId } = await params;
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const reservation = await db.reservation.findUnique({
      where: { id: reservationId },
      include: {
        room: { select: { id: true, capacity: true, availableSlots: true } },
      },
    });

    if (!reservation) {
      return NextResponse.json({ message: "Reservation not found" }, { status: 404 });
    }

    if (reservation.userId !== user.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 403 });
    }

    const currentStatus = reservation.status as string;
    if (currentStatus !== "PENDING_PAYMENT" && currentStatus !== "RESERVED") {
      return NextResponse.json(
        { message: "Only pending payment or reserved reservations can be cancelled" },
        { status: 409 }
      );
    }

    const body = await request.json();
    const { reason } = body;

    // Atomic state claim: guarantees double-clicking Cancel cannot double-strike or double-restore room slots!
    const claimed = await db.reservation.updateMany({
      where: {
        id: reservationId,
        userId: user.id,
        status: currentStatus as any,
      },
      data: {
        status: "CANCELLED",
        cancellationReason: reason || "No reason specified",
      },
    });

    if (claimed.count === 0) {
      return NextResponse.json(
        { message: "This reservation has already been cancelled or updated." },
        { status: 409 }
      );
    }

    const updatedReservation = await db.reservation.findUnique({
      where: { id: reservationId },
      include: {
        listing: true,
        user: true,
      },
    });

    if (!updatedReservation) {
      return NextResponse.json({ message: "Reservation not found" }, { status: 404 });
    }

    // Record exactly ONE strike for the user
    await recordCancellationStrike(
      user.id,
      reservationId,
      `Cancelled reservation for ${updatedReservation.listing.title}: ${reason || "No reason specified"}`
    );

    // Restore room slots ONLY if the prior status was RESERVED, capped strictly at room.capacity
    if (currentStatus === "RESERVED" && reservation.room) {
      const slotsToRestore = reservation.isSoloBuyout
        ? reservation.room.capacity
        : reservation.occupantsCount || 1;
      const freshRoom = await db.room.findUnique({
        where: { id: reservation.roomId },
        select: { availableSlots: true, capacity: true },
      });
      if (freshRoom) {
        const cappedSlots = Math.min(freshRoom.capacity, freshRoom.availableSlots + slotsToRestore);
        await db.room.update({
          where: { id: reservation.roomId },
          data: {
            availableSlots: cappedSlots,
            status: cappedSlots > 0 ? "AVAILABLE" : "FULL",
          },
        });
      }

      try {
        const { revalidatePath } = await import("next/cache");
        const { invalidateListingCaches } = await import("@/lib/redis");
        revalidatePath(`/listings/${reservation.listingId}`);
        await invalidateListingCaches({
          listingId: reservation.listingId,
          landlordId: updatedReservation.listing.userId,
        });
      } catch (e) {
        console.error("Cache clear error in cancel reservation:", e);
      }
    }

    try {
      const landlord = await db.user.findUnique({
        where: { id: updatedReservation.listing.userId },
        select: { email: true, name: true },
      });

      if (landlord?.email) {
        await sendReservationNotificationEmail(
          landlord,
          updatedReservation.listing,
          "CANCELLED",
          "Booking Withdrawn",
          `${updatedReservation.user?.name} has cancelled their reservation for ${updatedReservation.listing.title}. Reason: ${reason || "No reason specified"}. The room is now available for others.`,
          true
        );
      }

      if (updatedReservation.user?.email) {
        await sendReservationNotificationEmail(
          updatedReservation.user,
          updatedReservation.listing,
          "CANCELLED",
          "Reservation Cancellation Receipt",
          `This email confirms that your reservation for ${updatedReservation.listing.title} has been cancelled. If you have already paid a reservation fee, please contact the landlord for refund inquiries as per the policy.`,
          false
        );
      }
    } catch (e) {
      console.error("Cancel notify error:", e);
    }

    try {
      const posthog = getPostHogClient();
      posthog.capture({
        distinctId: user.id,
        event: "reservation_cancelled",
        properties: {
          reservation_id: reservationId,
          listing_id: updatedReservation.listingId,
          listing_title: (updatedReservation as any).listing?.title,
          previous_status: currentStatus,
          reason: reason || "No reason specified",
        },
      });
      await posthog.flush();
    } catch (phErr) {
      console.error("PostHog reservation_cancelled capture failed:", phErr);
    }

    return NextResponse.json(updatedReservation);
  } catch (error) {
    console.error("Error cancelling reservation:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
