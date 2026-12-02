import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/services/user";
import { sendInquiryStatusEmail } from "@/services/email/notifications";
import { createNotification, broadcastStatusChange } from "@/services/notification";
import { getPostHogClient } from "@/lib/posthog-server";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: inquiryId } = await params;
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json(
        { message: "Unauthorized" },
        { status: 401 }
      );
    }

    // Find the inquiry
    const inquiry = await db.inquiry.findUnique({
      where: { id: inquiryId },
      include: {
        listing: true,
        room: true,
        user: true,
      },
    });

    if (!inquiry) {
      return NextResponse.json(
        { message: "Inquiry not found" },
        { status: 404 }
      );
    }

    // Check if the current user is the landlord
    if (inquiry.listing.userId !== user.id) {
      return NextResponse.json(
        { message: "Only the landlord can approve inquiries" },
        { status: 403 }
      );
    }

    // Check if the inquiry is in PENDING status
    if (inquiry.status !== "PENDING") {
      return NextResponse.json(
        { message: "Only pending inquiries can be approved" },
        { status: 409 }
      );
    }

    // Verify room still has available slots
    const requiredSlots = inquiry.isSoloBuyout
      ? inquiry.room?.capacity || 1
      : inquiry.occupantsCount || 1;
    if (!inquiry.room || inquiry.room.availableSlots < requiredSlots) {
      return NextResponse.json(
        { message: "Room no longer has enough available slots for this inquiry" },
        { status: 409 }
      );
    }

    // Atomic state claim: only ONE concurrent approve click can flip PENDING -> APPROVED and spawn a reservation
    const claimed = await db.inquiry.updateMany({
      where: { id: inquiryId, status: "PENDING" },
      data: {
        status: "APPROVED" as any,
        isApproved: true,
        approvedBy: user.id,
        approvedAt: new Date(),
      },
    });

    if (claimed.count === 0) {
      return NextResponse.json(
        { message: "This inquiry has already been processed." },
        { status: 409 }
      );
    }

    const updatedInquiry = await db.inquiry.findUnique({ where: { id: inquiryId } });

    // Calculate total price based on reservation fee
    const totalPrice = (inquiry as any).reservationFee || 0;

    // Calculate start and end dates and duration
    const startDate = new Date(inquiry.moveInDate);
    const endDate = new Date(inquiry.checkOutDate);
    const durationDays = Math.max(
      1,
      Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24))
    );

    // Create reservation with PENDING_PAYMENT status (copying isSoloBuyout!)
    const reservation = await db.reservation.create({
      data: {
        userId: inquiry.userId,
        listingId: inquiry.listingId,
        roomId: inquiry.roomId,
        inquiryId: inquiry.id,
        startDate,
        endDate,
        durationInDays: durationDays,
        totalPrice,
        status: "PENDING_PAYMENT" as any,
        paymentStatus: "PENDING" as any,
        occupantsCount: inquiry.occupantsCount || 1,
        isSoloBuyout: Boolean(inquiry.isSoloBuyout),
      },
    });

    // 3. Send Notifications
    try {
      // Create Persistent Notification
      await createNotification({
        userId: inquiry.userId,
        type: "inquiry",
        title: "Inquiry Approved",
        description: `Your inquiry for ${inquiry.listing.title} has been approved. You can now proceed to pay.`,
        link: `/inquiries?id=${inquiry.id}`,
      });

      // Broadcast Real-time Status Updates to Pusher
      await broadcastStatusChange({
        tenantId: inquiry.userId,
        landlordId: user.id,
        entityType: "inquiry",
        entityId: inquiry.id,
        status: "APPROVED",
        payload: updatedInquiry,
      });

      await broadcastStatusChange({
        tenantId: inquiry.userId,
        landlordId: user.id,
        entityType: "reservation",
        entityId: reservation.id,
        status: "PENDING_PAYMENT",
        payload: reservation,
      });

      // Send Email Notification
      if (inquiry.user && inquiry.user.email) {
        await sendInquiryStatusEmail(
          inquiry.user,
          inquiry.listing,
          "APPROVED"
        );
      }
    } catch (notifError) {
      console.error("Failed to process approval notifications:", notifError);
    }

    // Track inquiry approval for tenant and landlord
    try {
      const posthog = getPostHogClient();
      posthog.capture({
        distinctId: inquiry.userId,
        event: "inquiry_approved",
        properties: {
          inquiry_id: inquiryId,
          listing_id: inquiry.listingId,
          listing_title: inquiry.listing.title,
          reservation_id: reservation.id,
          total_price: totalPrice,
        },
      });
      await posthog.flush();
    } catch (phErr) {
      console.error("PostHog inquiry_approved capture failed:", phErr);
    }

    return NextResponse.json({
      inquiry: updatedInquiry,
      reservation,
    });
  } catch (error) {
    console.error("Error approving inquiry:", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}
