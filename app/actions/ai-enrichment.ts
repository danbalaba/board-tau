"use server";

import crypto from "crypto";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { headers } from "next/headers";
import { strictLimiter } from "@/lib/rate-limit";
import { captureAIGeneration } from "@/lib/posthog-ai";
import { getCurrentUser } from "@/services/user";
import { cache } from "@/lib/redis";

/**
 * Evaluates listings against user search parameters to provide tailored highlights,
 * with 24-hour Redis caching so repeated searches return immediately at 0 Gemini cost.
 */
async function enrichSearchResultsWithAI(results: any[], searchParams: Record<string, string>) {
  if (!results.length || !searchParams) return results;

  try {
    const cappedResults = results.slice(0, 20);
    const cachePayload = JSON.stringify({
      params: Object.keys(searchParams)
        .sort()
        .reduce((acc, k) => {
          acc[k] = searchParams[k];
          return acc;
        }, {} as Record<string, string>),
      ids: cappedResults.map((r) => r.id),
    });
    const cacheHash = crypto.createHash("sha256").update(cachePayload).digest("hex").slice(0, 24);
    const cacheKey = `ai:enrich:${cacheHash}`;

    const cachedHighlights = await cache.get(cacheKey);
    if (Array.isArray(cachedHighlights)) {
      return results.map((listing) => {
        const match = cachedHighlights.find((h: any) => h.id === listing.id);
        return { ...listing, aiHighlight: match ? match.aiHighlight : null };
      });
    }

    const geminiModel = process.env.GEMINI_MODEL || "gemini-3-flash-preview";
    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "");
    const model = genAI.getGenerativeModel({ model: geminiModel });

    const searchContext = JSON.stringify(searchParams);
    const listingsMin = cappedResults.map((r) => ({
      id: r.id,
      title: String(r.title || "").slice(0, 120),
      description: String(r.description || "").slice(0, 240),
    }));

    const prompt = `You are a matching assistant. A user searched with these parameters: ${searchContext}.
    Here are the listings they got back: ${JSON.stringify(listingsMin)}
    For each listing, write a short, 1-sentence "aiHighlight" explaining why it's a good match for this user's specific search.
    Return ONLY a raw JSON array of objects with "id" and "aiHighlight" fields. No markdown formatting or \`\`\`.`;

    let text = "";
    let latency = 0;

    try {
      const t0 = Date.now();
      const response = await model.generateContent(prompt);
      latency = (Date.now() - t0) / 1000;
      text = response.response.text();

      const user = await getCurrentUser();
      await captureAIGeneration({
        distinctId: user?.id ?? "anon:enrichment",
        model: geminiModel,
        spanName: "ai_enrichment",
        input: [{ role: "user", content: prompt }],
        output: text,
        inputTokens: response.response.usageMetadata?.promptTokenCount,
        outputTokens: response.response.usageMetadata?.candidatesTokenCount,
        latencySeconds: latency,
      });
    } catch (apiError: any) {
      console.warn("AI Quota or API Error (safely caught):", apiError.message);
      return results;
    }

    text = text.replace(/^```json/g, "").replace(/```$/g, "").trim();

    let highlights: any[] = [];
    try {
      highlights = JSON.parse(text);
    } catch {
      console.error("Failed to parse AI highlights JSON");
      return results;
    }

    if (Array.isArray(highlights) && highlights.length > 0) {
      await cache.set(cacheKey, highlights, 86400); // 24 hours
    }

    return results.map((listing) => {
      const match = highlights.find((h: any) => h.id === listing.id);
      return { ...listing, aiHighlight: match ? match.aiHighlight : null };
    });
  } catch (error) {
    console.error("AI_ENRICHMENT_ERROR:", error);
    return results;
  }
}

export async function getAIEnrichmentAction(
  results: any[],
  searchParams: Record<string, string>
) {
  try {
    const headersList = await headers();
    const ip = headersList.get("x-forwarded-for")?.split(",").pop()?.trim() || "127.0.0.1";

    const { success } = await strictLimiter.limit(`ai_enrichment_ratelimit_${ip}`);
    if (!success) {
      console.warn(`Rate limit exceeded for AI enrichment: ${ip}`);
      return { success: true, data: results };
    }

    const enriched = await enrichSearchResultsWithAI(results, searchParams);
    return { success: true, data: enriched };
  } catch (error) {
    console.error("AI_ENRICHMENT_ACTION_ERROR:", error);
    return { success: false, error: "Failed to enrich results" };
  }
}
