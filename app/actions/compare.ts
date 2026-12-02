"use server";

import { db } from "@/lib/db";
import { cache } from "@/lib/redis";

const MAX_COMPARE_IDS = 5;
const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export async function getComparedListings(ids: string[]) {
  if (!Array.isArray(ids) || ids.length === 0) return [];

  const sanitizedIds = Array.from(
    new Set(ids.filter((id): id is string => typeof id === "string" && OBJECT_ID_REGEX.test(id)))
  ).slice(0, MAX_COMPARE_IDS);

  if (sanitizedIds.length === 0) return [];

  const sortedIds = [...sanitizedIds].sort().join("_");
  const cacheKey = cache.generateKey("compare:listings:v2", { ids: sortedIds });

  try {
    const cachedData = await cache.get(cacheKey);
    if (cachedData && Array.isArray(cachedData) && cachedData.length === sanitizedIds.length) {
      return sanitizedIds
        .map((id) => cachedData.find((l: any) => l.id === id))
        .filter(Boolean);
    }

    const listings = await db.listing.findMany({
      where: {
        id: { in: sanitizedIds },
        status: "ACTIVE",
        isArchived: false,
      },
      select: {
        id: true,
        title: true,
        description: true,
        imageSrc: true,
        roomCount: true,
        bathroomCount: true,
        price: true,
        country: true,
        region: true,
        latitude: true,
        longitude: true,
        rating: true,
        reviewCount: true,
        amenities_list: true,
        amenities_tags: true,
        createdAt: true,
        user: {
          select: { name: true, image: true },
        },
        reviews: {
          where: { status: "approved", deletedAt: null },
          select: {
            id: true,
            rating: true,
            cleanliness: true,
            accuracy: true,
            communication: true,
            location: true,
            value: true,
            comment: true,
            createdAt: true,
          },
        },
        images: true,
        propertyType: true,
        listingLinks: {
          include: { attribute: true },
        },
        rooms: {
          where: {
            status: "AVAILABLE",
            isArchived: false,
          },
          include: {
            roomLinks: {
              include: { attribute: true },
            },
          },
        },
      },
    });

    const orderedListings = sanitizedIds
      .map((id) => listings.find((l: any) => l.id === id))
      .filter(Boolean);

    if (orderedListings.length > 0) {
      await cache.set(cacheKey, orderedListings, 1800);
    }

    return orderedListings;
  } catch (error) {
    console.error("Error fetching compared listings:", error);
    return [];
  }
}
