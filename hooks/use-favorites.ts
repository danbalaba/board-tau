"use client";

import { useQuery } from "@tanstack/react-query";
import { useSession } from "next-auth/react";

export const USER_FAVORITES_QUERY_KEY = ["user-favorite-ids"] as const;

export function useFavorites() {
  const session = useSession();
  const isAuthenticated = session?.status === "authenticated";
  const userId = (session?.data?.user as { id?: string } | undefined)?.id;

  const query = useQuery<string[]>({
    queryKey: [...USER_FAVORITES_QUERY_KEY, userId],
    queryFn: async () => {
      const res = await fetch("/api/user/favorites");
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data?.favoriteIds) ? data.favoriteIds : [];
    },
    enabled: isAuthenticated && Boolean(userId),
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
  });

  const favoriteIds = isAuthenticated ? (query.data ?? []) : [];

  return {
    favoriteIds,
    isAuthenticated,
    isLoading: query.isLoading,
    hasLoaded: isAuthenticated && query.isFetched,
  };
}
