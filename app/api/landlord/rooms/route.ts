import { NextResponse } from "next/server";
import { getLandlordRooms, createLandlordRoom } from "@/services/landlord/rooms";
import { db } from "@/lib/db";
import { invalidateListingCaches } from "@/lib/redis";
import { hasPermission } from "@/lib/rbac";
import { getCurrentUser } from "@/services/user";
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  releaseIdempotencyKey,
  getIdempotencyKeyFromRequest,
  acquireSingleFlightLock,
  releaseSingleFlightLock,
} from "@/lib/payments/idempotency";

export async function GET(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return new NextResponse("Unauthorized", { status: 401 });
    const permitted = await hasPermission(user.id, "VIEW_ROOMS");
    if (!permitted) return new NextResponse("Forbidden: Missing VIEW_ROOMS", { status: 403 });

    const { searchParams } = new URL(request.url);
    const cursor = searchParams.get("cursor") || undefined;
    const listingId = searchParams.get("listingId") || undefined;
    const roomType = searchParams.get("roomType") || undefined;
    const capacity = searchParams.get("capacity") ? Number(searchParams.get("capacity")) : undefined;
    const status = searchParams.get("status") || undefined;
    const isArchived =
      searchParams.get("isArchived") === "true"
        ? true
        : searchParams.get("isArchived") === "false"
        ? false
        : undefined;
    const sortBy = searchParams.get("sortBy") || undefined;
    const search = searchParams.get("search") || undefined;

    const result = await getLandlordRooms({
      cursor,
      listingId,
      roomType,
      capacity,
      status,
      isArchived,
      sortBy,
      search,
    });

    return NextResponse.json(result);
  } catch (error) {
    console.error("[ROOMS_GET]", error);
    return new NextResponse("Internal Error", { status: 500 });
  }
}

export async function POST(request: Request) {
  let idemStorageKey: string | null = null;
  let roomLockKey: string | null = null;

  try {
    const user = await getCurrentUser();
    if (!user) return new NextResponse("Unauthorized", { status: 401 });
    const permitted = await hasPermission(user.id, "CREATE_ROOM");
    if (!permitted) return new NextResponse("Forbidden: Missing CREATE_ROOM", { status: 403 });

    const reqIdemKey = getIdempotencyKeyFromRequest(request);
    if (reqIdemKey) {
      const claim = await claimIdempotencyKey(`room:create:${user.id}`, reqIdemKey);
      if (claim.status === "REPLAY") {
        return NextResponse.json(claim.body, { status: claim.httpStatus });
      }
      if (claim.status === "IN_PROGRESS") {
        return NextResponse.json(
          { success: false, message: "Room creation is already in progress." },
          { status: 409 }
        );
      }
      idemStorageKey = claim.storageKey;
    }

    const body = await request.json();
    const safeName = String(body?.name || "").trim().toLowerCase();
    roomLockKey = `lock:room:create:${body?.listingId || user.id}:${safeName}`;
    const lockAcquired = await acquireSingleFlightLock(roomLockKey, 20);
    if (!lockAcquired) {
      if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
      return NextResponse.json(
        { success: false, message: "This room is already being created. Please wait." },
        { status: 409 }
      );
    }

    const room = await createLandlordRoom(body);

    if (room.listingId) {
      await db.listing
        .update({
          where: { id: room.listingId },
          data: { roomCount: { increment: 1 } },
        })
        .catch((err) => console.error("[ROOMS_POST] Failed to increment roomCount:", err));

      await invalidateListingCaches({
        listingId: room.listingId,
        landlordId: user.id,
      });
    }

    const responseBody = { success: true, room };
    if (idemStorageKey) {
      await completeIdempotencyKey(idemStorageKey, 200, responseBody);
    }

    return NextResponse.json(responseBody);
  } catch (error: any) {
    if (idemStorageKey) await releaseIdempotencyKey(idemStorageKey);
    console.error("[ROOMS_POST]", error);
    const status = error?.message?.includes("already exists") ? 409 : 500;
    return NextResponse.json({ success: false, message: error.message }, { status });
  } finally {
    if (roomLockKey) await releaseSingleFlightLock(roomLockKey);
  }
}
