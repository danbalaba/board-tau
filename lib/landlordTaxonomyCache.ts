import axios from 'axios';
import { getActiveAttributes, getActiveSubGroups } from '@/services/taxonomy';

interface LandlordTaxonomyCache {
  propertyTypes: any[] | null;
  attributes: any[] | null;
  subGroups: any[] | null;
  colleges: any[] | null;
  roomTypesByPropertyTypeId: Record<string, any[]>;
  timestamp: number;
}

const STORAGE_KEYS = {
  PROPERTY_TYPES: 'bt_cache_property_types',
  ATTRIBUTES: 'bt_cache_attributes',
  SUB_GROUPS: 'bt_cache_sub_groups',
  COLLEGES: 'bt_cache_colleges',
  ROOM_TYPES: 'bt_cache_room_types',
  TIMESTAMP: 'bt_cache_timestamp',
};

// 1 hour client cache TTL
const CACHE_TTL_MS = 60 * 60 * 1000;

function safeGetStorage<T>(key: string): T | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function safeSetStorage(key: string, value: any): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function safeRemoveStorage(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(key);
  } catch {}
}

const taxonomyCache: LandlordTaxonomyCache = {
  propertyTypes: safeGetStorage<any[]>(STORAGE_KEYS.PROPERTY_TYPES),
  attributes: safeGetStorage<any[]>(STORAGE_KEYS.ATTRIBUTES),
  subGroups: safeGetStorage<any[]>(STORAGE_KEYS.SUB_GROUPS),
  colleges: safeGetStorage<any[]>(STORAGE_KEYS.COLLEGES),
  roomTypesByPropertyTypeId: safeGetStorage<Record<string, any[]>>(STORAGE_KEYS.ROOM_TYPES) || {},
  timestamp: safeGetStorage<number>(STORAGE_KEYS.TIMESTAMP) || 0,
};

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key && event.key.startsWith('bt_cache_')) {
      taxonomyCache.propertyTypes = safeGetStorage<any[]>(STORAGE_KEYS.PROPERTY_TYPES);
      taxonomyCache.attributes = safeGetStorage<any[]>(STORAGE_KEYS.ATTRIBUTES);
      taxonomyCache.subGroups = safeGetStorage<any[]>(STORAGE_KEYS.SUB_GROUPS);
      taxonomyCache.colleges = safeGetStorage<any[]>(STORAGE_KEYS.COLLEGES);
      taxonomyCache.roomTypesByPropertyTypeId = safeGetStorage<Record<string, any[]>>(STORAGE_KEYS.ROOM_TYPES) || {};
      taxonomyCache.timestamp = safeGetStorage<number>(STORAGE_KEYS.TIMESTAMP) || 0;
      notifyTaxonomyUpdated({ storageEvent: true, key: event.key });
    }
  });
}

/**
 * 🏢 Synchronously returns cached property types (from memory or localStorage).
 */
export function getSyncPropertyTypes() {
  if (!taxonomyCache.propertyTypes) {
    taxonomyCache.propertyTypes = safeGetStorage<any[]>(STORAGE_KEYS.PROPERTY_TYPES);
  }
  return taxonomyCache.propertyTypes;
}

/**
 * ⚡ Synchronously returns cached dynamic attributes (from memory or localStorage).
 */
export function getSyncAttributes() {
  if (!taxonomyCache.attributes) {
    taxonomyCache.attributes = safeGetStorage<any[]>(STORAGE_KEYS.ATTRIBUTES);
  }
  return taxonomyCache.attributes;
}

/**
 * 🏷️ Synchronously returns cached attribute sub-groups (from memory or localStorage).
 */
export function getSyncSubGroups() {
  if (!taxonomyCache.subGroups) {
    taxonomyCache.subGroups = safeGetStorage<any[]>(STORAGE_KEYS.SUB_GROUPS);
  }
  return taxonomyCache.subGroups;
}

/**
 * 🎓 Synchronously returns cached campus colleges (from memory or localStorage).
 */
