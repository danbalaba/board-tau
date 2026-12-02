"use server";

import { revalidatePath } from "next/cache";
import { Listing, Reservation } from "@prisma/client";
import { db } from "@/lib/db";
import { LISTINGS_BATCH } from "@/utils/constants";
import { getCurrentUser } from "../user";

export const getReservations = async (args: Record<string, string>) => {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser) {
      return { listings: [], nextCursor: null };
    }

    const { listingId, userId, authorId, cursor } = args;
    const isAdmin = currentUser.role === "ADMIN" || currentUser.role === "SUPER_ADMIN";

    const where: any = {};

    // Strictly scope queries to the authenticated caller unless admin
    if (isAdmin) {
      if (userId) where.userId = userId;
      if (listingId) where.listingId = listingId;
      if (authorId) where.listing = { userId: authorId };
    } else if (authorId) {
      where.listing = { userId: currentUser.id };
      if (listingId) where.listingId = listingId;
    } else {
      where.userId = currentUser.id;
      if (listingId) where.listingId = listingId;
    }

    const filterQuery: any = {
      where,
      take: LISTINGS_BATCH,
      include: {
        listing: {
          include: {
            images: true,
            propertyType: true,
          },
        },
        room: {
          include: {
            images: true,
            roomTypeDefinition: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    };

    if (cursor) {
      filterQuery.cursor = { id: cursor };
      filterQuery.skip = 1;
    }

    const reservations = (await db.reservation.findMany({
      ...filterQuery,
    })) as (Reservation & { listing: Listing })[];

    const nextCursor =
      reservations.length === LISTINGS_BATCH
        ? reservations[LISTINGS_BATCH - 1].id
        : null;

    const listings = reservations.map((reservation) => {
      const { id, startDate, endDate, totalPrice, listing } = reservation;
      return {
        ...listing,
        businessInfo: undefined,
        reservation: { id, startDate, endDate, totalPrice },
      };
    });

    return {
      listings,
      nextCursor,
    };
  } catch (error: any) {
    console.log(error?.message);
    return {
      listings: [],
      nextCursor: null,
    };
  }
};

export const deleteReservation = async (reservationId: string) => {
  try {
    const currentUser = await getCurrentUser();

    if (!currentUser) {
      throw new Error("Unauthorized");
    }

    if (!reservationId || typeof reservationId !== "string") {
      throw new Error("Invalid ID");
    }

    const reservation = await db.reservation.findUnique({
      where: { id: reservationId },
      include: {
        listing: { select: { userId: true } },
        room: { select: { id: true, capacity: true, availableSlots: true } },
      },
    });

    if (!reservation) {
      throw new Error("Reservation not found!");
    }

    const isOwner = reservation.userId === currentUser.id;
    const isLandlord = reservation.listing?.userId === currentUser.id;
    const isAdmin = currentUser.role === "ADMIN" || currentUser.role === "SUPER_ADMIN";
    if (!isOwner && !isLandlord && !isAdmin) {
      throw new Error("Forbidden: You are not authorized to delete this reservation.");
    }

    // Prevent strike-bypass and booking history tampering: non-admins cannot hard-delete
    // active, paid, or completed stays; cancellations must flow through PUT /api/reservations/[id]/cancel.
    if (!isAdmin && ["RESERVED", "CHECKED_IN", "COMPLETED"].includes(reservation.status)) {
      throw new Error(
        "Active or completed reservations cannot be deleted directly. Please use the cancellation workflow."
      );
    }

    // Atomically delete first so concurrent double-clicks cannot restore slots twice
    const deleted = await db.reservation.deleteMany({
      where: {
        id: reservationId,
        ...(isAdmin
          ? {}
          : {
              status: { notIn: ["RESERVED", "CHECKED_IN", "COMPLETED"] },
              OR: [
                { userId: currentUser.id },
                { listing: { userId: currentUser.id } },
              ],
            }),
      },
    });

    if (deleted.count === 0) {
      throw new Error("Reservation could not be deleted or was already removed.");
    }

    // Only admins can delete active stays; restore slots safely capped at capacity
    if (
      isAdmin &&
      (reservation.status === "RESERVED" || reservation.status === "CHECKED_IN") &&
      reservation.room
    ) {
      const slotsToRestore = reservation.isSoloBuyout
        ? reservation.room.capacity
        : reservation.occupantsCount || 1;
      const newSlots = Math.min(
        reservation.room.capacity,
        (reservation.room.availableSlots || 0) + slotsToRestore
      );
      await db.room.update({
        where: { id: reservation.roomId },
        data: {
          availableSlots: newSlots,
          status: "AVAILABLE",
        },
      });
    }

    revalidatePath("/reservations");
    revalidatePath(`/listings/${reservation.listingId}`);
    revalidatePath("/trips");

    return reservation;
  } catch (error: any) {
    throw new Error(error.message);
  }
};

/**
 * Fetches the currently authenticated user's most recent active or future confirmed stay.
 */
export const getActiveStay = async (_userId?: string) => {
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser) return null;

    const activeStay = await db.reservation.findFirst({
      where: {
        userId: currentUser.id,
        status: { in: ["RESERVED", "CHECKED_IN"] },
        isArchived: false,
      },
      orderBy: {
        endDate: "desc",
      },
      select: {
        endDate: true,
        status: true,
        listing: {
          select: { title: true },
        },
      },
    });

    return activeStay;
  } catch (error) {
    console.error("Error fetching active stay:", error);
    return null;
  }
};
