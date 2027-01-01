'use client';


import { useState, useCallback, useRef, useEffect } from 'react';
import { Activity, ActivityFilters, ActivityResponse, ActivityType } from '@alga-psa/types';
import { fetchActivities } from '../actions/activityServerActions';
import { useActivitiesCacheContext } from './ActivitiesCacheProvider';

type CacheKey = string;

interface CacheEntry {
  activities: Activity[];
  totalCount: number;
  scheduleContinuation?: string | null;
  adHocContinuation?: string | null;
  scheduleRangeStart?: string;
  scheduleRangeEnd?: string;
  scheduleHasMore?: boolean;
  adHocHasMore?: boolean;
  scheduleSourceComplete?: boolean;
  adHocSourceComplete?: boolean;
  timestamp: number;
  expiresAt: number;
}

const CACHE_TTL = {
  DEFAULT: 5 * 60 * 1000,
  DRAWER: 10 * 60 * 1000,
  SMALL_DATASET: 15 * 60 * 1000,
};
const CACHE_SIZE_LIMIT = 50;

// LEVERAGE: pattern query-cache — hand-rolled TTL cache; the same shape as MyActivityGroupsProvider's store and the shared SWR reference-list layer (@alga-psa/ui/lib/referenceData). Candidate to move onto that layer.
export function useActivitiesCache() {
  // Shared cache when an ActivitiesCacheProvider is mounted; otherwise a private per-hook
  // cache (the previous behaviour), so the hook never throws without a provider.
  const sharedContext = useActivitiesCacheContext();
  const privateCache = useRef<Map<CacheKey, CacheEntry>>(new Map());
  const cache = sharedContext?.cache ?? privateCache;
  const [cacheHits, setCacheHits] = useState(0);
  const [cacheMisses, setCacheMisses] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [isInitialLoad, setIsInitialLoad] = useState(true);

  useEffect(() => {
    const interval = setInterval(() => {
      const now = Date.now();
      let expired = 0;

      cache.current.forEach((entry, key) => {
        if (entry.expiresAt < now) {
          cache.current.delete(key);
          expired++;
        }
      });

      if (expired > 0) {
        console.log(`Cleaned up ${expired} expired cache entries`);
      }
    }, 60000);

    return () => clearInterval(interval);
  }, []);

  const generateCacheKey = useCallback((filters: ActivityFilters, page: number, pageSize: number): CacheKey => {
    const filterKeys = Object.keys(filters).sort();
    const filterString = filterKeys
      .map((key) => {
        const value = filters[key as keyof ActivityFilters];
        if (Array.isArray(value)) {
          return `${key}:${[...value].sort().join(',')}`;
        }
        return `${key}:${value}`;
      })
      .join('|');

    return `${filterString}|page:${page}|size:${pageSize}`;
  }, []);

  const getActivities = useCallback(
    async (filters: ActivityFilters, page: number, pageSize: number): Promise<ActivityResponse> => {
      const cacheKey = generateCacheKey(filters, page, pageSize);
      const now = Date.now();
      // Project task authorization can change independently of this client cache's TTL.
      // Always ask the shared server boundary to reapply the reader's current decision.
      const needsCurrentProjectAuthorization = !filters.types?.length || filters.types.includes(ActivityType.PROJECT_TASK);

      if (!isInitialLoad) {
        setIsLoading(true);
      }

      try {
        if (!needsCurrentProjectAuthorization && cache.current.has(cacheKey)) {
          const entry = cache.current.get(cacheKey)!;
          if (entry.expiresAt > now) {
            console.log('Cache hit for activities data');
            setCacheHits((prev) => prev + 1);
            await new Promise((resolve) => setTimeout(resolve, 10));

            return {
              activities: entry.activities,
              totalCount: entry.totalCount,
              pageCount: Math.ceil(entry.totalCount / pageSize),
              pageSize,
              pageNumber: page,
              scheduleContinuation: entry.scheduleContinuation,
              adHocContinuation: entry.adHocContinuation,
              scheduleRangeStart: entry.scheduleRangeStart,
              scheduleRangeEnd: entry.scheduleRangeEnd,
              scheduleHasMore: entry.scheduleHasMore,
              adHocHasMore: entry.adHocHasMore,
              scheduleSourceComplete: entry.scheduleSourceComplete,
              adHocSourceComplete: entry.adHocSourceComplete,
            };
          }
        }

        console.log('Cache miss for activities data, fetching from server');
        setCacheMisses((prev) => prev + 1);

        const effectiveFilters: ActivityFilters = {
          ...filters,
          types:
            filters.types && filters.types.length > 0
              ? filters.types
              : Object.values(ActivityType).filter((type) => type !== ActivityType.WORKFLOW_TASK),
        };

        const result = await fetchActivities(effectiveFilters, page, pageSize);

        let cacheTtl = CACHE_TTL.DEFAULT;
        if (pageSize <= 5) {
          cacheTtl = CACHE_TTL.SMALL_DATASET;
        } else if (filters.types && filters.types.length === 1) {
          cacheTtl = CACHE_TTL.DRAWER;
        }

        if (!needsCurrentProjectAuthorization) {
          cache.current.set(cacheKey, {
            activities: result.activities,
            totalCount: result.totalCount,
            scheduleContinuation: result.scheduleContinuation,
            adHocContinuation: result.adHocContinuation,
            scheduleRangeStart: result.scheduleRangeStart,
            scheduleRangeEnd: result.scheduleRangeEnd,
            scheduleHasMore: result.scheduleHasMore,
            adHocHasMore: result.adHocHasMore,
            scheduleSourceComplete: result.scheduleSourceComplete,
            adHocSourceComplete: result.adHocSourceComplete,
            timestamp: now,
            expiresAt: now + cacheTtl,
          });
        }

        if (cache.current.size > CACHE_SIZE_LIMIT) {
          const entries = Array.from(cache.current.entries());
          entries.sort((a, b) => a[1].timestamp - b[1].timestamp);
          const toRemove = entries.slice(0, entries.length - CACHE_SIZE_LIMIT);
          toRemove.forEach(([key]) => cache.current.delete(key));
          console.log(`Removed ${toRemove.length} oldest cache entries`);
        }

        return result;
      } finally {
        // Clear on hit, miss, or error: a remounted consumer's first fetch is a cache hit
        // against the shared cache, and a failure should surface empty/error state, not a
        // permanent skeleton. Stays per hook instance.
        if (isInitialLoad) {
          setIsInitialLoad(false);
        }
        setIsLoading(false);
      }
    },
    [generateCacheKey, isInitialLoad]
  );

  const clearCache = useCallback(() => {
    cache.current.clear();
    setCacheHits(0);
    setCacheMisses(0);
  }, []);

  const invalidateCache = useCallback((pattern?: string) => {
    if (!pattern) {
      clearCache();
      return;
    }
    cache.current.forEach((_, key) => {
      if (key.includes(pattern)) {
        cache.current.delete(key);
      }
    });
  }, [clearCache]);

  const getCacheStats = useCallback(() => ({
    size: cache.current.size,
    cacheHits,
    cacheMisses,
    hitRate: cacheHits + cacheMisses > 0 ? cacheHits / (cacheHits + cacheMisses) : 0,
  }), [cacheHits, cacheMisses]);

  return {
    getActivities,
    clearCache,
    invalidateCache,
    getCacheStats,
    cacheHits,
    cacheMisses,
    isLoading,
    isInitialLoad,
  };
}