export function getSyncColleges() {
  if (!taxonomyCache.colleges) {
    taxonomyCache.colleges = safeGetStorage<any[]>(STORAGE_KEYS.COLLEGES);
  }
  return taxonomyCache.colleges;
}

const inFlightLandlordTaxonomy = new Map<string, Promise<any>>();

/**
 * 🏢 Fetches or retrieves cached property types.
 * Respects TTL & deduplicates concurrent fetches (no ?t= cache buster).
 */
export async function getCachedPropertyTypes(forceFresh = false) {
  const current = getSyncPropertyTypes();
  const isFresh = (Date.now() - taxonomyCache.timestamp) < CACHE_TTL_MS;

  if (!forceFresh && current && current.length > 0 && isFresh) {
    return current;
  }

  const fetchFresh = () => {
    const existing = inFlightLandlordTaxonomy.get('propertyTypes');
    if (existing) return existing;
    const req = axios
      .get('/api/property-types')
      .then((res) => {
        let types: any[] = [];
        if (Array.isArray(res.data) && res.data.length > 0) types = res.data;
        else if (res.data?.data && Array.isArray(res.data.data)) types = res.data.data;
        if (types.length > 0) {
          taxonomyCache.propertyTypes = types;
          taxonomyCache.timestamp = Date.now();
          safeSetStorage(STORAGE_KEYS.PROPERTY_TYPES, types);
          safeSetStorage(STORAGE_KEYS.TIMESTAMP, taxonomyCache.timestamp);
          return types;
        }
        return null;
      })
      .catch((err) => {
        console.warn("[LandlordTaxonomyCache] Failed fetching property types from API", err);
        return null;
      })
      .finally(() => {
        inFlightLandlordTaxonomy.delete('propertyTypes');
      });
    inFlightLandlordTaxonomy.set('propertyTypes', req);
    return req;
  };

  if (!forceFresh && current && current.length > 0) {
    void fetchFresh();
    return current;
  }

  const fresh = await fetchFresh();
  return fresh || current || null;
}

export function notifyTaxonomyUpdated(detail?: any) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('landlord_taxonomy_updated', { detail }));
  }
}

/**
 * ⚡ Fetches or retrieves cached dynamic attributes.
 * Enforces TTL + single-flight dedup (no cache-busting query params).
 */
export async function getCachedAttributes(forceFresh = false) {
  const current = getSyncAttributes();
  const isFresh = (Date.now() - taxonomyCache.timestamp) < CACHE_TTL_MS;

  if (!forceFresh && current && current.length > 0 && isFresh) {
    return current;
  }

  const revalidate = async () => {
    const existing = inFlightLandlordTaxonomy.get('attributes');
    if (existing) return existing;
    const req = axios
      .get('/api/admin/attributes')
      .then((res) => {
        const attrs = res.data?.data;
        if (Array.isArray(attrs) && attrs.length > 0) {
          const hasChanged = JSON.stringify(attrs) !== JSON.stringify(taxonomyCache.attributes);
          taxonomyCache.attributes = attrs;
          taxonomyCache.timestamp = Date.now();
          safeSetStorage(STORAGE_KEYS.ATTRIBUTES, attrs);
          safeSetStorage(STORAGE_KEYS.TIMESTAMP, taxonomyCache.timestamp);
          if (hasChanged) {
            notifyTaxonomyUpdated({ attributes: attrs });
          }
          return attrs;
        }
        return null;
      })
      .catch((err) => {
        console.warn("[LandlordTaxonomyCache] Background revalidation failed for attributes", err);
        return null;
      })
      .finally(() => {
        inFlightLandlordTaxonomy.delete('attributes');
      });
    inFlightLandlordTaxonomy.set('attributes', req);
    return req;
  };

  if (forceFresh) {
    const fresh = await revalidate();
    if (fresh) return fresh;
  } else if (current && current.length > 0) {
    void revalidate();
    return current;
  }

  const fresh = await revalidate();
  return fresh || current || [];
}

