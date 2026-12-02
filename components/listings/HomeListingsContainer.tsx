"use client";

import React, { useMemo } from "react";
import { useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { Listing } from "@prisma/client";
import ListingsGrid from "@/components/listings/ListingsGrid";
import EmptyState from "@/components/common/EmptyState";
import AIFallbackAlert from "@/components/listings/AIFallbackAlert";
import MapFloatingButton from "@/components/map/MapFloatingButton";
import { ListingSkeleton } from "@/components/listings/ListingCard";
import { useFavorites } from "@/hooks/use-favorites";

const SYSTEM_KEYS = new Set([
  "callbackUrl",
  "error",
  "login",
  "secure",
  "code",
  "state",
  "email",
  "verified",
  "auth",
]);

interface HomeListingsContainerProps {
  initialListings: Listing[];
  initialNextCursor?: string;
}

export default function HomeListingsContainer({
  initialListings,
  initialNextCursor,
}: HomeListingsContainerProps) {
  const searchParams = useSearchParams();
  const { favoriteIds } = useFavorites();

  const { searchParamsObj, filterQueryString, hasFilters } = useMemo(() => {
    const obj: Record<string, string> = {};
    const filteredParams = new URLSearchParams();

    searchParams.forEach((value, key) => {
      if (!SYSTEM_KEYS.has(key) && value !== "") {
        obj[key] = value;
        filteredParams.append(key, value);
      }
    });

    const qs = filteredParams.toString();
    return {
      searchParamsObj: obj,
      filterQueryString: qs,
      hasFilters: Object.keys(obj).length > 0,
    };
  }, [searchParams]);

  const { data: filteredResult, isLoading: isFilterLoading, isError: isFilterError } = useQuery<{
    listings: Listing[];
    nextCursor: string | null;
    relaxed?: boolean;
  }>({
    queryKey: ["home-filtered-listings", filterQueryString],
    queryFn: async () => {
      const res = await fetch(`/api/listings?${filterQueryString}`);
      if (!res.ok) {
        throw new Error("Failed to fetch filtered listings");
      }
      return res.json();
    },
    enabled: hasFilters,
    staleTime: 60 * 1000,
    gcTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const activeListings = hasFilters
    ? (filteredResult?.listings ?? [])
    : initialListings;
  const activeNextCursor = hasFilters
    ? (filteredResult?.nextCursor || undefined)
    : initialNextCursor;
  const isRelaxed = hasFilters ? Boolean(filteredResult?.relaxed) : false;

  if (hasFilters && isFilterLoading) {
    return (
      <section className="main-container pt-4 md:pt-6 grid grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6 gap-4 lg:gap-8 xl:gap-6">
        {Array.from({ length: 12 }).map((_, i) => (
          <ListingSkeleton key={i} />
        ))}
      </section>
    );
  }

  if (hasFilters && isFilterError) {
    return (
      <div className="min-h-[50vh] flex items-center justify-center">
        <EmptyState
          title="Error Loading Listings"
          subtitle="We're having trouble loading your filtered listings. Please try again."
          showReset={true}
        />
      </div>
    );
  }

  return (
    <>
      {!activeListings || activeListings.length === 0 ? (
        <div className="pb-32">
          <EmptyState
            title="No Listings found"
            subtitle="We couldn't find any properties matching your current filters."
            showReset={hasFilters}
          />
        </div>
      ) : (
        <>
          {isRelaxed && <AIFallbackAlert searchParams={searchParamsObj} />}

          <ListingsGrid
            listings={activeListings}
            nextCursor={activeNextCursor}
            favorites={favoriteIds}
            searchParamsObj={searchParamsObj}
          />
        </>
      )}

      <MapFloatingButton listings={activeListings || []} />
    </>
  );
}
