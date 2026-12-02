"use server";

import { db } from "@/lib/db";
import { requireLandlord } from "@/lib/landlord";
import { createNotification, broadcastStatusChange } from "@/services/notification";
import { sendReservationNotificationEmail } from "@/services/email/notifications";
import { encryptEntityId } from "@/lib/encryption";
import { baseUrl } from "@/services/email/constants";
import { revalidatePath } from "next/cache";
import { cache, invalidateListingCaches } from "@/lib/redis";

export const getLandlordBookings = async (args?: {
  cursor?: string;
  status?: string;
  paymentStatus?: string;
  isArchived?: string;
}) => {
  const landlord = await requireLandlord();

  const { cursor, status, paymentStatus, isArchived } = args || {};

  const where: any = {
    listing: {
      userId: landlord.id,
    },
  };

  if (status) {
    where.status = status;
  }

  if (paymentStatus) {
    where.paymentStatus = paymentStatus;
  }

  if (isArchived !== undefined) {
    where.isArchived = isArchived === 'true';
  } else {
    where.isArchived = false;
  }

  const reservations = await db.reservation.findMany({
    where,
    take: 20 + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: { createdAt: "desc" },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          image: true,
        },
      },
      listing: {
        select: {
          id: true,
          title: true,
          imageSrc: true,
          images: true,
          propertyType: {
            select: {
              name: true,
            },
          },
        },
      },
      room: {
        select: {
          id: true,
          name: true,
          price: true,
          reservationFee: true,
          images: true,
          roomTypeDefinition: {
            select: {
              name: true,
            },
          },
        },
      },
    },
  });

  const nextCursor = reservations.length > 20 ? reservations[20 - 1].id : null;
  const list = reservations.slice(0, 20).map((reservation: any) => ({
    ...reservation,
    moveInDate: reservation.startDate,
    stayDuration: (reservation as any).durationInDays || 0,
  }));

  return { bookings: list, nextCursor };
};

export const getBookingDetails = async (bookingId: string) => {
  const landlord = await requireLandlord();

  const booking = await db.reservation.findFirst({
    where: {
      id: bookingId,
      listing: {
        userId: landlord.id,
      },
    },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          image: true,
        },
      },
      listing: {
        select: {
          id: true,
          title: true,
          imageSrc: true,
          description: true,
          amenities_list: true,
          images: true,
          propertyType: {
            select: {
              name: true,
            },
          },
        },
      },
      room: {
        select: {
          id: true,
          name: true,
          price: true,
          reservationFee: true,
          images: true,
          roomTypeDefinition: {
            select: {
              name: true,
            },
          },
        },
      },
    },
  });

  if (!booking) {
    throw new Error("Booking not found");
  }

  return {
    ...booking,
    moveInDate: booking.startDate,
    stayDuration: (booking as any).durationInDays || 0,
  };
};

