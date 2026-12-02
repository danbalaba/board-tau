import { db } from "@/lib/db";
import { requireLandlord } from "@/lib/landlord";

export async function getLandlordRooms(args?: { 
  cursor?: string;
  listingId?: string;
  roomType?: string;
  capacity?: number;
  isArchived?: boolean;
  sortBy?: string;
  search?: string;
  status?: string;
}) {
  try {
    const landlord = await requireLandlord();
    const { cursor, listingId, roomType, capacity, isArchived, sortBy, search, status } = args || {};
    const batchSize = 12;

    const where: any = {
      listing: { userId: landlord.id }
    };

    if (listingId && listingId !== 'all') where.listingId = listingId;
    if (roomType && roomType !== 'all') {
      const isObjectId = /^[0-9a-fA-F]{24}$/.test(roomType);
      if (isObjectId) {
        where.OR = [
          { roomTypeDefinitionId: roomType },
          { roomTypeDefinition: { name: { equals: roomType, mode: 'insensitive' } } }
        ];
      } else {
        where.roomTypeDefinition = {
          name: { contains: roomType, mode: 'insensitive' }
        };
      }
    }
    if (status && status !== 'all') where.status = status;
    if (capacity && !isNaN(Number(capacity))) where.capacity = Number(capacity);
    if (isArchived !== undefined) where.isArchived = isArchived;
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { listing: { title: { contains: search, mode: 'insensitive' } } }
      ];
    }

    let orderBy: any = { createdAt: 'desc' };
    if (sortBy === 'price_asc') orderBy = { price: 'asc' };
    else if (sortBy === 'price_desc') orderBy = { price: 'desc' };
    else if (sortBy === 'oldest') orderBy = { createdAt: 'asc' };

    const rooms = await db.room.findMany({
      where,
      include: {
        listing: {
          select: {
            id: true,
            title: true,
            region: true,
            status: true,
            propertyTypeId: true,
            bathroomCount: true,
            propertyType: {
              select: {
                id: true,
                name: true
              }
            }
          }
        },
        images: true,
        roomLinks: {
          include: { attribute: true }
        },
        roomTypeDefinition: true
      },
      orderBy
    });

    const formattedRooms = rooms.map((room: any) => ({
      ...room,
      createdAt: room.createdAt.toISOString(),
      updatedAt: room.updatedAt.toISOString(),
      propertyId: room.listingId,
      propertyTitle: room.listing?.title,
      propertyRegion: room.listing?.region,
      propertyStatus: room.listing?.status,
      propertyTypeId: room.listing?.propertyTypeId || room.listing?.propertyType?.id || null,
      roomType: room.roomTypeDefinition?.name || room.roomTypeDefinition?.code || room.roomTypeDefinitionId || '',
      imageSrc: room.images[0]?.url || null,
      images: room.images.map((img: any) => img.url),
      amenities: room.roomLinks.map((rl: any) => rl.attribute)
    }));

    return {
      rooms: formattedRooms,
      nextCursor: null
    };
  } catch (error: any) {
    console.error("Error fetching landlord rooms:", error);
    return { rooms: [], nextCursor: null };
  }
}

export async function createLandlordRoom(data: any) {
  const landlord = await requireLandlord();

  const listing = await db.listing.findFirst({
    where: { id: data.listingId, userId: landlord.id }
  });

  if (!listing) {
    throw new Error('Property not found or unauthorized');
  }

  const trimmedName = String(data.name || '').trim();
  if (!trimmedName) {
    throw new Error('Room name is required');
  }

  // Prevent duplicate active room names in the same property (guards slow-network double clicks)
  const existingRoom = await db.room.findFirst({
    where: {
      listingId: data.listingId,
      name: { equals: trimmedName, mode: 'insensitive' },
      isArchived: false,
    },
    select: { id: true },
  });

  if (existingRoom) {
    throw new Error(`A room named "${trimmedName}" already exists in this property.`);
  }

  const imageUrls: string[] = Array.isArray(data.images) ? data.images : [];

  // Resolve dynamic attribute IDs for room attribute links safely (using upsert to avoid P2002 race)
  const resolvedAttributeIds = new Set<string>();
  if (Array.isArray(data.amenities) && data.amenities.length > 0) {
    for (const item of data.amenities) {
      if (!item) continue;
      const strVal = String(item).trim();

      if (/^[0-9a-fA-F]{24}$/.test(strVal)) {
        const byId = await db.dynamicAttribute.findUnique({ where: { id: strVal } });
        if (byId) {
          resolvedAttributeIds.add(byId.id);
          continue;
        }
      }

      let cleanName = strVal;
      let iconName = "HelpCircle";
      if (strVal.includes("||")) {
        [cleanName, iconName] = strVal.split("||").map((s) => s.trim());
      } else if (strVal.includes("|")) {
        [cleanName, iconName] = strVal.split("|").map((s) => s.trim());
      }

      const upsertedAttr = await db.dynamicAttribute.upsert({
        where: { name: cleanName },
        update: {},
        create: {
          name: cleanName,
          icon: iconName || "HelpCircle",
          type: "ROOM_AMENITY",
          isActive: true,
          description: "",
        },
      });
      resolvedAttributeIds.add(upsertedAttr.id);
    }
  }

  const room = await db.room.create({
    data: {
      listingId: data.listingId,
      name: trimmedName,
      description: data.description || "",
      roomTypeDefinitionId: data.roomType,
      bathroomArrangement: data.bathroomArrangement || "PRIVATE_CR",
      bedType: data.bedType,
      bedCount: Number(data.bedCount) || 1,
      capacity: Number(data.capacity),
      availableSlots: Number(data.availableSlots),
      price: Number(data.price),
      reservationFee: Number(data.reservationFee),
      size: Number(data.size) || 0,
      status: Number(data.availableSlots) === 0 ? 'FULL' : 'AVAILABLE',
      amenityNames: data.amenities || [],
      roomLinks: {
        create: Array.from(resolvedAttributeIds).map((attrId: string) => ({
          attributeId: attrId
        }))
      }
    }
  });

  // Save uploaded image URLs to the RoomImage table
  if (imageUrls.length > 0) {
    await db.roomImage.createMany({
      data: imageUrls.map((url: string, idx: number) => ({
        roomId: room.id,
        url,
        caption: 'Room Photo',
        order: idx,
      })),
    });
  }

  return room;
}

