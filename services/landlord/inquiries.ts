"use server";

import { db } from "@/lib/db";
import { requireLandlord } from "@/lib/landlord";
import { createNotification, broadcastStatusChange } from "@/services/notification";
import { sendInquiryStatusEmail } from "@/services/email/notifications";
import { encryptEntityId } from "@/lib/encryption";

export const getLandlordInquiries = async (args?: {
  cursor?: string;
  status?: string;
  includeArchived?: boolean;
}) => {
  const landlord = await requireLandlord();

  const { cursor, status, includeArchived = false } = args || {};

  const where: any = {
    isArchived: includeArchived,
    listing: {
      userId: landlord.id,
    },
  };

  if (status) {
    where.status = status;
  }

  const inquiries = await db.inquiry.findMany({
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
          images: {
            select: {
              url: true
            }
          },
          propertyType: {
            select: {
              name: true
            }
          }
        },
      },
      room: {
        select: {
          id: true,
          name: true,
          price: true,
          capacity: true,
          reservationFee: true,
          images: {
            select: {
              url: true
            }
          },
          roomTypeDefinition: {
            select: {
              name: true
            }
          }
        },
      },
      reservations: {
        select: {
          id: true,
          status: true,
          paymentStatus: true
        },
        orderBy: {
          createdAt: "desc"
        },
        take: 1
      },
    },
  });

  const nextCursor = inquiries.length > 20 ? inquiries[20 - 1].id : null;
  const list = inquiries.slice(0, 20);

  return { inquiries: list, nextCursor };
};

export const getInquiryDetails = async (inquiryId: string) => {
  const landlord = await requireLandlord();

  const inquiry = await db.inquiry.findFirst({
    where: {
      id: inquiryId,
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
          images: {
            select: {
              url: true
            }
          },
          propertyType: {
            select: {
              name: true
            }
          }
        },
      },
      room: {
        select: {
          id: true,
          name: true,
          price: true,
          capacity: true,
          availableSlots: true,
          images: {
            select: {
              url: true
            }
          },
          roomTypeDefinition: {
            select: {
              name: true
            }
          }
        },
      },
      reservations: {
        select: {
          id: true,
          status: true,
          paymentStatus: true
        },
        orderBy: {
          createdAt: "desc"
        },
        take: 1
      },
    },
  });

  if (!inquiry) {
    throw new Error("Inquiry not found");
  }

  return inquiry;
};

export const respondToInquiry = async (
  inquiryId: string,
  status: "APPROVED" | "REJECTED",
  message?: string
) => {
  const landlord = await requireLandlord();

  const inquiry = await db.inquiry.findFirst({
    where: {
      id: inquiryId,
      listing: {
        userId: landlord.id,
      },
    },
    include: {
      room: true,
      user: true,
    }
  });

  if (!inquiry) {
    throw new Error("Inquiry not found");
  }

  if (inquiry.status !== "PENDING") {
    throw new Error("This inquiry has already been processed");
  }

  if (status === "APPROVED" && inquiry.room) {
    const requiredSlots = (inquiry as any).isSoloBuyout
      ? inquiry.room.capacity
      : (inquiry as any).occupantsCount || 1;
    if (inquiry.room.availableSlots < requiredSlots) {
      throw new Error("Room no longer has enough available slots for this inquiry");
    }
  }

  // Atomic state claim: only ONE concurrent approve/reject call can transition PENDING -> APPROVED/REJECTED
  const claimed = await db.inquiry.updateMany({
    where: { id: inquiryId, status: "PENDING" },
    data: {
      status,
      isApproved: status === "APPROVED",
      ...(status === "APPROVED" ? { approvedBy: landlord.id, approvedAt: new Date() } : {}),
      rejectionReason: status === "REJECTED" ? message : null,
    } as any,
  });

  if (claimed.count === 0) {
    throw new Error("This inquiry has already been processed");
  }

  const updatedInquiry = await db.inquiry.findUnique({
    where: { id: inquiryId },
    include: {
      listing: { select: { title: true } }
    }
  }) as any;

  // If approved, dynamically spawn the reservation record exactly once
  if (status === "APPROVED" && inquiry.room) {
    const moveIn = new Date(inquiry.moveInDate);
    const checkOut = new Date(inquiry.checkOutDate);

    // Calculate total days for stay reference
    const durationInDays = Math.max(
      1,
      Math.ceil((checkOut.getTime() - moveIn.getTime()) / (1000 * 60 * 60 * 24))
    );

    // Important: Use the fixed reservationFee from the inquiry record!
    const totalPrice = (inquiry as any).reservationFee || 0;

    await db.reservation.create({
      data: {
        userId: inquiry.userId,
        listingId: inquiry.listingId,
        roomId: inquiry.roomId,
        inquiryId: inquiry.id,
        startDate: moveIn,
        endDate: checkOut,
        durationInDays,
        totalPrice,
        occupantsCount: (inquiry as any).occupantsCount || 1,
        isSoloBuyout: Boolean((inquiry as any).isSoloBuyout),
        status: "PENDING_PAYMENT",
        paymentStatus: "PENDING",
      } as any
    });
  }

  // Notify the user about the landlord's response (Inquiry Thread)
  const statusLabel = status === "APPROVED" ? "approved" : "rejected";
  
  // Truncate message for notification feed safety
  const displayMessage = (message && message.length > 150) ? `${message.substring(0, 150)}...` : message;
  const reasonText = status === "REJECTED" && displayMessage ? ` Reason: ${displayMessage}` : "";

  await createNotification({
    userId: inquiry.userId,
    type: "inquiry",
    title: `Inquiry ${statusLabel}`,
    description: `Your inquiry for ${updatedInquiry.listing.title} has been ${statusLabel}.${reasonText}`,
    link: `/inquiries?id=${encryptEntityId(updatedInquiry.id)}`, // Matching the student dashboard path with ID
  });

  await broadcastStatusChange({
    tenantId: inquiry.userId,
    landlordId: landlord.id,
    entityType: "inquiry",
    entityId: inquiry.id,
    status,
    payload: updatedInquiry,
  });

  // 3. Send Email Notification to Tenant (Asynchronous / Non-blocking)
  if (inquiry.user && inquiry.user.email) {
    sendInquiryStatusEmail(
      inquiry.user,
      updatedInquiry.listing,
      status,
      message,
      inquiry
    ).catch((emailError) => {
      console.error("Failed to send inquiry status email:", emailError);
    });
  }

  return updatedInquiry;
};

export const deleteInquiry = async (inquiryId: string, targetArchived?: boolean) => {
  const landlord = await requireLandlord();

  const inquiry = await db.inquiry.findFirst({
    where: {
      id: inquiryId,
      listing: {
        userId: landlord.id,
      },
    },
  });

  if (!inquiry) {
    throw new Error("Inquiry not found");
  }

  const nextArchived = typeof targetArchived === "boolean" ? targetArchived : !inquiry.isArchived;

  return await db.inquiry.update({
    where: { id: inquiryId },
    data: { isArchived: nextArchived }
  });
};
