"use client";

import React, { Suspense, useEffect, useState } from "react";
import { motion } from "framer-motion";
import { Sparkles, Loader2 } from "lucide-react";
import { staggerContainer, staggerItem } from "@/utils/motion";
import ListingCard from "@/components/listings/ListingCard";
import LoadMore from "@/components/listings/LoadMore";
import { Listing } from "@prisma/client";
import { getAIEnrichmentAction } from "@/app/actions/ai-enrichment";

interface ListingsGridProps {
  listings: Listing[];
  nextCursor: string | undefined;
  favorites: string[];
  searchParamsObj: { [key: string]: string | undefined };
}

export default function ListingsGrid({
  listings: initialListings,
  nextCursor,
  favorites,
  searchParamsObj,
}: ListingsGridProps) {
  const [currentListings, setCurrentListings] = useState(initialListings);
  const [isEnriching, setIsEnriching] = useState(false);

  // Sync state if initialListings changes (e.g. new search)
  useEffect(() => {
    setCurrentListings(initialListings);
  }, [initialListings]);

  const hasFilters = Object.keys(searchParamsObj).length > 0;
  const hasHighlights = currentListings.some((l) => Boolean((l as any).aiHighlight));

  // Opt-in AI Match Highlights (prevents burning serverless CPU & Gemini quota on every filter click)
  const handleGenerateHighlights = async () => {
    if (isEnriching || currentListings.length === 0) return;
    setIsEnriching(true);
    try {
      const result = await getAIEnrichmentAction(currentListings, searchParamsObj as Record<string, string>);
      if (result.success && result.data) {
        setCurrentListings(result.data);
      }
    } catch (err) {
      console.error("Failed to enrich listings:", err);
    } finally {
      setIsEnriching(false);
    }
  };

  return (
    <>
      {hasFilters && currentListings.length > 0 && !hasHighlights && (
        <div className="main-container pt-2 flex justify-end">
          <button
            type="button"
            onClick={handleGenerateHighlights}
            disabled={isEnriching}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-xs font-bold bg-primary/10 hover:bg-primary/20 text-primary dark:text-emerald-300 border border-primary/20 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {isEnriching ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Generating AI Match Highlights...</span>
              </>
            ) : (
              <>
                <Sparkles className="w-3.5 h-3.5" />
                <span>Generate AI Match Highlights</span>
              </>
            )}
          </button>
        </div>
      )}

      <motion.section
        className="main-container pt-4 md:pt-6 grid grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6 gap-4 lg:gap-8 xl:gap-6"
        variants={staggerContainer}
        initial="hidden"
        animate="show"
      >
        {currentListings.map((listing, index) => {
          const hasFavorited = favorites.includes(listing.id);
          return (
            <motion.div key={listing.id} variants={staggerItem}>
              <ListingCard
                data={listing}
                hasFavorited={hasFavorited}
                priority={index < 4}
                aiHighlight={(listing as any).aiHighlight ?? undefined}
              />
            </motion.div>
          );
        })}
        {nextCursor ? (
          <div className="contents">
            <Suspense fallback={null}>
              <LoadMore
                nextCursor={nextCursor}
                fnArgs={searchParamsObj}
                queryKey={["listings", searchParamsObj]}
                favorites={favorites}
              />
            </Suspense>
          </div>
        ) : null}
      </motion.section>
    </>
  );
}
