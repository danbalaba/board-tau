import { useQuery, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { useEffect } from 'react';
import { getCachedColleges, getSyncColleges } from '@/lib/landlordTaxonomyCache';

export interface College {
  id: string;
  code: string;
  name: string;
  latitude: number;
  longitude: number;
  logoUrl?: string;
}

export function useColleges(options?: { includeDisabled?: boolean }) {
  const queryClient = useQueryClient();
  const includeDisabled = options?.includeDisabled ?? false;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleUpdate = () => {
      queryClient.invalidateQueries({ queryKey: ['colleges'] });
    };
    window.addEventListener('landlord_taxonomy_updated', handleUpdate);
    return () => window.removeEventListener('landlord_taxonomy_updated', handleUpdate);
  }, [queryClient]);

  return useQuery<College[]>({
    queryKey: ['colleges', { includeDisabled }],
    queryFn: async () => {
      if (includeDisabled) {
        const { data } = await axios.get<College[]>('/api/colleges?includeDisabled=true');
        return data || [];
      }
      return (await getCachedColleges(false)) as College[];
    },
    initialData: () => {
      if (includeDisabled) return undefined;
      const sync = getSyncColleges();
      return sync && sync.length > 0 ? (sync as College[]) : undefined;
    },
    staleTime: 1000 * 60 * 15, // 15 min
    gcTime: 1000 * 60 * 60, // 1 hour
    refetchOnWindowFocus: false,
    refetchOnMount: false,
  });
}
