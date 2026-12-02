import { NextResponse } from "next/server";
import { requireLandlord } from "@/lib/landlord";
import { db } from "@/lib/db";
import { z } from "zod";
import {
  acquireSingleFlightLock,
  releaseSingleFlightLock,
  claimIdempotencyKey,
  completeIdempotencyKey,
  releaseIdempotencyKey,
  getIdempotencyKeyFromRequest,
} from "@/lib/payments/idempotency";

const WalkInSchema = z.object({
  listingId: z.string().min(1, "Listing ID is required"),
  roomId: z.string().min(1, "Room ID is required"),
  guestName: z.string().min(1, "Guest name is required"),
  guestContact: z.string().optional().nullable(),
  guestEmail: z.string().optional().nullable(),
  startDate: z.string().min(1, "Check-in date is required"),
  endDate: z.string().min(1, "Check-out date is required"),
  occupantsCount: z.number().int().min(1, "At least 1 occupant is required"),
  paymentType: z.enum(["DIRECT_RENT", "RESERVATION_FEE"]).optional().default("DIRECT_RENT"),
  securityDeposit: z.number().min(0).optional().default(0),
  totalPrice: z.number().min(0, "Total price must be valid"),
  isSoloBuyout: z.boolean().optional().default(false),
  notes: z.string().optional().nullable(),
});

export async function POST(request: Request) {
  let idemStorageKey: string | null = null;
  let roomLockKey: string | null = null;

  try {
    const landlord = await requireLandlord();

    const reqIdemKey = getIdempotencyKeyFromRequest(request);
    if (reqIdemKey) {
      const claim = await claimIdempotencyKey(`walkin:${landlord.id}`, reqIdemKey);
      if (claim.status === "REPLAY") {
        return NextResponse.json(claim.body, { status: claim.httpStatus });
      }
      if (claim.status === "IN_PROGRESS") {
        return NextResponse.json(
          { error: "Walk-in booking submission is already in progress." },
          { status: 409 }
        );
      }
      idemStorageKey = claim.storageKey;
    }

    const body = await request.json();
    const validatedData = WalkInSchema.parse(body);

    const moveIn = new Date(validatedData.startDate);
    const checkOut = new Date(validatedData.endDate);
    if (isNaN(moveIn.getTime()) || isNaN(checkOut.getTime()) || checkOut <= moveIn) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json({ error: "Check-out date must be after check-in date" }, { status: 400 });
    }

    // Serialize walk-in bookings per room to prevent concurrent double-booking over capacity
    roomLockKey = `lock:walkin:room:${validatedData.roomId}`;
    const lockAcquired = await acquireSingleFlightLock(roomLockKey, 20);
    if (!lockAcquired) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json(
        { error: "Another booking for this room is currently being processed. Please retry." },
        { status: 409 }
      );
    }

    const listing = await db.listing.findFirst({
      where: {
        id: validatedData.listingId,
        userId: landlord.id,
      },
      include: {
        rooms: {
          where: { id: validatedData.roomId },
          include: {
            roomTypeDefinition: true,
          },
        },
      },
    });

    if (!listing) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return new NextResponse("Unauthorized or Listing Not Found", { status: 403 });
    }

    if (listing.rooms.length === 0) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return new NextResponse("Room Not Found in Listing", { status: 404 });
    }

    const room = listing.rooms[0];
    const isFlatRate = Boolean(room.roomTypeDefinition?.isFlatRate);
    const slotsToDeduct =
      validatedData.isSoloBuyout || isFlatRate ? room.capacity : validatedData.occupantsCount;

    if (validatedData.isSoloBuyout && !isFlatRate && room.availableSlots < room.capacity) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return new NextResponse("Solo buyout requires all room beds to be currently available", { status: 409 });
    } else if (room.availableSlots < slotsToDeduct) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return new NextResponse("Not enough available slots in this room", { status: 409 });
    }

    const durationInDays = Math.max(
      1,
      Math.ceil((checkOut.getTime() - moveIn.getTime()) / (1000 * 60 * 60 * 24))
    );

    let fullContact = validatedData.guestContact || "";
    if (validatedData.guestEmail) {
      fullContact = fullContact ? `${fullContact} | ${validatedData.guestEmail}` : validatedData.guestEmail;
    }
    if (validatedData.notes) {
      fullContact = fullContact ? `${fullContact} (Notes: ${validatedData.notes})` : `Notes: ${validatedData.notes}`;
    }

    // Atomic slot reservation + booking creation inside transaction
    const reservation = await db.$transaction(async (tx) => {
      // Guarded atomic decrement ensures availableSlots can NEVER go below 0
      const decResult = await tx.room.updateMany({
        where: {
          id: room.id,
          availableSlots: { gte: slotsToDeduct },
        },
        data: {
          availableSlots: { decrement: slotsToDeduct },
        },
      });

      if (decResult.count === 0) {
        throw new Error("INSUFFICIENT_SLOTS");
      }

      const refreshedRoom = await tx.room.findUnique({
        where: { id: room.id },
        select: { availableSlots: true },
      });

      if (refreshedRoom && refreshedRoom.availableSlots <= 0) {
        await tx.room.update({
          where: { id: room.id },
          data: { status: "FULL" },
        });
      }

      return tx.reservation.create({
        data: {
          isWalkIn: true,
          guestName: validatedData.guestName,
          guestContact: fullContact || null,
          listingId: validatedData.listingId,
          roomId: validatedData.roomId,
          startDate: moveIn,
          endDate: checkOut,
          durationInDays,
          totalPrice: validatedData.totalPrice,
          occupantsCount: validatedData.occupantsCount,
          isSoloBuyout: validatedData.isSoloBuyout,
          status: "RESERVED",
          paymentStatus: "PAID",
          paymentMethod: "CASH",
        },
      });
    });

    if (idemStorageKey) {
      await completeIdempotencyKey(idemStorageKey, 200, reservation);
    }

    try {
      const { revalidatePath } = await import("next/cache");
      const { invalidateListingCaches } = await import("@/lib/redis");
      revalidatePath(`/listings/${validatedData.listingId}`);
      await invalidateListingCaches({
        listingId: validatedData.listingId,
        landlordId: landlord.id,
      });
    } catch (e) {
      console.error("Walk-in cache invalidation warning:", e);
    }

    return NextResponse.json(reservation);
  } catch (error: any) {
    if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
    if (error?.message === "INSUFFICIENT_SLOTS") {
      return new NextResponse("Room no longer has enough available slots", { status: 409 });
    }
    console.error("WALK_IN_CREATE_ERROR", error);
    if (error instanceof z.ZodError) {
      return new NextResponse("Invalid request data", { status: 400 });
    }
    return new NextResponse("Internal Server Error", { status: 500 });
  } finally {
    if (roomLockKey) await releaseSingleFlightLock(roomLockKey);
  }
}
