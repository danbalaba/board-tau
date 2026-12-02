import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/services/user";
import { hasPermission } from "@/lib/rbac";
import { sendInquirySubmissionEmail, sendInquiryReceiptEmail } from "@/services/email/notifications";
import { getPostHogClient } from "@/lib/posthog-server";
import {
  acquireSingleFlightLock,
  releaseSingleFlightLock,
  claimIdempotencyKey,
  completeIdempotencyKey,
  releaseIdempotencyKey,
  getIdempotencyKeyFromRequest,
} from "@/lib/payments/idempotency";

export async function POST(request: Request) {
  let idemStorageKey: string | null = null;
  let roomLockKey: string | null = null;

  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const canCreate = await hasPermission(user.id, "CREATE_INQUIRY");
    if (!canCreate) {
      return NextResponse.json(
        { error: "Forbidden", message: "Institutional protocols prohibit this action for your current role." },
        { status: 403 }
      );
    }

    const reqIdemKey = getIdempotencyKeyFromRequest(request);
    if (reqIdemKey) {
      const claim = await claimIdempotencyKey(`inquiry:${user.id}`, reqIdemKey);
      if (claim.status === "REPLAY") {
        return NextResponse.json(claim.body, { status: claim.httpStatus });
      }
      if (claim.status === "IN_PROGRESS") {
        return NextResponse.json(
          { error: "Conflict", message: "Your inquiry is already being submitted. Please wait." },
          { status: 409 }
        );
      }
      idemStorageKey = claim.storageKey;
    }

    const data = await request.json();

    const {
      listingId,
      roomId,
      moveInDate,
      checkOutDate,
      occupantsCount,
      role,
      message,
      profilePhotoUrl,
      idAttachmentUrl,
      paymentMethod,
      contactInfo,
      isSoloBuyout,
      tenantSignature,
    } = data;

    if (!listingId || !roomId || !moveInDate || !checkOutDate || !role) {
      const missingFields = [];
      if (!listingId) missingFields.push("listingId");
      if (!roomId) missingFields.push("roomId");
      if (!moveInDate) missingFields.push("moveInDate");
      if (!checkOutDate) missingFields.push("checkOutDate");
      if (!role) missingFields.push("role");
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Missing required fields", missingFields }, { status: 400 });
    }

    const startDate = new Date(moveInDate);
    const endDate = new Date(checkOutDate);
    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime()) || endDate <= startDate) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Invalid Dates", message: "Check-out date must be after move-in date." }, { status: 400 });
    }

    const parsedOccupants = isSoloBuyout ? 1 : Number(occupantsCount ?? 1);
    if (!Number.isInteger(parsedOccupants) || parsedOccupants < 1) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Invalid Occupants", message: "Occupants count must be a positive whole number." }, { status: 400 });
    }

    // Per-(user, room) single-flight lock prevents slow-network double clicks from inserting duplicate inquiries
    roomLockKey = `lock:inquiry:${user.id}:${roomId}`;
    const lockAcquired = await acquireSingleFlightLock(roomLockKey, 20);
    if (!lockAcquired) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json(
        { error: "Conflict", message: "Your inquiry for this room is already being processed." },
        { status: 409 }
      );
    }

    // Verify room exists and genuinely belongs to the requested active listing
    const room = await db.room.findFirst({
      where: { id: roomId, listingId, isArchived: false },
      include: { images: true },
    });

    if (!room) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Room not found for this listing" }, { status: 404 });
    }

    const listing = await db.listing.findFirst({
      where: { id: listingId, status: "ACTIVE", isArchived: false },
      select: { userId: true, title: true },
    });

    if (!listing) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Listing not found or unavailable" }, { status: 404 });
    }

    // Prevent duplicate pending inquiries from the same student for the same room
    const existingPending = await db.inquiry.findFirst({
      where: {
        userId: user.id,
        roomId,
        status: "PENDING",
        isArchived: false,
      },
      select: { id: true },
    });

    if (existingPending) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json(
        {
          error: "Duplicate Inquiry",
          message: "You already have a pending inquiry for this room. Please wait for the landlord's response.",
          existingInquiryId: existingPending.id,
        },
        { status: 409 }
      );
    }

    if (room.availableSlots <= 0) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Room is fully booked" }, { status: 400 });
    }

    const requiredSlots = isSoloBuyout ? room.capacity : parsedOccupants;
    if (requiredSlots > room.availableSlots) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json(
        {
          error: "Insufficient Slots",
          message: isSoloBuyout
            ? "Solo buyout requires all beds in this room to be currently available."
            : `This room only has ${room.availableSlots} slots available, but you requested ${parsedOccupants}.`,
        },
        { status: 400 }
      );
    }

    // Block if new move-in overlaps with active stay
    const activeStay = await db.reservation.findFirst({
      where: {
        userId: user.id,
        status: { in: ["RESERVED", "CHECKED_IN"] as any },
        isArchived: false,
      },
      orderBy: { endDate: "desc" },
      select: { endDate: true, listing: { select: { title: true } } },
    });

    if (activeStay && startDate < activeStay.endDate) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json(
        {
          error: "Active Stay Conflict",
          message: `You currently have an active stay at '${activeStay.listing.title}' until ${activeStay.endDate.toLocaleDateString()}. Your new move-in date must be after this date.`,
        },
        { status: 400 }
      );
    }

    const roleEnum = String(role).toUpperCase();
    const allowedRoles = ["STUDENT", "STAFF", "FACULTY", "OTHER"];
    const safeRole = allowedRoles.includes(roleEnum) ? roleEnum : "STUDENT";

    const inquiry = await (db.inquiry as any).create({
      data: {
        userId: user.id,
        listingId,
        roomId,
        moveInDate: startDate,
        checkOutDate: endDate,
        occupantsCount: parsedOccupants,
        role: safeRole as any,
        message: message || "",
        profilePhotoUrl: profilePhotoUrl || null,
        idAttachmentUrl: idAttachmentUrl || null,
        paymentMethod: paymentMethod || null,
        contactInfo: contactInfo || null,
        isSoloBuyout: Boolean(isSoloBuyout),
        reservationFee: ((room as any).reservationFee || 0) * requiredSlots,
        status: "PENDING",
        paymentStatus: "UNPAID",
      },
    });

    if (idemStorageKey) {
      await completeIdempotencyKey(idemStorageKey, 200, inquiry);
    }

    if (tenantSignature) {
      const leaseContract = await db.leaseContract.findFirst({
        where: { listingId },
      });

      if (leaseContract) {
        await db.contractSignature.create({
          data: {
            contractId: leaseContract.id,
            signerId: user.id,
            signerType: "TENANT",
            signatureUrl: tenantSignature,
          },
        });
      }
    }

    try {
      await (db as any).notification.create({
        data: {
          userId: listing.userId,
          type: "inquiry",
          title: "New Inquiry Received",
          description: `${user.name || "A student"} inquired about ${listing.title}`,
          link: `/landlord/inquiries`,
          isRead: false,
        },
      });

      (async () => {
        try {
          const landlord = await db.user.findUnique({
            where: { id: listing.userId },
            select: { email: true, name: true },
          });

          const emailPromises: Promise<any>[] = [];
          if (landlord?.email) {
            emailPromises.push(
              sendInquirySubmissionEmail(
                landlord,
                { name: user.name, message },
                { title: listing.title },
                room,
                inquiry
              )
            );
          }

          if (user.email) {
            emailPromises.push(sendInquiryReceiptEmail(user, listing, room, inquiry));
          }

          await Promise.allSettled(emailPromises);
        } catch (emailErr) {
          console.error("Background inquiry email sending error:", emailErr);
        }
      })().catch((err) => console.error("Unhandled error in inquiry email task:", err));
    } catch (notifError) {
      console.error("Failed to process landlord notifications:", notifError);
    }

    try {
      const posthog = getPostHogClient();
      posthog.capture({
        distinctId: user.id,
        event: "inquiry_created",
        properties: {
          listing_id: listingId,
          room_id: roomId,
          occupants_count: parsedOccupants,
          payment_method: paymentMethod,
          is_solo_buyout: Boolean(isSoloBuyout),
        },
      });
      posthog.flush().catch((phErr) => console.error("PostHog flush error:", phErr));
    } catch (phErr) {
      console.error("PostHog inquiry_created capture failed:", phErr);
    }

    return NextResponse.json(inquiry);
  } catch (error: any) {
    if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
    console.error("Error creating inquiry:", error);
    return NextResponse.json({ error: "Internal Server Error", message: error.message }, { status: 500 });
  } finally {
    if (roomLockKey) await releaseSingleFlightLock(roomLockKey);
  }
}

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const canView = await hasPermission(user.id, "VIEW_INQUIRIES");
    if (!canView) {
      return NextResponse.json({ error: "Forbidden", message: "Missing permission VIEW_INQUIRIES" }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const status = searchParams.get("status");

    const where: any = {
      userId: user.id,
    };

    if (status && status !== "all") {
      where.status = status.toUpperCase();
    }

    const inquiries = await db.inquiry.findMany({
      where,
      include: {
        listing: {
          select: {
            id: true,
            title: true,
            imageSrc: true,
            location: true,
          },
        },
        room: {
          select: {
            id: true,
            name: true,
            price: true,
            roomTypeDefinition: {
              select: {
                id: true,
                name: true,
              },
            },
            images: true,
            reservationFee: true,
          },
        },
        reservations: {
          select: {
            id: true,
            status: true,
            paymentStatus: true,
          },
          orderBy: {
            createdAt: "desc",
          },
          take: 1,
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    const transformed = inquiries.map((inq: any) => ({
      ...inq,
      room: inq.room
        ? {
            ...inq.room,
            roomType: inq.room.roomTypeDefinition?.name || "Standard Room",
          }
        : null,
    }));

    return NextResponse.json(transformed);
  } catch (error: any) {
    console.error("Error getting inquiries:", error);
    return NextResponse.json({ error: "Internal Server Error", message: error.message }, { status: 500 });
  }
}
