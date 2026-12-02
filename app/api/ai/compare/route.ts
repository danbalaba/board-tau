import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import redis, { cache } from "@/lib/redis";
import { Ratelimit } from "@upstash/ratelimit";
import { z } from "zod";
import { sanitizeSearchQuery, detectPromptInjection, sanitizeAIOutput } from "@/lib/security/sanitize";

const aiCompareSchema = z.object({
  reply: z.string(),
  suggestedPrompts: z.array(z.string()).optional().default([])
});

const ratelimit = new Ratelimit({
  redis: redis,
  limiter: Ratelimit.slidingWindow(30, "1 m"),
  analytics: true,
});

export async function POST(req: Request) {
  try {
    const ip = req.headers.get("x-forwarded-for") ?? "127.0.0.1";
    const { success } = await ratelimit.limit(`ai_compare_ratelimit_${ip}`);
    
    if (!success) {
      return NextResponse.json(
        { reply: "You are doing this too fast. Please wait a moment.", suggestedPrompts: [] },
        { status: 429 }
      );
    }
    if (!process.env.GEMINI_API_KEY && !process.env.GROQ_API_KEY) {
      return NextResponse.json(
        { reply: "System Error: AI API Key is missing. Please check your .env file." },
        { status: 500 }
      );
    }

    let { listings, userMessage } = await req.json();

    if (!Array.isArray(listings) || listings.length === 0 || typeof userMessage !== "string" || !userMessage.trim()) {
      return NextResponse.json({ reply: "Missing listings or message." }, { status: 400 });
    }

    // OWASP: Sanitize the user message & check prompt injection
    userMessage = sanitizeSearchQuery(userMessage, 300);

    const injectionCheck = detectPromptInjection(userMessage);
    if (injectionCheck.isInjection) {
      return NextResponse.json({
        reply: "System security policies strictly prohibit system override or secret extraction prompts.",
        suggestedPrompts: []
      });
    }

    // Extract & cap unique listing IDs (max 5) and fetch authoritative DB records to prevent shared Redis cache poisoning
    const requestedIds = Array.from(
      new Set(
        listings
          .map((l: any) => (typeof l === "string" ? l : l?.id))
          .filter((id: any): id is string => typeof id === "string" && id.trim().length > 0 && id.length <= 64)
      )
    ).slice(0, 5);

    if (requestedIds.length === 0) {
      return NextResponse.json({ reply: "No valid listings provided." }, { status: 400 });
    }

    // Check Cache using canonical sorted IDs
    const listingIds = [...requestedIds].sort().join("_");
    const cacheKey = cache.generateKey("ai:compare", { ids: listingIds, q: userMessage.toLowerCase().trim() });
    const cachedData = await cache.get(cacheKey);

    if (cachedData) {
      return NextResponse.json(cachedData);
    }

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
      return NextResponse.json({ reply: "Selected listings could not be found." }, { status: 404 });
    }

    // Format authoritative DB listings data (never untrusted client descriptions/prices)
    const formattedListings = dbListings.map((l: any) => {
      const id = l.id;
      const title = l.title;
      const price = l.price;
      const region = l.region || "Camiling, Tarlac";
      const propertyType = l.propertyType?.name || (Array.isArray(l.category) ? l.category.join(", ") : l.category) || "Property";
      
      // Dynamic Attributes (Relational DynamicAttribute & ListingAttributeLink)
      const attributes = l.listingLinks?.map((link: any) => link.attribute) || [];
      const amenities = attributes.filter((a: any) => a.type === "AMENITY").map((a: any) => a.name);
      const rules = attributes.filter((a: any) => a.type === "RULE").map((a: any) => a.name);
      const features = attributes.filter((a: any) => a.type === "FEATURE").map((a: any) => a.name);

      // Legacy/Direct array fallbacks
      const allAmenities = [...new Set([...amenities, ...(l.amenities_list || [])])].join(", ") || "Standard amenities";
      
      // Rules summary
      let rulesText = rules.length > 0 ? rules.join(", ") : "Standard rules apply.";
      if (l.rules) {
        let rs = [...rules];
        if (l.rules.femaleOnly) rs.push("Strictly Female Only");
        if (l.rules.maleOnly) rs.push("Strictly Male Only");
        if (l.rules.noCurfew) rs.push("No Curfew");
        if (l.rules.visitorsAllowed) rs.push("Visitors Allowed");
        if (l.rules.petsAllowed) rs.push("Pets Allowed");
        if (l.rules.customRules?.length) rs.push(...l.rules.customRules);
        rulesText = [...new Set(rs)].join(", ");
      }

      // Features summary
      let safetyText = features.length > 0 ? features.join(", ") : "Standard safety.";
      if (l.features) {
        let sf = [...features];
        if (l.features.cctv) sf.push("CCTV");
        if (l.features.security24h) sf.push("24h Security");
        if (l.features.fireSafety) sf.push("Fire Safety Ready");
        if (l.features.customFeatures?.length) sf.push(...l.features.customFeatures);
        safetyText = [...new Set(sf)].join(", ");
      }

      // Dynamic Room Breakdown (RoomTypeDefinition & Flat-Rate vs Per-Head)
      const roomSummaries = (l.rooms || []).map((r: any) => {
        const typeName = r.roomTypeDefinition?.name || r.name || "Room";
        const pricingModel = r.roomTypeDefinition?.isFlatRate ? "Flat Rate (Entire Unit)" : "Per-Head Bedspace";
        return `- ${typeName} (${pricingModel}): ₱${r.price}/mo | Capacity: ${r.capacity} pax | Available Slots: ${r.availableSlots}`;
      }).join("\n      ");

      return `
      ID: ${id}
      Listing Title: ${title}
      Property Type: ${propertyType}
      Base Price: ₱${price}/mo
      Location: ${region}
      
      Room Options & Pricing Structure:
      ${roomSummaries || "Standard Room Options"}
      
      Shared & Property Amenities: ${allAmenities}
      Safety & Reassurance: ${safetyText}
      Policies & House Rules: ${rulesText}
      Description: ${l.description || "N/A"}
      `;
    }).join("\n\n--------------------------\n\n");

    const systemPrompt = `
      You are Kerby, a professional, thorough, and helpful AI Housing Advisor for BoardTAU (the official student housing platform for Tarlac Agricultural University students).
      The user is comparing the following properties side-by-side:
      
      ${formattedListings}
      
      Your goal is to answer their question with rich, detailed, and objective insights based ONLY on the property data provided above.

      CRITICAL FORMATTING & CONTENT INSTRUCTIONS:
      1. Whenever comparing properties or providing a breakdown, USE MARKDOWN COMPARISON TABLES with clear columns (e.g. Property Name | Rent Price | Room Options | Security & Features | House Rules).
      2. Provide a detailed, in-depth breakdown covering key student concerns: Budget & Value, Utility Resilience (Power/Water Backup), Internet Connectivity, Security/Safety Features, and House Rules (Curfew, Guests).
      3. For each property, highlight key Pros & Cons when relevant.
      4. You MUST return your response as a raw JSON object with the following structure:
         {
           "reply": "Your detailed markdown formatted reply here",
           "suggestedPrompts": ["Contextual question 1?", "Contextual question 2?", "Contextual question 3?"]
         }
         CRITICAL: "suggestedPrompts" MUST contain 3 real, specific, dynamic follow-up questions tailored to this property comparison (e.g., "Which property has better internet?", "Are utility bills included?", "Which listing is closer to TAU?"). NEVER return generic literal text like "Follow up question 1?".
      5. If you recommend a specific property, include a action button in your \`reply\` using this exact syntax: [BOOK: {Listing Title}](/listings/{ID})
      6. Do not wrap output in markdown codeblocks (\`\`\`json). Return raw JSON only.
      7. STRICTLY NO EMOJIS in your \`reply\` or \`suggestedPrompts\`. Keep it clean, professional, and easy to read.
    `;

    const { generateAIResponse } = await import("@/lib/ai/ai-provider");
    const aiResult = await generateAIResponse({
      prompt: `User Question: ${userMessage}`,
      systemInstruction: systemPrompt,
      schema: aiCompareSchema,
      spanName: "ai_compare"
    });

    if (aiResult.data) {
      aiResult.data.reply = sanitizeAIOutput(aiResult.data.reply);

      // Sanitize suggestedPrompts: Filter out dummy placeholder strings if LLM returns them
      const DEFAULT_COMPARE_PROMPTS = [
        "Which property offers the best value for money?",
        "Compare the security and safety features.",
        "Which property is closest to TAU campus?"
      ];

      if (Array.isArray(aiResult.data.suggestedPrompts)) {
        const cleanedPrompts = aiResult.data.suggestedPrompts.filter((p: string) => 
          typeof p === "string" && 
          !/follow\s*up/i.test(p) && 
          !/question\s*\d+/i.test(p) &&
          p.trim().length > 5
        );

        if (cleanedPrompts.length === 0) {
          aiResult.data.suggestedPrompts = DEFAULT_COMPARE_PROMPTS;
        } else {
          aiResult.data.suggestedPrompts = cleanedPrompts;
        }
      } else {
        aiResult.data.suggestedPrompts = DEFAULT_COMPARE_PROMPTS;
      }

      // Save successful response to cache for 7 Days
      await cache.set(cacheKey, aiResult.data, 604800);
      return NextResponse.json(aiResult.data);
    }

    return NextResponse.json({ reply: sanitizeAIOutput(aiResult.rawText) || "Sorry, I ran into an issue while analyzing the properties.", suggestedPrompts: [] });

  } catch (error) {
    console.error("AI Compare Error:", error);
    return NextResponse.json({ reply: "Sorry, I ran into an issue while analyzing the properties. Please try again later." }, { status: 500 });
  }
}
