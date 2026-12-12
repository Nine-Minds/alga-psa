'use server';

/**
 * Hudu tenant-wide sync server actions (EE-only).
 *
 * Config-screen triggers for the whole tenant: import every mapped client's
 * unmatched assets (+ refresh), refresh-only, and the opt-in daily auto-sync
 * toggle. All run the shared runHuduTenantSync engine and report an
 * RMM-style summary; the toggle persists settings.autoSync and converges the
 * recurring job schedule. Gating mirrors the per-client Hudu actions: EE tier +
 * `asset` create/update for the runs, `system_settings`
 * update for the toggle.
 *
 * The engine also runs the Phase 3 contact and KB phases, which write contacts,
 * documents and records inside Hudu — work every contact/KB action gates on
 * `system_settings` update. A caller holding only `asset` rights therefore gets
 * an asset-scoped run (see tenantRunOptions) rather than reaching the other two
 * phases through this door.
 */

import logger from '@alga-psa/core/logger';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { TIER_FEATURES } from '@alga-psa/types';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { createTenantKnex } from 'server/src/lib/db';
import { runHuduTenantSync } from '../../integrations/hudu/tenantSync';
import type { HuduTenantSyncSummary, RunHuduTenantSyncOptions } from '../../integrations/hudu/tenantSync';
import { mergeHuduSettings } from '../../integrations/hudu/huduIntegrationRepository';
import { huduActionErrorMessage } from './huduActionErrors';

export type HuduCadence = 'daily';

export interface HuduAutoSyncSettings {
  enabled: boolean;
  cadence: HuduCadence;
}

export type HuduTenantSyncActionResult =
  | { success: true; data: HuduTenantSyncSummary }
  | { success: false; error: string };

interface HuduResourcePermission {
  resource: 'asset' | 'system_settings';
  action: 'create' | 'update';
}

function withHuduAccess<TArgs extends unknown[], TResult>(
  perm: HuduResourcePermission,
  handler: (user: IUserWithRoles, context: { tenant: string }, ...args: TArgs) => Promise<TResult>
) {
  return withAuth(async (user, context, ...args: TArgs): Promise<TResult> => {
    if (user.user_type === 'client') {
      throw new Error('Forbidden');
    }

    const allowed = await hasPermission(user, perm.resource, perm.action);
    if (!allowed) {
      throw new Error(`Forbidden: insufficient permissions (${perm.action})`);
    }

    await assertTierAccess(TIER_FEATURES.INTEGRATIONS);

    return handler(user, context as { tenant: string }, ...args);
  });
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What this caller's run is allowed to cover.
 *
 * These two buttons are `asset`-gated, but the engine behind them also runs the
 * contact and KB phases — which create contacts, create documents and write
 * people/articles into Hudu. Every action that configures or triggers those
 * phases demands `system_settings` update, so a caller without it gets the
 * asset phase only. An admin who holds it passes no phase scope at all, which
 * leaves the full-run path (and its stored summary) exactly as it was.
 */
async function tenantRunOptions(
  user: IUserWithRoles,
  importNew: boolean
): Promise<RunHuduTenantSyncOptions> {
  const options: RunHuduTenantSyncOptions = { importNew, actorUserId: user.user_id };
  if (!(await hasPermission(user, 'system_settings', 'update'))) {
    options.phases = { assets: true, contacts: false, kb: false };
  }
  return options;
}

/** Import every mapped client's unmatched Hudu assets, then refresh existing. */
export const importAllHuduClients = withHuduAccess(
  { resource: 'asset', action: 'create' },
  async (user, { tenant }): Promise<HuduTenantSyncActionResult> => {
    try {
      const summary = await runHuduTenantSync(tenant, await tenantRunOptions(user, true));
      return { success: true, data: summary };
    } catch (error) {
      logger.error('[HuduTenantSyncActions] importAllHuduClients failed', { tenant, error: toErrorMessage(error) });
      return { success: false, error: huduActionErrorMessage(error, 'Unable to import Hudu assets. Please try again.') };
    }
  }
);

/** Refresh (name/serial/fields) every mapped client's already-imported assets. */
export const syncAllHuduClients = withHuduAccess(
  { resource: 'asset', action: 'update' },
  async (user, { tenant }): Promise<HuduTenantSyncActionResult> => {
    try {
      const summary = await runHuduTenantSync(tenant, await tenantRunOptions(user, false));
      return { success: true, data: summary };
    } catch (error) {
      logger.error('[HuduTenantSyncActions] syncAllHuduClients failed', { tenant, error: toErrorMessage(error) });
      return { success: false, error: huduActionErrorMessage(error, 'Unable to sync Hudu assets. Please try again.') };
    }
  }
);

/**
 * Persist the auto-sync toggle (settings.autoSync) and converge the recurring
 * schedule (creates the daily job when enabled, cancels it when disabled).
 */
export const setHuduAutoSync = withHuduAccess(
  { resource: 'system_settings', action: 'update' },
  async (
    _user,
    { tenant },
    input: { enabled: boolean; cadence?: HuduCadence }
  ): Promise<{ success: true; data: HuduAutoSyncSettings } | { success: false; error: string }> => {
    try {
      const autoSync: HuduAutoSyncSettings = {
        enabled: input?.enabled === true,
        cadence: input?.cadence ?? 'daily',
      };

      const { knex } = await createTenantKnex(tenant);
      // No schedule to converge: the global maintenance-fanout:hudu-auto-sync
      // Temporal schedule selects tenants from this setting on each run.
      await mergeHuduSettings(knex, tenant, { autoSync });

      logger.info('[HuduTenantSyncActions] auto-sync updated', { tenant, enabled: autoSync.enabled });
      return { success: true, data: autoSync };
    } catch (error) {
      logger.error('[HuduTenantSyncActions] setHuduAutoSync failed', { tenant, error: toErrorMessage(error) });
      return { success: false, error: huduActionErrorMessage(error, 'Unable to update Hudu auto-sync settings. Please try again.') };
    }
  }
);