export const updateBookingStatus = async (
  bookingId: string,
  status: "PENDING_PAYMENT" | "RESERVED" | "CHECKED_IN" | "COMPLETED" | "CANCELLED",
  reason?: string
) => {
  const landlord = await requireLandlord();

  const booking = await db.reservation.findFirst({
    where: {
      id: bookingId,
      listing: {
        userId: landlord.id,
      },
    },
  });

  if (!booking) {
    throw new Error("Booking not found");
  }

  const previousStatus = booking.status;

  // Enforce explicit valid state transitions (prevents replaying terminal states or double-toggling slots)
  const ALLOWED_TRANSITIONS: Record<string, string[]> = {
    PENDING_PAYMENT: ["RESERVED", "CANCELLED"],
    RESERVED: ["CHECKED_IN", "CANCELLED"],
    CHECKED_IN: ["COMPLETED", "CANCELLED"],
    COMPLETED: [],
    CANCELLED: [],
    EXPIRED: [],
  };

  if (previousStatus === status) {
    throw new Error(`Booking is already ${status.replace("_", " ").toLowerCase()}`);
  }
  if (!ALLOWED_TRANSITIONS[previousStatus]?.includes(status)) {
    throw new Error(`Invalid status transition from ${previousStatus} to ${status}`);
  }

  // ATOMIC CLAIM FIRST: only ONE concurrent status update can win the transition from previousStatus -> status
  const claimed = await db.reservation.updateMany({
    where: {
      id: bookingId,
      status: previousStatus,
    },
    data: {
      status,
      ...(status === "CANCELLED" && reason ? { cancellationReason: reason } : {}),
    },
  });

  if (claimed.count === 0) {
    throw new Error("Booking status was already updated by another request");
  }

  // Now safely update room slots exactly once for the winning transition
  const currentRoom = await db.room.findUnique({
    where: { id: booking.roomId },
    select: { availableSlots: true, capacity: true },
  });

  let baseOccupants = (booking as any).occupantsCount || 1;
  if (booking.inquiryId) {
    const sourceInquiry = await db.inquiry.findUnique({
      where: { id: booking.inquiryId },
      select: { occupantsCount: true, isSoloBuyout: true },
    });
    if (sourceInquiry?.occupantsCount) baseOccupants = sourceInquiry.occupantsCount;
  }

  const isSoloBuyout = Boolean((booking as any).isSoloBuyout);
  const slotDelta = isSoloBuyout ? currentRoom?.capacity || baseOccupants : baseOccupants;

  const isOccupyingStatus = (s: string) => s === "RESERVED" || s === "CHECKED_IN";
  const wasPreviouslyOccupying = isOccupyingStatus(previousStatus);
  const isNowOccupying = isOccupyingStatus(status);

  if (currentRoom) {
    if (!isNowOccupying && wasPreviouslyOccupying) {
      // RELEASE SLOT capped at room.capacity
      const cappedSlots = Math.min(currentRoom.capacity, currentRoom.availableSlots + slotDelta);
      await db.room.update({
        where: { id: booking.roomId },
        data: {
          availableSlots: cappedSlots,
          status: cappedSlots > 0 ? "AVAILABLE" : "FULL",
        },
      });
    } else if (isNowOccupying && !wasPreviouslyOccupying) {
      // LOCK SLOT with non-negative floor
      const decRes = await db.room.updateMany({
        where: { id: booking.roomId, availableSlots: { gte: slotDelta } },
        data: { availableSlots: { decrement: slotDelta } },
      });

      if (decRes.count === 0) {
        await db.room.update({
          where: { id: booking.roomId },
          data: { availableSlots: 0, status: "FULL" },
        });
      } else {
        const refreshed = await db.room.findUnique({
          where: { id: booking.roomId },
          select: { availableSlots: true },
        });
        if (refreshed && refreshed.availableSlots <= 0) {
          await db.room.update({
            where: { id: booking.roomId },
            data: { status: "FULL" },
          });
        }
      }
    }
  }

  const updatedBooking = (await db.reservation.findUnique({
    where: { id: bookingId },
    include: {
      listing: { select: { title: true, userId: true } },
      user: { select: { name: true, email: true } },
    },
  })) as any;

  // Notify the user about the booking status update IF they are a registered user
  let title = "Booking Update";
  let description = `Your booking for ${updatedBooking.listing.title} has been updated to ${status.replace('_', ' ')}.`;

  if (status === "RESERVED") {
    title = "Booking Confirmed!";
    description = `Your stay at ${updatedBooking.listing.title} is now officially reserved. See you soon!`;
  } else if (status === "CHECKED_IN") {
    title = "Welcome Home!";
    description = `You have been checked in to ${updatedBooking.listing.title}. Enjoy your stay!`;
  } else if (status === "COMPLETED") {
    title = "Stay Completed";
    description = `We hope you enjoyed your stay at ${updatedBooking.listing.title}. Don't forget to leave a review!`;
  }

  const targetUserId = updatedBooking.userId || booking.userId;

  if (targetUserId) {
    await createNotification({
      userId: targetUserId,
      type: "reservation",
      title,
      description,
      link: `/reservations?id=${encryptEntityId(updatedBooking.id)}`,
    });

    await broadcastStatusChange({
      tenantId: targetUserId,
      landlordId: landlord.id,
      entityType: "reservation",
      entityId: updatedBooking.id,
      status,
      payload: updatedBooking,
    });
  }

  // 3 & 4. Send Email Notifications asynchronously (non-blocking)
  (async () => {
    try {
      const emailPromises: Promise<any>[] = [];

      if (updatedBooking.user && updatedBooking.user.email) {
        emailPromises.push(
          sendReservationNotificationEmail(
            updatedBooking.user,
            updatedBooking.listing,
            status,
            title,
            description
          )
        );
      }

      if (status === "CHECKED_IN") {
        const landlordUser = await db.user.findUnique({
          where: { id: updatedBooking.listing.userId },
          select: { email: true, name: true }
        });

        if (landlordUser && landlordUser.email) {
          const guestName = updatedBooking.isWalkIn 
            ? updatedBooking.guestName || 'A walk-in guest' 
            : updatedBooking.user?.name || 'A guest';

          emailPromises.push(
            sendReservationNotificationEmail(
              landlordUser,
              updatedBooking.listing,
              status,
              "Check-in Successful",
              `${guestName} has been successfully checked in to your property.`,
              true,
              `${baseUrl}/landlord/bookings`
            )
          );
        }
      }

      await Promise.allSettled(emailPromises);
    } catch (emailError) {
      console.error("Failed to send booking status email:", emailError);
    }
  })().catch((err) => console.error("Unhandled booking email error:", err));

  // Code 4: Next.js Route & Redis Cache Invalidation
  // Critical fix: ensure the front-facing listing page and available rooms section reload actual db capacity instead of stale cache
  revalidatePath(`/listings/${booking.listingId}`);
  revalidatePath(`/landlord/bookings`);
  revalidatePath(`/reservations`);

  try {
    await invalidateListingCaches({
      listingId: booking.listingId,
      landlordId: landlord.id,
    });
  } catch (cacheError) {
    console.error("Failed to invalidate Redis cache:", cacheError);
  }

  return updatedBooking;
};

export const toggleReservationArchive = async (bookingId: string, targetArchived?: boolean) => {
  const landlord = await requireLandlord();

  const booking = await db.reservation.findFirst({
    where: {
      id: bookingId,
      listing: {
        userId: landlord.id,
      },
    },
  });

  if (!booking) {
    throw new Error("Booking not found");
  }

  const nextArchived = typeof targetArchived === "boolean" ? targetArchived : !booking.isArchived;

  const updatedBooking = await db.reservation.update({
    where: { id: bookingId },
    data: {
      isArchived: nextArchived,
    },
  });

  return updatedBooking;
};
