import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import redis, { cache } from "@/lib/redis";
import { Ratelimit } from "@upstash/ratelimit";
import { generateAIResponse } from "@/lib/ai/ai-provider";
import { sanitizeAIOutput, sanitizeSearchQuery, detectPromptInjection } from "@/lib/security/sanitize";
import { z } from "zod";

const aiSuggestSchema = z.array(
  z.object({
    id: z.string(),
    reason: z.string(),
  })
);

const ratelimit = new Ratelimit({
  redis: redis,
  limiter: Ratelimit.slidingWindow(30, "1 m"),
  analytics: true,
});

export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get("x-forwarded-for") ?? "127.0.0.1";
    const { success } = await ratelimit.limit(`ai_suggest_ratelimit_${ip}`);
    
    if (!success) {
      return NextResponse.json({ suggestions: [] }, { status: 429 });
    }
    
    const { listings, searchParams } = await req.json();

    if (!Array.isArray(listings) || listings.length === 0) {
      return NextResponse.json({ suggestions: [] });
    }

    const safeParams = {
      roomType: sanitizeSearchQuery(String(searchParams?.roomType || ""), 60),
      propertyType: sanitizeSearchQuery(String(searchParams?.propertyType || searchParams?.categories || ""), 60),
      college: sanitizeSearchQuery(String(searchParams?.college || ""), 80),
      amenities: sanitizeSearchQuery(String(searchParams?.amenities || ""), 120),
      maxPrice: searchParams?.maxPrice ? Number(searchParams.maxPrice) || undefined : undefined,
    };

    const userWants: string[] = [];
    if (safeParams.roomType) userWants.push(`${safeParams.roomType} room`);
    if (safeParams.propertyType) userWants.push(safeParams.propertyType);
    if (safeParams.college) userWants.push(`near ${safeParams.college}`);
    if (safeParams.amenities) userWants.push(safeParams.amenities);
    if (safeParams.maxPrice) userWants.push(`budget up to ₱${safeParams.maxPrice}/month`);
    const userQuery = userWants.length > 0 ? userWants.join(", ") : "a comfortable boarding house";

    if (detectPromptInjection(userQuery).isInjection) {
      return NextResponse.json({ suggestions: [] });
    }

    const requestedIds = Array.from(
      new Set(
        listings
          .map((l: any) => (typeof l === "string" ? l : l?.id))
          .filter((id: any): id is string => typeof id === "string" && id.trim().length > 0 && id.length <= 64)
      )
    ).slice(0, 6);

    if (requestedIds.length === 0) {
      return NextResponse.json({ suggestions: [] });
    }

    const listingIds = [...requestedIds].sort().join("_");
    const cacheKey = cache.generateKey("ai:suggest", { ids: listingIds, params: safeParams });
    const cachedData = await cache.get(cacheKey);

    if (cachedData) {
      return NextResponse.json(cachedData);
    }

    // Fetch authoritative DB records so untrusted client payloads cannot poison the 7-day shared Redis cache
    const dbListings = await db.listing.findMany({
      where: {
        id: { in: requestedIds },
        status: "APPROVED",
      },
      include: {
        propertyType: { select: { name: true } },
        listingLinks: { include: { attribute: true } },
        rooms: { include: { roomTypeDefinition: true } },
      },
    });

    if (dbListings.length === 0) {
      return NextResponse.json({ suggestions: [] });
    }

    // Build a compact listing summary supporting Super Admin taxonomy
    const listingSummaries = dbListings.slice(0, 6).map((l: any, i: number) => {
      const propType = l.propertyType?.name || (Array.isArray(l.category) ? l.category.join(", ") : l.category) || "Property";
      const roomTypes = l.rooms?.map((r: any) => {
        const name = r.roomTypeDefinition?.name || r.name || "Room";
        const rateType = r.roomTypeDefinition?.isFlatRate ? "Flat Rate" : "Per Head";
        return `${name} (${rateType})`;
      }).join(", ") || "Standard Rooms";

      const attributes = l.listingLinks?.map((link: any) => link.attribute?.name).filter(Boolean) || [];
      const amenitiesText = [...new Set([...attributes, ...(l.amenities_list || [])])].slice(0, 5).join(", ") || "N/A";

      return {
        index: i + 1,
        id: l.id,
        title: l.title,
        price: l.price,
        propertyType: propType,
        region: l.region || "Camiling, Tarlac",
        amenities: amenitiesText,
        roomTypes: roomTypes,
      };
    });

    const systemPrompt = `
You are a helpful assistant for BoardTAU, a boarding house search platform for Filipino students.

A student searched for: "${userQuery}".
No exact matches were found, so we are showing them the closest alternatives.

Here are ${listingSummaries.length} alternatives:
${listingSummaries.map((l: any) => `${l.index}. ID: "${l.id}" | "${l.title}" | Type: ${l.propertyType} | ₱${l.price}/mo | ${l.region} | Amenities: ${l.amenities} | Rooms: ${l.roomTypes}`).join("\n")}

For each listing, write ONE very short sentence (max 10 words) in English that explains why it's a good alternative for this student's needs. Be warm, helpful, and specific to the student's search.

Return ONLY a valid JSON array with no extra text:
[{ "id": "listing_id_here", "reason": "Your short reason here." }]
`;

    const aiResult = await generateAIResponse({
      prompt: systemPrompt,
      schema: aiSuggestSchema,
      spanName: "ai_suggest",
    });

    const suggestions = (aiResult.data || []).map((s: any) => ({
      id: s.id,
      reason: sanitizeAIOutput(s.reason),
    }));

    if (suggestions && suggestions.length > 0) {
      await cache.set(cacheKey, { suggestions }, 604800); // 7 Days TTL
    }

    return NextResponse.json({ suggestions });

  } catch (err: any) {
    console.error("AI Suggest API Error:", err.message);
    return NextResponse.json({ suggestions: [] }, { status: 500 });
  }
}
