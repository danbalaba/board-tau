import { db } from "@/lib/db";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { decryptMessage } from "@/lib/encryption";

export interface Conversation {
  id: string; // Composite or listingId_tenantId
  listingId: string;
  listingTitle: string;
  listingImage: string;
  tenantId: string;
  tenantName: string;
  tenantImage: string;
  lastMessage: string;
  lastMessageTime: string;
  unreadCount: number;
  isArchived: boolean;
  isClosed?: boolean;
  closedReason?: string;
  inquiryId?: string;
}

/**
 * Fetches all active conversations for the logged-in landlord.
 * A conversation is defined as unique pair of (Listing + Tenant).
 */
export async function getLandlordConversations(): Promise<Conversation[]> {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id || session.user.role !== "LANDLORD") {
    throw new Error("Unauthorized: Only landlords can access this hub.");
  }

  const landlordId = session.user.id;

  // 1. Get unique conversation pairs (Listing ID + Tenant ID) 
  // We look for messages where the landlord is either sender or receiver
  const conversationsData = await db.message.groupBy({
    by: ['listingId', 'senderId', 'receiverId'],
    where: {
      OR: [
        { senderId: landlordId },
        { receiverId: landlordId }
      ]
    },
  });

  // 2. Identify unique pairs and who the "tenant" is
  const uniquePairs = new Map<string, { listingId: string; tenantId: string }>();
  conversationsData.forEach((item: any) => {
    const tenantId = item.senderId === landlordId ? item.receiverId : item.senderId;
    const key = `${item.listingId}_${tenantId}`;
    if (!uniquePairs.has(key)) {
      uniquePairs.set(key, { listingId: item.listingId, tenantId });
    }
  });

  const pairsArray = Array.from(uniquePairs.values()).slice(0, 100);
  if (pairsArray.length === 0) return [];

  // ============================================================
  // OPTIMIZED: Bounded latest-message lookup per thread + narrow projections
  // ============================================================

  const [latestMessages, unreadCounts, allInquiries, allReservations] = await Promise.all([
    // Fetch only the single latest message per conversation pair (avoids full message history scan)
    Promise.all(
      pairsArray.map(({ listingId, tenantId }) =>
        db.message.findFirst({
          where: {
            listingId,
            OR: [
              { senderId: landlordId, receiverId: tenantId },
              { senderId: tenantId, receiverId: landlordId },
            ],
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            listingId: true,
            senderId: true,
            receiverId: true,
            content: true,
            createdAt: true,
            isArchived: true,
            listing: {
              select: {
                title: true,
                imageSrc: true,
                images: { take: 1, select: { url: true } },
              },
            },
            sender: { select: { id: true, name: true, image: true } },
            receiver: { select: { id: true, name: true, image: true } },
          },
        })
      )
    ),
    // Count unread messages grouped by (listingId + senderId)
    db.message.groupBy({
      by: ['listingId', 'senderId'],
      where: {
        receiverId: landlordId,
        read: false,
        senderId: { in: pairsArray.map((p) => p.tenantId) },
      },
      _count: { id: true },
    }),
    // Get inquiry/room contexts with narrow projection
    db.inquiry.findMany({
      where: {
        OR: pairsArray.map(({ listingId, tenantId }) => ({
          listingId,
          userId: tenantId,
        })),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(pairsArray.length * 3, 300),
      select: {
        listingId: true,
        userId: true,
        status: true,
        checkOutDate: true,
        room: {
          select: { images: { take: 1, select: { url: true } } },
        },
      },
    }),
    // Get reservation contexts with narrow projection
    db.reservation.findMany({
      where: {
        OR: pairsArray.map(({ listingId, tenantId }) => ({
          listingId,
          userId: tenantId,
        })),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(pairsArray.length * 3, 300),
      select: {
        listingId: true,
        userId: true,
        status: true,
        endDate: true,
      },
    }),
  ]);

  const lastMessageMap = new Map<string, NonNullable<typeof latestMessages[0]>>();
  for (const msg of latestMessages) {
    if (!msg) continue;
    const otherUserId = msg.senderId === landlordId ? msg.receiverId : msg.senderId;
    const key = `${msg.listingId}_${otherUserId}`;
    if (!lastMessageMap.has(key)) {
      lastMessageMap.set(key, msg);
    }
  }

  const unreadMap = new Map<string, number>();
  for (const u of unreadCounts) {
    unreadMap.set(`${u.listingId}_${u.senderId}`, u._count.id);
  }

  // Pick the latest inquiry per pair
  const inquiryMap = new Map<string, typeof allInquiries[0]>();
  for (const inq of allInquiries) {
    const key = `${inq.listingId}_${inq.userId}`;
    if (!inquiryMap.has(key)) {
      inquiryMap.set(key, inq);
    }
  }

  const reservationMap = new Map<string, typeof allReservations[0]>();
  for (const res of allReservations) {
    const key = `${res.listingId}_${res.userId}`;
    if (!reservationMap.has(key)) {
      reservationMap.set(key, res);
    }
  }

  // ============================================================
  // ASSEMBLY: Build results from in-memory maps (zero queries!)
  // ============================================================
  const now = new Date();
  const results: (Conversation | null)[] = pairsArray.map(({ listingId, tenantId }) => {
    const key = `${listingId}_${tenantId}`;
    const lastMessage = lastMessageMap.get(key);
    if (!lastMessage) return null;

    const unreadCount = unreadMap.get(key) || 0;
    const inquiry = inquiryMap.get(key);
    const reservation = reservationMap.get(key);

    // Evaluate if conversation is closed
    let isClosed = false;
    let closedReason = "";

    if (reservation) {
      if (reservation.status === "COMPLETED") {
        isClosed = true;
        closedReason = "Messaging is closed because the stay has been completed.";
      } else if (reservation.status === "CANCELLED") {
        isClosed = true;
        closedReason = "Messaging is closed for cancelled reservations.";
      } else if (new Date(reservation.endDate) < now) {
        isClosed = true;
        closedReason = "Messaging is closed because the stay period has ended.";
      }
    }

    if (!isClosed && inquiry) {
      if (["REJECTED", "CANCELLED", "EXPIRED"].includes(inquiry.status)) {
        isClosed = true;
        closedReason = `Messaging is closed for ${inquiry.status.toLowerCase()} inquiries.`;
      } else if (new Date(inquiry.checkOutDate) < now) {
        isClosed = true;
        closedReason = "Messaging is closed because the stay period has ended.";
      }
    }

    // Determine the best display image (Priority: Room -> Listing Gallery -> Listing imageSrc)
    let displayImage = "/images/placeholder.jpg";
    if (inquiry?.room?.images && inquiry.room.images.length > 0) {
      displayImage = inquiry.room.images[0].url;
    } else if (Array.isArray(lastMessage.listing.images) && (lastMessage.listing.images as any).length > 0) {
      const firstImg = (lastMessage.listing.images as any)[0];
      displayImage = typeof firstImg === 'string' ? firstImg : firstImg.url;
    } else if (lastMessage.listing.imageSrc) {
      displayImage = lastMessage.listing.imageSrc;
    }

    const otherUser = lastMessage.senderId === landlordId ? lastMessage.receiver : lastMessage.sender;

    return {
      id: key,
      listingId,
      listingTitle: lastMessage.listing.title,
      listingImage: displayImage,
      tenantId,
      tenantName: otherUser.name || "System User",
      tenantImage: otherUser.image || "",
      lastMessage: decryptMessage(lastMessage.content),
      lastMessageTime: lastMessage.createdAt.toISOString(),
      unreadCount,
      isArchived: lastMessage.isArchived,
      isClosed,
      closedReason,
    };
  });

  const filtered = results.filter((c): c is Conversation => c !== null);
  return filtered.sort((a, b) => new Date(b.lastMessageTime).getTime() - new Date(a.lastMessageTime).getTime());
}

/**
 * Fetches the full history between a landlord and a specific tenant for a property.
 */
export async function getConversationHistory(listingId: string, tenantId: string) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    throw new Error("Unauthorized");
  }

  const landlordId = session.user.id;

  // Verify that the conversation involves the landlord (bounded to latest 200 messages)
  const messages = await db.message.findMany({
    where: {
      listingId,
      OR: [
        { senderId: landlordId, receiverId: tenantId },
        { senderId: tenantId, receiverId: landlordId }
      ]
    },
    orderBy: {
      createdAt: 'desc'
    },
    take: 200,
    include: {
      sender: {
        select: {
          id: true,
          name: true,
          image: true,
        }
      }
    }
  });

  const decryptedMessages = messages.reverse().map((msg: any) => ({
    ...msg,
    content: decryptMessage(msg.content)
  }));

  return decryptedMessages;
}