/**
 * 🏷️ Fetches or retrieves cached attribute sub-groups.
 * Enforces TTL + single-flight dedup (no cache-busting query params).
 */
export async function getCachedSubGroups(forceFresh = false) {
  const current = getSyncSubGroups();
  const isFresh = (Date.now() - taxonomyCache.timestamp) < CACHE_TTL_MS;

  if (!forceFresh && current && current.length > 0 && isFresh) {
    return current;
  }

  const revalidate = async () => {
    const existing = inFlightLandlordTaxonomy.get('subGroups');
    if (existing) return existing;
    const req = axios
      .get('/api/admin/sub-groups')
      .then((res) => {
        const sgs = res.data?.data;
        if (Array.isArray(sgs) && sgs.length > 0) {
          const hasChanged = JSON.stringify(sgs) !== JSON.stringify(taxonomyCache.subGroups);
          taxonomyCache.subGroups = sgs;
          taxonomyCache.timestamp = Date.now();
          safeSetStorage(STORAGE_KEYS.SUB_GROUPS, sgs);
          safeSetStorage(STORAGE_KEYS.TIMESTAMP, taxonomyCache.timestamp);
          if (hasChanged) {
            notifyTaxonomyUpdated({ subGroups: sgs });
          }
          return sgs;
        }
        return null;
      })
      .catch((err) => {
        console.warn("[LandlordTaxonomyCache] Background revalidation failed for subGroups", err);
        return null;
      })
      .finally(() => {
        inFlightLandlordTaxonomy.delete('subGroups');
      });
    inFlightLandlordTaxonomy.set('subGroups', req);
    return req;
  };

  if (forceFresh) {
    const fresh = await revalidate();
    if (fresh) return fresh;
  } else if (current && current.length > 0) {
    void revalidate();
    return current;
  }

  const fresh = await revalidate();
  return fresh || current || [];
}

/**
 * 🎓 Fetches or retrieves cached campus colleges.
 * Enforces TTL + single-flight dedup (no cache-busting query params).
 */
export async function getCachedColleges(forceFresh = false) {
  const current = getSyncColleges();
  const isFresh = (Date.now() - taxonomyCache.timestamp) < CACHE_TTL_MS;

  if (!forceFresh && current && current.length > 0 && isFresh) {
    return current;
  }

  const revalidate = async () => {
    const existing = inFlightLandlordTaxonomy.get('colleges');
    if (existing) return existing;
    const req = axios
      .get('/api/colleges')
      .then((res) => {
        if (Array.isArray(res.data)) {
          const hasChanged = JSON.stringify(res.data) !== JSON.stringify(taxonomyCache.colleges);
          taxonomyCache.colleges = res.data;
          taxonomyCache.timestamp = Date.now();
          safeSetStorage(STORAGE_KEYS.COLLEGES, res.data);
          safeSetStorage(STORAGE_KEYS.TIMESTAMP, taxonomyCache.timestamp);
          if (hasChanged) {
            notifyTaxonomyUpdated({ colleges: res.data });
          }
          return res.data;
        }
        return null;
      })
      .catch((err) => {
        console.warn("[LandlordTaxonomyCache] Background revalidation failed for colleges", err);
        return null;
      })
      .finally(() => {
        inFlightLandlordTaxonomy.delete('colleges');
      });
    inFlightLandlordTaxonomy.set('colleges', req);
    return req;
  };

  if (forceFresh) {
    const fresh = await revalidate();
    if (fresh) return fresh;
  } else if (current && current.length > 0) {
    void revalidate();
    return current;
  }

  const fresh = await revalidate();
  return fresh || current || [];
}

/**
 * 🎓 Clears ONLY the college taxonomy cache and notifies listeners.
 */
export function clearCollegesCache() {
  taxonomyCache.colleges = null;
  safeRemoveStorage(STORAGE_KEYS.COLLEGES);
  notifyTaxonomyUpdated({ collegesCleared: true });
}

