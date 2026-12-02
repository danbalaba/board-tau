import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/services/user";
import { createNotification, broadcastStatusChange } from "@/services/notification";
import { encryptEntityId } from "@/lib/encryption";
import { hasPermission } from "@/lib/rbac";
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

    const permitted = await hasPermission(user.id, "CREATE_INQUIRY");
    if (!permitted) {
      return NextResponse.json({ error: "Forbidden: Missing permission CREATE_INQUIRY" }, { status: 403 });
    }

    const reqIdemKey = getIdempotencyKeyFromRequest(request);
    if (reqIdemKey) {
      const claim = await claimIdempotencyKey(`res_req:${user.id}`, reqIdemKey);
      if (claim.status === "REPLAY") {
        return NextResponse.json(claim.body, { status: claim.httpStatus });
      }
      if (claim.status === "IN_PROGRESS") {
        return NextResponse.json(
          { error: "Your reservation request is already being processed." },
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
      stayDuration,
      occupantsCount,
      role,
      contactMethod,
      message,
    } = data;

    if (!listingId || !roomId || !moveInDate || !stayDuration || !role || !contactMethod) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }

    const duration = Number(stayDuration);
    const parsedOccupants = Number(occupantsCount ?? 1);
    const startDate = new Date(moveInDate);
    if (
      !Number.isInteger(duration) ||
      duration < 1 ||
      duration > 24 ||
      !Number.isInteger(parsedOccupants) ||
      parsedOccupants < 1 ||
      isNaN(startDate.getTime())
    ) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Invalid stay duration, move-in date, or occupants count" }, { status: 400 });
    }

    roomLockKey = `lock:inquiry:${user.id}:${roomId}`;
    const lockAcquired = await acquireSingleFlightLock(roomLockKey, 20);
    if (!lockAcquired) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "A request for this room is already in progress." }, { status: 409 });
    }

    // Verify room belongs to active listing & has enough slots
    const room = await db.room.findFirst({
      where: {
        id: roomId,
        listingId,
        isArchived: false,
        listing: { status: "ACTIVE", isArchived: false },
      },
      select: { id: true, availableSlots: true, reservationFee: true },
    });

    if (!room) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Room not found in this active listing" }, { status: 404 });
    }

    if (room.availableSlots < parsedOccupants) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Not enough available slots in this room" }, { status: 400 });
    }

    const existingPending = await db.inquiry.findFirst({
      where: { userId: user.id, roomId, status: "PENDING", isArchived: false },
      select: { id: true },
    });
    if (existingPending) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json(
        { error: "You already have a pending reservation request for this room." },
        { status: 409 }
      );
    }

    const endDate = new Date(startDate);
    endDate.setMonth(endDate.getMonth() + duration);

    const roleUpper = String(role).toUpperCase();
    const safeRole = ["STUDENT", "STAFF", "FACULTY", "OTHER"].includes(roleUpper) ? roleUpper : "STUDENT";

    const reservationRequest = (await db.inquiry.create({
      data: {
        listingId,
        roomId,
        userId: user.id,
        moveInDate: startDate,
        checkOutDate: endDate,
        stayDuration: duration,
        occupantsCount: parsedOccupants,
        reservationFee: (room.reservationFee || 0) * parsedOccupants,
        role: safeRole as any,
        message,
        status: "PENDING" as any,
        paymentStatus: "UNPAID" as any,
      },
      include: {
        listing: {
          select: {
            id: true,
            userId: true,
            title: true,
            imageSrc: true,
            images: { select: { url: true } },
          },
        },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
          },
        },
        room: {
          select: {
            id: true,
            name: true,
            price: true,
            reservationFee: true,
            images: { select: { url: true } },
          },
        },
      },
    })) as any;

    if (idemStorageKey) {
      await completeIdempotencyKey(idemStorageKey, 200, reservationRequest);
    }

    await createNotification({
      userId: reservationRequest.listing.userId,
      type: "inquiry",
      title: "New Inquiry Received",
      description: `${user.name || "A student"} sent a new inquiry for ${reservationRequest.listing.title}.`,
      link: `/landlord/inquiries?id=${encryptEntityId(reservationRequest.id)}`,
    });

    await broadcastStatusChange({
      tenantId: user.id,
      landlordId: reservationRequest.listing.userId,
      entityType: "inquiry",
      entityId: reservationRequest.id,
      status: "PENDING",
      payload: reservationRequest,
    });

    return NextResponse.json(reservationRequest);
  } catch (error) {
    if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
    console.error("Error creating reservation request:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  } finally {
    if (roomLockKey) await releaseSingleFlightLock(roomLockKey);
  }
}

export async function PUT(request: Request) {
  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const permitted = await hasPermission(user.id, "MANAGE_RESERVATIONS");
    if (!permitted) {
      return NextResponse.json({ error: "Forbidden: Missing permission MANAGE_RESERVATIONS" }, { status: 403 });
    }

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    if (!id) {
      return NextResponse.json({ error: "Reservation request ID is required" }, { status: 400 });
    }

    const { status } = await request.json();

    if (!status || !["PENDING", "APPROVED", "REJECTED"].includes(status)) {
      return NextResponse.json({ error: "Valid status (pending/approved/rejected) is required" }, { status: 400 });
    }

    const reservationRequest = await db.inquiry.findUnique({
      where: { id },
      include: { listing: true },
    });

    if (!reservationRequest) {
      return NextResponse.json({ error: "Reservation request not found" }, { status: 404 });
    }

    if (reservationRequest.listing.userId !== user.id) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // Atomic guard to prevent duplicate notifications on double-click
    const claimed = await db.inquiry.updateMany({
      where: { id, status: { not: status } },
      data: { status },
    });

    if (claimed.count === 0) {
      return NextResponse.json({ error: `Inquiry is already ${status.toLowerCase()}` }, { status: 409 });
    }

    const updatedReservationRequest = (await db.inquiry.findUnique({
      where: { id },
      include: {
        listing: { select: { title: true } },
      },
    })) as any;

    await createNotification({
      userId: updatedReservationRequest.userId,
      type: "inquiry",
      title: status === "APPROVED" ? "Inquiry Approved!" : "Inquiry Update",
      description:
        status === "APPROVED"
          ? `Your inquiry for ${updatedReservationRequest.listing.title} has been approved! You can now proceed to payment.`
          : `Your inquiry for ${updatedReservationRequest.listing.title} has been ${status.toLowerCase()}.`,
      link: `/inquiries`,
    });

    return NextResponse.json(updatedReservationRequest);
  } catch (error) {
    console.error("Error updating reservation request status:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser();

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const permitted = await hasPermission(user.id, "MANAGE_RESERVATIONS");
    if (!permitted) {
      return NextResponse.json({ error: "Forbidden: Missing permission MANAGE_RESERVATIONS" }, { status: 403 });
    }

    const reservationRequests = await db.inquiry.findMany({
      where: {
        listing: { userId: user.id },
      },
      take: 100,
      include: {
        listing: {
          select: {
            id: true,
            title: true,
            imageSrc: true,
          },
        },
        room: {
          select: {
            id: true,
            name: true,
            price: true,
          },
        },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    return NextResponse.json(reservationRequests);
  } catch (error) {
    console.error("Error getting reservation requests:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
