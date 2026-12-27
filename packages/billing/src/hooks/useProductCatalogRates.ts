'use client';

import { useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { SessionContext } from 'next-auth/react';
import {
  getProductCatalogRateRevision,
  getServiceCatalogCostInfo,
  getServiceCatalogRatesForCurrency,
} from '@alga-psa/billing/actions/serviceActions';
import { useActionPolling } from '@alga-psa/ui/hooks/useActionPolling';
import { subscribeToCatalogRateChanges } from '@alga-psa/ui/lib/catalogRateNotifications';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

export interface ProductCatalogRates {
  currency_rate: number | null;
  default_rate: number | null;
  cost: number | null;
  cost_currency: string | null;
}

interface CacheEntry extends ProductCatalogRates {
  complete: boolean;
}

// Browser hints cover interactive saves. A shared, visible-tab revision probe
// covers server jobs, API writes and missed hints without reloading unchanged prices.
const REVISION_INTERVAL_MS = 30_000;
type Revision = { tenant: string; userId: string; revision: string; canViewCost: boolean };

class CatalogRateCache {
  readonly entries = new Map<string, Map<string, CacheEntry>>();
  readonly listeners = new Map<symbol, () => void>();
  private readonly requests = new Map<string, Promise<void>>();
  private revisionRead?: Promise<Revision>;
  private observed?: Revision;
  private lastProbe = -Infinity;
  private revisionUnavailable = false;
  private unsubscribe?: () => void;
  generation = 0;
  private version = 0;
  private costAuthorizationEpoch = 0;
  visible = false;
  canViewCost = false;

  constructor(readonly key: string, readonly tenant: string, private readonly userId: string) {}

  snapshot = () => this.version;

  private publish() {
    this.version++;
    for (const listener of this.listeners.values()) listener();
  }

  private onVisibility = () => {
    this.visible = document.visibilityState === 'visible';
    this.publish();
    if (this.visible) void this.probe(true);
  };

  private onFocus = () => {
    if (document.visibilityState === 'visible') void this.probe(true);
  };

  subscribe(token: symbol, listener: () => void) {
    if (this.listeners.size === 0) {
      this.visible = document.visibilityState === 'visible';
      this.unsubscribe = subscribeToCatalogRateChanges(({ tenant, serviceId }) => {
        if (tenant !== this.tenant) return;
        this.revisionUnavailable = false;
        this.invalidate(serviceId);
      });
      window.addEventListener('focus', this.onFocus);
      document.addEventListener('visibilitychange', this.onVisibility);
    }
    this.listeners.set(token, listener);
    this.publish();
    return () => {
      this.listeners.delete(token);
      if (this.listeners.size === 0) {
        this.unsubscribe?.();
        window.removeEventListener('focus', this.onFocus);
        document.removeEventListener('visibilitychange', this.onVisibility);
        // Saves can go unobserved while no pricing surface is subscribed.
        // Reopening starts with a fresh revision read and empty prices.
        this.visible = false;
        this.observed = undefined;
        this.lastProbe = -Infinity;
        this.revisionUnavailable = false;
        this.requests.clear();
        this.invalidate();
        return;
      }
      this.publish();
    };
  }

  private invalidate(serviceId?: string) {
    this.generation++;
    // A new generation must start a new revision read as well as a new price
    // request. An earlier response may have started before the commit.
    this.revisionRead = undefined;
    if (serviceId) {
      for (const entries of this.entries.values()) entries.delete(serviceId);
    } else {
      this.entries.clear();
      this.canViewCost = false;
    }
    this.publish();
  }

  private readRevision(): Promise<Revision> {
    if (this.revisionRead) return this.revisionRead;
    const request = getProductCatalogRateRevision().then((result) => {
      if (!result || isActionMessageError(result) || isActionPermissionError(result)
        || result.tenant !== this.tenant || result.userId !== this.userId) {
        throw new Error('Catalog revision is unavailable');
      }
      return result;
    }).finally(() => {
      if (this.revisionRead === request) this.revisionRead = undefined;
    });
    this.revisionRead = request;
    return request;
  }

  private observe(revision: Revision) {
    const previous = this.observed;
    this.observed = revision;
    if (previous && (previous.revision !== revision.revision || previous.canViewCost !== revision.canViewCost)) {
      this.invalidate();
    }
  }

  async probe(force = false) {
    const now = Date.now();
    if (!this.listeners.size || !this.visible || (!force && now - this.lastProbe < REVISION_INTERVAL_MS)) return;
    const generation = this.generation;
    this.lastProbe = now;
    try {
      const revision = await this.readRevision();
      if (generation !== this.generation) return;
      this.revisionUnavailable = false;
      this.observe(revision);
      // Refresh incomplete batches after a normal probe, including a failed
      // lookup at the same revision. Successes remain reusable.
      this.retryIncomplete();
    } catch {
      if (generation !== this.generation) return;
      // The caller's authorization or revision could not be confirmed.
      // Clear cached values and retry on the next normal trigger.
      this.lastProbe = -Infinity;
      this.revisionUnavailable = true;
      if (this.entries.size > 0 || this.canViewCost) this.invalidate();
    }
  }

  private retryIncomplete() {
    this.retryVersion++;
    this.publish();
  }

  retryVersion = 0;

  private entriesFor(currency: string) {
    let entries = this.entries.get(currency);
    if (!entries) {
      entries = new Map();
      this.entries.set(currency, entries);
    }
    return entries;
  }

  prime(currency: string, serviceId: string, stamp: string,
    rates: Pick<ProductCatalogRates, 'currency_rate' | 'default_rate'>) {
    if (!this.listeners.size || this.revisionUnavailable) return;
    if (stamp !== this.pickerStamp(currency) || this.entries.get(currency)?.get(serviceId)?.complete) return;
    if (rates.currency_rate == null || rates.currency_rate <= 0) return;
    this.entriesFor(currency).set(serviceId, { ...rates, cost: null, cost_currency: null, complete: false });
    this.publish();
  }

  pickerStamp(currency: string) {
    return JSON.stringify([this.key, currency, this.generation]);
  }

  load(currency: string, ids: string[]) {
    if (!this.listeners.size || this.revisionUnavailable) return;
    const missing = ids.filter((id) => !this.entries.get(currency)?.get(id)?.complete);
    if (missing.length === 0) return;
    const generation = this.generation;
    const key = JSON.stringify([generation, currency, missing]);
    if (this.requests.has(key)) return;
    const request = this.fetchRates(currency, missing, generation).catch(() => {
      // Leave incomplete entries retryable on the next mount, focus or probe.
    }).finally(() => {
      if (this.requests.get(key) === request) this.requests.delete(key);
      if (generation === this.generation) this.publish();
    });
    this.requests.set(key, request);
    this.publish();
  }

  private async fetchRates(currency: string, ids: string[], generation: number) {
    const before = await this.readRevision();
    if (generation !== this.generation) return;
    this.observe(before);
    if (generation !== this.generation) return;
    const costAuthorizationEpoch = this.costAuthorizationEpoch;
    const [rates, costInfo] = await Promise.allSettled([
      getServiceCatalogRatesForCurrency(ids, currency),
      getServiceCatalogCostInfo(ids),
    ]);
    if (generation !== this.generation) return;
    // Use a new read begun after both lookups settled. A poll or another batch
    // may have started its revision read while the lookups were still running.
    await this.revisionRead?.catch(() => undefined);
    if (generation !== this.generation) return;
    const after = await this.readRevision();
    if (generation !== this.generation) return;
    this.observe(after);
    if (generation !== this.generation) return;

    const rateMap = rates.status === 'fulfilled' ? rates.value : undefined;
    const info = costInfo.status === 'fulfilled' ? costInfo.value : undefined;
    const authorizedInfo = info && !isActionMessageError(info) && !isActionPermissionError(info) ? info : undefined;
    const costAllowed = before.canViewCost && after.canViewCost && authorizedInfo?.canViewCost === true;
    if (!costAllowed) this.costAuthorizationEpoch++;
    const canViewCost = costAllowed && costAuthorizationEpoch === this.costAuthorizationEpoch;
    if (!costAllowed && this.canViewCost) {
      for (const entries of this.entries.values()) {
        for (const [id, entry] of entries) {
          entries.set(id, { ...entry, cost: null, cost_currency: null, complete: false });
        }
      }
    }
    if (!costAllowed || canViewCost) this.canViewCost = canViewCost;
    if (!rateMap || isActionMessageError(rateMap) || isActionPermissionError(rateMap)) return;
    const entries = this.entriesFor(currency);
    for (const id of ids) {
      if (!Object.hasOwn(rateMap, id)) continue;
      if (rateMap[id] == null && !authorizedInfo) continue;
      const extra = authorizedInfo?.items[id];
      entries.set(id, {
        currency_rate: rateMap[id] ?? null,
        default_rate: extra?.default_rate ?? null,
        cost: canViewCost ? extra?.cost ?? null : null,
        cost_currency: canViewCost ? extra?.cost_currency ?? null : null,
        complete: Boolean(authorizedInfo) && (!costAllowed || canViewCost),
      });
    }
  }

  get isLoading() {
    const prefix = `[${this.generation},`;
    return [...this.requests.keys()].some((key) => key.startsWith(prefix));
  }
}

const caches = new Map<string, CatalogRateCache>();
const emptySnapshot = () => 0;

/** Test seam. */
export function resetProductCatalogRatesCache(): void {
  caches.clear();
}

export function useProductCatalogRates(
  currencyCode: string | null | undefined,
  productIds: ReadonlyArray<string | null | undefined>,
) {
  const auth = useContext(SessionContext);
  const session = auth?.data;
  const tenant = session?.user?.tenant;
  const userId = session?.user?.id;
  const sessionId = session?.session_id;
  const identity = auth?.status === 'authenticated' && tenant && userId && sessionId
    ? JSON.stringify([tenant, userId, sessionId]) : null;
  const cache = useMemo(() => {
    if (typeof window === 'undefined' || !identity || !tenant || !userId) return;
    let scope = caches.get(identity);
    if (!scope) {
      scope = new CatalogRateCache(identity, tenant, userId);
      caches.set(identity, scope);
    }
    return scope;
  }, [identity, tenant, userId]);

  const [token] = useState(() => Symbol());
  const activeCache = currencyCode ? cache : undefined;
  const subscribe = useMemo(() => activeCache
    ? (listener: () => void) => activeCache.subscribe(token, listener)
    : () => () => {}, [activeCache, token]);
  const version = useSyncExternalStore(subscribe, activeCache?.snapshot ?? emptySnapshot, emptySnapshot);
  const ownsPoll = activeCache?.listeners.keys().next().value === token;
  useActionPolling(() => activeCache?.probe(), {
    enabled: Boolean(ownsPoll && activeCache?.visible),
    intervalMs: REVISION_INTERVAL_MS,
    runImmediately: false,
  });

  const idsKey = Array.from(new Set(productIds.filter((id): id is string => Boolean(id)))).sort().join(',');
  const generation = activeCache?.generation;
  const retryVersion = activeCache?.retryVersion;
  useEffect(() => {
    void activeCache?.probe(true);
  }, [activeCache]);

  useEffect(() => {
    if (activeCache && currencyCode && idsKey) activeCache.load(currencyCode, idsKey.split(','));
  }, [activeCache, currencyCode, idsKey, generation, retryVersion]);

  const rates = useMemo(() => {
    const entries = currencyCode ? activeCache?.entries.get(currencyCode) : undefined;
    const out: Record<string, ProductCatalogRates | undefined> = {};
    for (const id of idsKey.split(',')) {
      const entry = entries?.get(id);
      if (entry) out[id] = entry;
    }
    return out;
  }, [activeCache, currencyCode, idsKey, version]);

  return {
    rates,
    canViewCost: activeCache?.canViewCost ?? false,
    isLoading: activeCache?.isLoading ?? false,
    pickerStamp: currencyCode ? activeCache?.pickerStamp(currencyCode) : undefined,
    prime: (serviceId: string, stamp: string | undefined, value: Pick<ProductCatalogRates, 'currency_rate' | 'default_rate'>) => {
      if (currencyCode && stamp) activeCache?.prime(currencyCode, serviceId, stamp, value);
    },
  };
}
