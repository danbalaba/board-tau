import { NextRequest, NextResponse } from "next/server";
import { getListings } from "@/services/user/listings";
import { executeComplexSearch } from "@/services/listing/search.service";
import { cache } from "@/lib/redis";

const COMPLEX_SEARCH_KEYS = new Set([
  "q",
  "query",
  "search",
  "keyword",
  "minPrice",
  "maxPrice",
  "roomType",
  "categories",
  "category",
  "amenities",
  "roomAmenities",
  "rules",
  "attributes",
  "advanced",
  "bedType",
  "capacity",
  "availableSlots",
  "bathroomChoice",
  "bathroomArrangement",
  "kitchenChoice",
  "genderPolicy",
  "curfewPolicy",
  "visitorPolicy",
  "femaleOnly",
  "maleOnly",
  "petsAllowed",
  "noCurfew",
  "visitorsAllowed",
  "security24h",
  "cctv",
  "fireSafety",
  "floodFree",
  "backupPower",
  "originLat",
  "originLng",
  "bounds",
  "sortBy",
  "college",
  "collegeCode",
  "distance",
  "isUnlimitedDistance",
  "bonusAttributes",
  "isMap",
  "limit",
  "page",
]);

const CACHE_HEADERS = {
  "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
};

export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const query: { [key: string]: string | string[] | undefined | null } = {};

    searchParams.forEach((value, key) => {
      // Security: Never allow unauthenticated callers to bypass ACTIVE/unarchived filters
      if (key === "includeAllStatuses") return;

      if (key.endsWith("[]")) {
        const actualKey = key.slice(0, -2);
        if (!query[actualKey]) query[actualKey] = [];
        (query[actualKey] as string[]).push(value);
      } else {
        if (query[key]) {
          if (!Array.isArray(query[key])) query[key] = [query[key] as string];
          (query[key] as string[]).push(value);
        } else {
          query[key] = value;
        }
      }
    });

    const isComplexSearch = Object.keys(query).some((k) => COMPLEX_SEARCH_KEYS.has(k));

    const cacheKeyParams = Object.keys(query)
      .sort()
      .reduce((acc, key) => {
        acc[key] = query[key];
        return acc;
      }, {} as Record<string, any>);

    const cacheKey = cache.generateKey("api:listings", cacheKeyParams);

    const cachedData = await cache.get(cacheKey);
    if (cachedData && Array.isArray(cachedData.listings)) {
      return NextResponse.json(cachedData, { headers: CACHE_HEADERS });
    }

    let result: any;
    if (isComplexSearch) {
      const cursorStr = query.cursor as string;
      if (cursorStr && cursorStr.startsWith("page:")) {
        query.page = cursorStr.split(":")[1];
      }

      const searchResponse = await executeComplexSearch(query as any);
      result = {
        listings: searchResponse.data || [],
        nextCursor: searchResponse.nextCursor || null,
        relaxed: Boolean(searchResponse.relaxed),
      };
    } else {
      result = await getListings(query);
    }

    if (result && Array.isArray(result.listings) && result.listings.length > 0 && !result.error) {
      await cache.set(cacheKey, result, 300);
    }

    return NextResponse.json(result, { headers: CACHE_HEADERS });
  } catch (error) {
    console.error("Error in listings API route:", error);
    return NextResponse.json(
      {
        type: "error",
        message: "Error fetching listings",
        listings: [],
        nextCursor: null,
      },
      { status: 500 }
    );
  }
}