/**
 * 🚪 Fetches or retrieves cached room types for a specific property type.
 * Ensures empty arrays [] are NOT treated as valid cached data, preventing cache poisoning.
 */
export async function getCachedRoomTypes(propertyTypeId?: string, forceFresh = false) {
  const cacheKey = propertyTypeId || 'ALL';
  const cached = taxonomyCache.roomTypesByPropertyTypeId[cacheKey];

  if (!forceFresh && cached && Array.isArray(cached) && cached.length > 0) {
    return cached;
  }

  try {
    const query = new URLSearchParams();
    if (propertyTypeId && propertyTypeId !== 'ALL') {
      query.set('propertyTypeId', propertyTypeId);
    }

    const qs = query.toString();
    const res = await axios.get(qs ? `/api/room-types?${qs}` : '/api/room-types');
    if (res.data?.data && Array.isArray(res.data.data)) {
      const options = res.data.data
        .filter((rt: any) => rt.isActive !== false)
        .map((rt: any) => ({
          id: rt.id,
          value: rt.id,
          name: rt.name,
          label: rt.name,
          code: rt.code || rt.id,
          icon: rt.icon || null,
          isFlatRate: rt.isFlatRate,
          bedSetups: rt.bedSetups || []
        }));

      // Only cache if we found actual room types (prevent poisoning cache with [])
      if (options.length > 0) {
        taxonomyCache.roomTypesByPropertyTypeId[cacheKey] = options;
        safeSetStorage(STORAGE_KEYS.ROOM_TYPES, taxonomyCache.roomTypesByPropertyTypeId);
      } else if (taxonomyCache.roomTypesByPropertyTypeId[cacheKey]) {
        // If server returned 0 results now, clear stale memory cache for this key
        delete taxonomyCache.roomTypesByPropertyTypeId[cacheKey];
        safeSetStorage(STORAGE_KEYS.ROOM_TYPES, taxonomyCache.roomTypesByPropertyTypeId);
      }
      return options;
    }
  } catch (err) {
    console.warn("[LandlordTaxonomyCache] Failed fetching room types", err);
  }
  return (cached && cached.length > 0) ? cached : [];
}

export function getSyncRoomTypes(propertyTypeId?: string) {
  const cacheKey = propertyTypeId || 'ALL';
  const cached = taxonomyCache.roomTypesByPropertyTypeId[cacheKey];
  return (cached && Array.isArray(cached) && cached.length > 0) ? cached : null;
}

/**
 * 🚪 Clears room types cache (optionally for a specific property type).
 */
export function clearRoomTypesCache(propertyTypeId?: string) {
  if (propertyTypeId) {
    delete taxonomyCache.roomTypesByPropertyTypeId[propertyTypeId];
  } else {
    taxonomyCache.roomTypesByPropertyTypeId = {};
  }
  safeSetStorage(STORAGE_KEYS.ROOM_TYPES, taxonomyCache.roomTypesByPropertyTypeId);
  notifyTaxonomyUpdated({ roomTypesCleared: true, propertyTypeId });
}

/**
 * 🧹 Clears the landlord taxonomy cache (e.g., when updating admin settings).
 */
export function clearLandlordTaxonomyCache() {
  taxonomyCache.propertyTypes = null;
  taxonomyCache.attributes = null;
  taxonomyCache.subGroups = null;
  taxonomyCache.colleges = null;
  taxonomyCache.roomTypesByPropertyTypeId = {};
  taxonomyCache.timestamp = 0;

  safeRemoveStorage(STORAGE_KEYS.PROPERTY_TYPES);
  safeRemoveStorage(STORAGE_KEYS.ATTRIBUTES);
  safeRemoveStorage(STORAGE_KEYS.SUB_GROUPS);
  safeRemoveStorage(STORAGE_KEYS.COLLEGES);
  safeRemoveStorage(STORAGE_KEYS.ROOM_TYPES);
  safeRemoveStorage(STORAGE_KEYS.TIMESTAMP);

  notifyTaxonomyUpdated({ cleared: true });
}

