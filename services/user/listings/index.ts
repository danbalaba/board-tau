import { cache as reactCache } from "react";
import { db } from "@/lib/db";
import { LISTINGS_BATCH } from "@/utils/constants";
import { cache } from "@/lib/redis";
import { extractListingId } from "@/utils/helper";

/**
 * Get active listings for the initial home page feed and simple listing queries
 */
export const getListings = async (query?: {
  [key: string]: string | string[] | undefined | null;
}) => {
  try {
    const safeQuery = query ? { ...query } : undefined;
    if (safeQuery) {
      delete safeQuery.includeAllStatuses;
    }

    const cacheKey = cache.generateKey("listings", safeQuery);
    const cachedData = await cache.get(cacheKey);
    if (cachedData && Array.isArray(cachedData.listings) && cachedData.listings.length > 0) {
      return cachedData;
    } else if (cachedData) {
      await cache.del(cacheKey);
    }

    const cursor = typeof safeQuery?.cursor === "string" ? safeQuery.cursor : undefined;
    const userId = typeof safeQuery?.userId === "string" ? safeQuery.userId : undefined;
    const propertyTypeId = typeof safeQuery?.propertyTypeId === "string" ? safeQuery.propertyTypeId : undefined;

    const where: any = {
      status: "ACTIVE",
      isArchived: false,
    };
    if (userId) {
      where.userId = userId;
    }
    if (propertyTypeId) {
      where.propertyTypeId = propertyTypeId;
    }

    const limit = LISTINGS_BATCH;
    const listings = await db.listing.findMany({
      where,
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        title: true,
        description: true,
        imageSrc: true,
        category: true,
        roomCount: true,
        bathroomCount: true,
        price: true,
        country: true,
        region: true,
        address: true,
        latitude: true,
        longitude: true,
        rating: true,
        reviewCount: true,
        status: true,
        createdAt: true,
        propertyTypeId: true,
        user: {
          select: {
            id: true,
            name: true,
            image: true,
            isVerifiedLandlord: true,
          },
        },
        rooms: {
          where: { isArchived: false },
          select: {
            id: true,
            name: true,
            price: true,
            capacity: true,
            availableSlots: true,
            status: true,
            roomType: true,
            images: {
              select: { url: true },
              take: 1,
            },
          },
        },
        images: {
          orderBy: { order: "asc" },
          select: {
            id: true,
            url: true,
            caption: true,
            order: true,
          },
        },
        propertyType: {
          select: {
            id: true,
            name: true,
            icon: true,
            isFlatRate: true,
          },
        },
        reviews: {
          where: { status: "approved" },
          select: { rating: true },
        },
      },
    });

    const hasMore = listings.length > limit;
    const items = hasMore ? listings.slice(0, limit) : listings;
    const nextCursor = hasMore ? items[items.length - 1].id : null;

    const response = {
      type: "exact" as const,
      message: "Showing active listings",
      listings: items,
      nextCursor,
    };

    if (response.listings.length > 0) {
      await cache.set(cacheKey, response, 600);
    }

    return response;
  } catch (error) {
    console.error("Error getting listings:", error);
    return {
      type: "error",
      message: "Failed to get listings",
      listings: [],
      nextCursor: null,
    };
  }
};

/**
 * Fetch a single listing by ID or hybrid slug with full relations for detail view.
 * Wrapped in React.cache so generateMetadata() and ListingPage() share one lookup per render.
 */
export const getListingById = reactCache(async (queryId: string) => {
  const id = extractListingId(queryId);
  if (!id || !/^[0-9a-fA-F]{24}$/.test(id)) {
    return null;
  }
  const cacheKey = `listing:id:${id}`;

  const cachedData = await cache.get(cacheKey);
  if (cachedData) {
    return cachedData;
  }

  const listing = await db.listing.findFirst({
    where: {
      id,
      status: "ACTIVE",
      isArchived: false,
    },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          image: true,
        },
      },
      reservations: {
        where: {
          status: { in: ["RESERVED", "CHECKED_IN"] },
        },
        select: {
          startDate: true,
          endDate: true,
        },
      },
      images: {
        orderBy: {
          order: "asc",
        },
      },
      reviews: {
        where: {
          status: "approved",
        },
        select: {
          id: true,
          rating: true,
          comment: true,
          images: true,
          videos: true,
          likedIds: true,
          response: true,
          respondedAt: true,
          createdAt: true,
          cleanliness: true,
          accuracy: true,
          communication: true,
          location: true,
          value: true,
          reservationId: true,
          user: {
            select: {
              name: true,
              image: true,
            },
          },
        },
        orderBy: {
          createdAt: "desc",
        },
      },
      rooms: {
        where: { isArchived: false },
        include: {
          images: true,
          roomTypeDefinition: true,
          roomLinks: {
            include: { attribute: true },
          },
        },
      },
      listingLinks: { include: { attribute: true } },
      propertyType: true,
      leaseContracts: {
        select: {
          id: true,
          listingId: true,
          title: true,
          terms: true,
          houseRules: true,
          cancellationPolicy: true,
          updatedAt: true,
        },
      },
    },
  });

  if (listing) {
    // Strip private permit/KYC fields from public businessInfo before caching/serializing
    const rawBiz = (listing as any).businessInfo;
    const sanitizedListing = {
      ...listing,
      businessInfo: rawBiz
        ? {
            kitchenSetup: rawBiz.kitchenSetup ?? null,
            kitchenFacility: rawBiz.kitchenFacility ?? null,
            bathroomSetup: rawBiz.bathroomSetup ?? null,
          }
        : null,
    };
    await cache.set(cacheKey, sanitizedListing, 1800);
    return sanitizedListing;
  }

  return null;
});
