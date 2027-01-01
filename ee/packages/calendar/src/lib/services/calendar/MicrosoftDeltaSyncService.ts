/**
 * Microsoft calendar delta sync. Two provider-level operations share one
 * fetch-and-persist step:
 *
 * - `syncProviderDelta` pulls the changes Graph has recorded since the stored
 *   `deltaLink` and applies them to the schedule (the webhook processor's path).
 * - `resetDeltaBaseline` fetches a fresh delta, discards what it returns and
 *   stores the new `deltaLink`, so sync starts from "now". The maintenance
 *   service runs it when it recreates a dead subscription: changes made while
 *   the subscription was dead are deliberately not imported.
 *
 * Applying a change is idempotent: CalendarSyncService maps an external event id
 * to one schedule entry, so two paths that see the same change converge.
 */

import { runWithTenant } from '@alga-psa/db';
import type { CalendarProviderConfig } from '@alga-psa/types';
import { CalendarProviderService } from './CalendarProviderService';
import { CalendarSyncService } from './CalendarSyncService';
import { MicrosoftCalendarAdapter } from './providers/MicrosoftCalendarAdapter';
import type { CalendarEventChange } from './providers/base/BaseCalendarAdapter';

export interface MicrosoftDeltaSyncResult {
  /** Changes applied successfully. */
  success: number;
  /** Changes that could not be applied after retries. */
  failed: number;
}

export interface MicrosoftDeltaBaselineResult {
  /** Changes Graph returned for the initial window that were discarded, not applied. */
  itemsSkipped: number;
}

export interface MicrosoftDeltaSyncOptions {
  /**
   * Changes already known from elsewhere (webhook notifications). Merged with
   * the delta result and de-duplicated by `id:changeType`.
   */
  additionalChanges?: CalendarEventChange[];
}

export async function executeWithRetry<T>(
  fn: () => Promise<T>,
  label: string,
  attempts: number = 3
): Promise<T> {
  let lastError: any;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      console.warn(`[CalendarWebhookProcessor] ${label} failed`, {
        attempt,
        attempts,
        error: error instanceof Error ? error.message : error
      });
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 250));
      }
    }
  }
  throw lastError;
}

export type MicrosoftAdapterFactory = (provider: CalendarProviderConfig) => Promise<MicrosoftCalendarAdapter> | MicrosoftCalendarAdapter;

export class MicrosoftDeltaSyncService {
  constructor(
    private readonly syncService: CalendarSyncService = new CalendarSyncService(),
    private readonly providerService: CalendarProviderService = new CalendarProviderService(),
    private readonly createAdapter: MicrosoftAdapterFactory = (provider) => new MicrosoftCalendarAdapter(provider)
  ) {}

  /**
   * The shared step: fetch from `startLink` (the initial window when undefined),
   * resetting and refetching when Graph rejects the link, then persist the
   * resulting deltaLink. Returns the changes without applying them.
   *
   * Throws when Graph cannot be reached or the token is unusable.
   */
  private async fetchAndStoreDelta(
    adapter: MicrosoftCalendarAdapter,
    provider: CalendarProviderConfig,
    startLink: string | undefined
  ): Promise<{ changes: CalendarEventChange[]; deltaLink?: string }> {
    let deltaResult = await adapter.fetchDeltaChanges(startLink);

    if (deltaResult.resetRequired) {
      console.warn('[CalendarWebhookProcessor] Microsoft delta link invalid, resetting', {
        providerId: provider.id
      });

      await this.providerService.updateProvider(provider.id, provider.tenant, {
        vendorConfig: { deltaLink: null }
      });
      deltaResult = await adapter.fetchDeltaChanges(undefined);
    }

    if (deltaResult.deltaLink && deltaResult.deltaLink !== startLink) {
      await this.providerService.updateProvider(provider.id, provider.tenant, {
        vendorConfig: { deltaLink: deltaResult.deltaLink }
      });
    }

    return { changes: deltaResult.changes, deltaLink: deltaResult.deltaLink };
  }

  /**
   * Discard the backlog: fetch a fresh delta from the initial window, drop the
   * changes it returns and store its deltaLink. Nothing is written to the
   * schedule. Throws, leaving the old state in place, if Graph cannot be
   * reached, the token is unusable, or Graph returns no deltaLink (a stale link
   * must never survive a successful reset).
   */
  async resetDeltaBaseline(provider: CalendarProviderConfig): Promise<MicrosoftDeltaBaselineResult> {
    return runWithTenant(provider.tenant, async () => {
      const adapter = await this.createAdapter(provider);
      await adapter.connect();

      const { changes, deltaLink } = await this.fetchAndStoreDelta(adapter, provider, undefined);
      if (!deltaLink) {
        throw new Error('Microsoft Graph returned no deltaLink for the baseline fetch');
      }
      return { itemsSkipped: changes.length };
    });
  }

  /**
   * Fetch from the stored deltaLink (resetting and refetching when Graph
   * rejects it), persist the new deltaLink, then apply every change.
   *
   * Throws when Graph cannot be reached or the token is unusable; per-change
   * failures are counted, not thrown.
   */
  async syncProviderDelta(
    provider: CalendarProviderConfig,
    options: MicrosoftDeltaSyncOptions = {}
  ): Promise<MicrosoftDeltaSyncResult> {
    return runWithTenant(provider.tenant, async () => {
      const adapter = await this.createAdapter(provider);
      await adapter.connect();

      const deltaResult = await this.fetchAndStoreDelta(
        adapter,
        provider,
        provider.provider_config?.deltaLink || undefined
      );

      const queuedChanges: CalendarEventChange[] = [];
      const seen = new Set<string>();
      for (const change of [...deltaResult.changes, ...(options.additionalChanges ?? [])]) {
        const key = `${change.id}:${change.changeType}`;
        if (!seen.has(key)) {
          queuedChanges.push(change);
          seen.add(key);
        }
      }

      let success = 0;
      let failed = 0;

      for (const change of queuedChanges) {
        if (change.changeType === 'deleted') {
          try {
            // @removed on an occurrence id must become an exception on the
            // series master, not a delete of the whole series. Graph sends
            // nothing but the opaque id, so the resolver falls back to the
            // occurrence index recorded when that occurrence was synced.
            await executeWithRetry(async () => {
              const result = await this.syncService.handleInboundExternalDelete(change.id, provider.id, {
                recurringEventId: change.recurringEventId,
                originalStart: change.originalStart,
                adapter
              });
              if (!result.success) {
                throw new Error(result.error || 'Failed to delete schedule entry');
              }
              return result;
            }, `microsoft-delete-${change.id}`);

            success++;
          } catch (error: any) {
            failed++;
            console.error(`❌ Failed to process Microsoft deletion for event ${change.id}:`, error?.message || error);
          }
        } else {
          try {
            await executeWithRetry(async () => {
              const result = await this.syncService.syncExternalEventToSchedule(change.id, provider.id);
              if (!result.success) {
                throw new Error(result.error || 'Failed to sync schedule entry');
              }
              return result;
            }, `microsoft-sync-${change.id}`);

            success++;
          } catch (error: any) {
            failed++;
            console.error(`❌ Failed to sync Microsoft event ${change.id}:`, error?.message || error);
          }
        }
      }

      return { success, failed };
    });
  }
}
