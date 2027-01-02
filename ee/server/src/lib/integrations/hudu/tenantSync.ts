/**
 * Hudu tenant-wide import + sync core (EE-only, session-free).
 *
 * The single engine behind both the config-screen "Import all"/"Sync all"
 * actions and the daily auto-sync job: loop the tenant's mapped clients and,
 * per client, import every plain-unmatched Hudu asset (when importNew) then
 * refresh name/serial/fields on the mapped ones. Writes the RMM-style run
 * status to hudu_integrations (sync_status / last_full_sync_at) and a last-run
 * summary into settings.last_sync.
 *
 * Sessionless: asset writes are attributed to a resolved tenant audit user
 * (mirrors NinjaOne's getDefaultAuditUserId — first user in the tenant); the
 * manual actions pass the clicking user id instead.
 */

import logger from '@alga-psa/core/logger';
import { createTenantKnex } from 'server/src/lib/db';
import type { Knex } from 'knex';
import { getHuduIntegration, huduConnectionVersion, setHuduSyncRunState, type HuduSyncRunState } from './huduIntegrationRepository';
import { HuduCredentialsError, resolveHuduCredentials } from './secrets';

export { listHuduAutoSyncTenants } from './huduIntegrationRepository';
import { getHuduCompanyMappingRows } from './companyMapping';
import { importUnmatchedHuduAssetsCore } from './assetImportCore';
import type { HuduAssetBulkImportSummary } from './assetImportCore';
import { syncHuduClientAssetsCore } from './assetSyncCore';
import {
  emptyContactSyncCounts,
  resolveContactSyncConfig,
  syncHuduClientContactsCore,
} from './contactSyncCore';
import type { HuduContactSyncCounts } from './contactSyncCore';
import { emptyKbSyncCounts, resolveKbSyncConfig, syncHuduKbRealmCore } from './kbSyncCore';
import type { HuduKbSyncCounts } from './kbSyncCore';

/** How many per-record explanations one tenant run records in its summary. */
const TENANT_RUN_ISSUE_LIMIT = 20;

export interface HuduAutoSyncDesiredState {
  isActive: boolean;
  autoSyncEnabled: boolean;
}

/**
 * Desired auto-sync state for a tenant, read from the EE-only hudu_integrations
 * row. Lives in EE so the CE-visible job handler never names the table (NFR7);
 * the handler/scheduler reach it via a dynamic @enterprise import.
 */
export async function getHuduAutoSyncDesiredState(
  tenant: string
): Promise<HuduAutoSyncDesiredState | null> {
  const { knex } = await createTenantKnex(tenant);
  const row = await getHuduIntegration(knex, tenant);
  if (!row) {
    return null;
  }
  const autoSync = (row.settings?.autoSync ?? {}) as Record<string, unknown>;
  return { isActive: row.is_active === true, autoSyncEnabled: autoSync.enabled === true };
}

export interface HuduTenantSyncPhaseFlags {
  assets: boolean;
  contacts: boolean;
  kb: boolean;
}

export interface HuduTenantSyncSummary {
  sync_type: 'import' | 'sync';
  started_at: string;
  completed_at: string;
  clients: number;
  items_created: number;
  items_updated: number;
  items_skipped: number;
  items_failed: number;
  /** ASSET mappings flagged stale. The contact/KB phases keep their own count. */
  stale: number;
  errors: string[];
  asset_redirect_blocked?: true;
  /** Phase 3: present only when the contact phase ran (settings.contact_sync.enabled). */
  contacts?: HuduContactSyncCounts;
  /** Phase 3: present only when the KB phase ran (settings.kb_sync.enabled). */
  kb?: HuduKbSyncCounts;
  /**
   * Which phases this run actually covered. A phase-scoped run ("sync contacts
   * now") reports `assets: false`, and the asset counters it carries are the
   * ones the last ASSET run produced — not zeroes.
   */
  phases?: HuduTenantSyncPhaseFlags;
}

export interface RunHuduTenantSyncOptions {
  /** Create plain-unmatched assets (true) or only refresh existing (false). */
  importNew: boolean;
  /** Asset audit actor. Manual path passes the clicking user; omit to resolve one. */
  actorUserId?: string;
  /**
   * Phase 3: skip the asset phase and run only the contact/KB phases. Used by
   * the manual "sync contacts"/"sync KB" buttons so an admin can exercise one
   * entity type without touching assets.
   */
  phases?: { assets?: boolean; contacts?: boolean; kb?: boolean };
}

function phaseEnabled(options: RunHuduTenantSyncOptions, phase: 'assets' | 'contacts' | 'kb'): boolean {
  return options.phases?.[phase] ?? true;
}

/**
 * Add every numeric counter from `source` into `target`, keyed by the target's
 * own fields. Read through a permissive view: the per-phase count types are
 * closed interfaces, which TS will not treat as an index signature.
 */
function accumulate(target: object, source: object): void {
  const to = target as Record<string, number>;
  const from = source as Record<string, unknown>;
  for (const key of Object.keys(to)) {
    const value = from[key];
    if (typeof value === 'number') {
      to[key] += value;
    }
  }
}

/**
 * Resolve a tenant user to attribute background asset writes to. Mirrors
 * NinjaOne's getDefaultAuditUserId (first user in the tenant), preferring an
 * internal user when present. Returns null when the tenant has no users.
 */
export async function resolveTenantAuditUserId(knex: Knex, tenant: string): Promise<string | null> {
  const internal = await knex('users')
    .where({ tenant, user_type: 'internal' })
    .orderBy('created_at', 'asc')
    .first('user_id');
  if (internal?.user_id) {
    return internal.user_id;
  }
  const any = await knex('users').where({ tenant }).first('user_id');
  return any?.user_id ?? null;
}

function emptySummary(importNew: boolean, startedAt: string): HuduTenantSyncSummary {
  return {
    sync_type: importNew ? 'import' : 'sync',
    started_at: startedAt,
    completed_at: startedAt,
    clients: 0,
    items_created: 0,
    items_updated: 0,
    items_skipped: 0,
    items_failed: 0,
    stale: 0,
    errors: [],
  };
}

class HuduSyncSupersededError extends HuduCredentialsError {
  constructor() {
    super('The Hudu connection changed during sync. Run the sync again.');
  }
}

/**
 * Carry the phases this run did NOT cover over from the stored summary.
 *
 * settings.last_sync is one blob read by one card, so a phase-scoped run
 * ("sync contacts now") writing a fresh blob reported the asset phase as
 * `0 created · 0 updated · 0 skipped · 0 failed` at the time of the contact
 * run — wiping what the last real asset run found. A phase that was scoped out
 * keeps its previous counters (and, for assets, its own last_full_sync_at,
 * which is why the caller only stamps that when the asset phase ran). A phase
 * that is DISABLED in settings is a different thing and stays absent.
 */
function carryForwardSkippedPhases(
  summary: HuduTenantSyncSummary,
  previous: HuduTenantSyncSummary | null,
  phases: HuduTenantSyncPhaseFlags
): void {
  summary.phases = phases;
  if (!previous) return;
  if (!phases.assets) {
    summary.sync_type = previous.sync_type ?? summary.sync_type;
    summary.items_created = previous.items_created ?? 0;
    summary.items_updated = previous.items_updated ?? 0;
    summary.items_skipped = previous.items_skipped ?? 0;
    summary.items_failed = previous.items_failed ?? 0;
    // `stale` belongs to the asset phase like the counters above it.
    summary.stale = previous.stale ?? 0;
    if (previous.asset_redirect_blocked) summary.asset_redirect_blocked = true;
  }
  if (!phases.contacts && previous.contacts) {
    summary.contacts = previous.contacts;
  }
  if (!phases.kb && previous.kb) {
    summary.kb = previous.kb;
  }
}

/**
 * Run a tenant-wide Hudu import+sync. Clients are processed sequentially so a
 * mid-run Hudu rate limit on one client is recorded (partial counts + error)
 * without aborting the whole run. Per-client failures never throw out of the
 * loop. Returns the run summary; also persisted to settings.last_sync.
 */
export async function runHuduTenantSync(
  tenant: string,
  options: RunHuduTenantSyncOptions
): Promise<HuduTenantSyncSummary> {
  const startedAt = new Date().toISOString();
  const summary = emptySummary(options.importNew, startedAt);
  const { knex } = await createTenantKnex(tenant);

  const connection = await getHuduIntegration(knex, tenant);
  const connectionVersion = huduConnectionVersion(connection);
  const writeState = async (state: HuduSyncRunState) => {
    // Environment-only credentials can run without a connection row.
    if (connection && !(await setHuduSyncRunState(knex, tenant, state, connection))) {
      throw new HuduSyncSupersededError();
    }
  };

  try {
    await resolveHuduCredentials(tenant, knex, connection);
  } catch (error) {
    const failure = error instanceof HuduCredentialsError
      ? error
      : new Error('Unable to verify the Hudu connection. Please try again.');
    // No phase ran. Preserve the previous sync summary and timestamps.
    await writeState({ status: 'error', error: failure.message });
    throw failure;
  }

  const assetsPhase = phaseEnabled(options, 'assets');
  // Only a phase-scoped run has anything to carry forward.
  const storedSummary = connection?.settings?.last_sync;
  const previousSummary = storedSummary && typeof storedSummary === 'object' && !Array.isArray(storedSummary)
    ? storedSummary as HuduTenantSyncSummary
    : null;
  // A contact/KB-only run is not a full sync: leaving last_full_sync_at alone
  // keeps the asset line on the automation card honest.
  const stampFullSync = (at: string) => (assetsPhase ? { lastFullSyncAt: at } : {});

  const actorUserId = options.actorUserId ?? (await resolveTenantAuditUserId(knex, tenant));
  if (!actorUserId) {
    const completed = new Date().toISOString();
    summary.completed_at = completed;
    summary.errors.push('No tenant user found to attribute imported assets to.');
    // No phase ran, so carry all previous counters forward.
    carryForwardSkippedPhases(summary, previousSummary, {
      assets: false,
      contacts: false,
      kb: false,
    });
    await writeState({
      status: 'error',
      error: summary.errors[0],
      ...stampFullSync(completed),
      summary: summary as unknown as Record<string, unknown>,
    });
    return summary;
  }

  await writeState({ status: 'syncing' });

  try {
    const mappingRows = await getHuduCompanyMappingRows(knex, tenant);
    summary.clients = mappingRows.length;

    // Phase 3: resolve the contact/KB settings ONCE per run — the per-client
    // cores take the config so a 200-client tenant does not re-read the
    // integration row 400 times.
    const contactConfig = phaseEnabled(options, 'contacts')
      ? await resolveContactSyncConfig(knex, tenant)
      : null;
    const kbConfig = phaseEnabled(options, 'kb') ? await resolveKbSyncConfig(knex, tenant) : null;
    const runContacts = contactConfig?.settings.enabled === true && contactConfig.layoutIds.length > 0;
    const runKb = kbConfig?.settings.enabled === true;
    if (runContacts) summary.contacts = emptyContactSyncCounts();
    if (runKb) summary.kb = emptyKbSyncCounts();

    // The summary is stored jsonb read by one card: a 200-client tenant with a
    // misconfigured field map must not write thousands of lines into it.
    let issueBudget = TENANT_RUN_ISSUE_LIMIT;
    const noteIssues = (clientId: string, phase: string, lines: string[]): void => {
      for (const line of lines) {
        if (issueBudget <= 0) return;
        issueBudget -= 1;
        summary.errors.push(
          issueBudget === 0
            ? `${clientId} ${phase}: ${line} (further record problems are in the server log)`
            : `${clientId} ${phase}: ${line}`
        );
      }
    };

    for (const mapping of mappingRows) {
      const clientId = mapping.alga_entity_id;

      if (options.importNew && assetsPhase) {
        const imp = await importUnmatchedHuduAssetsCore(tenant, actorUserId, clientId, {
          connectionVersion,
          huduCompanyId: mapping.external_entity_id,
        });
        if (imp.success === false && imp.code === 'connection_changed' &&
            huduConnectionVersion(await getHuduIntegration(knex, tenant)) !== connectionVersion) {
          throw new HuduSyncSupersededError();
        }
        // EE tsconfig doesn't narrow the discriminated union on `.success`, so
        // read both result shapes (data on success, partial on failure) through
        // a permissive view.
        const impView = imp as {
          success: boolean;
          data?: HuduAssetBulkImportSummary;
          partial?: HuduAssetBulkImportSummary;
          error?: string;
        };
        const counts = impView.data ?? impView.partial;
        if (counts) {
          summary.items_created += counts.created;
          summary.items_skipped += counts.skipped;
          summary.items_failed += counts.failed.length;
        }
        if (!impView.success && impView.error) {
          summary.errors.push(`${clientId}: ${impView.error}`);
        }
      }

      if (assetsPhase) {
        const syn = await syncHuduClientAssetsCore(tenant, actorUserId, clientId, connectionVersion);
        if (syn.state === 'ok') {
          summary.items_updated += syn.updated;
          summary.stale += syn.stale;
        } else if (syn.state === 'error') {
          if (syn.errorKind === 'redirect-blocked') summary.asset_redirect_blocked = true;
          summary.errors.push(`${clientId}: ${syn.error}`);
        }
      }

      if (runContacts && contactConfig && summary.contacts) {
        const contactRun = await syncHuduClientContactsCore(tenant, actorUserId, clientId, {
          config: contactConfig,
        });
        if (contactRun.state === 'ok') {
          // `stale` stays inside summary.contacts: adding it to the asset-facing
          // total made one blob's `stale` a cross-phase number that whichever
          // phase ran last overwrote.
          accumulate(summary.contacts, contactRun);
          // Per-record explanations (which person, and why) — a bare "1 failed"
          // on every run told the admin nothing they could act on.
          noteIssues(clientId, 'contacts', contactRun.issues ?? []);
        } else if (contactRun.state === 'error') {
          summary.errors.push(`${clientId} contacts: ${contactRun.error}`);
        }
      }

      if (runKb && kbConfig && summary.kb) {
        const kbRun = await syncHuduKbRealmCore(tenant, actorUserId, clientId, { config: kbConfig });
        if (kbRun.state === 'ok') {
          accumulate(summary.kb, kbRun);
          // Which article/document failed, and why — the KB card showed a bare
          // "1 failed" with the reason only in the log (see the contact phase).
          noteIssues(clientId, 'kb', kbRun.issues ?? []);
        } else if (kbRun.state === 'error') {
          summary.errors.push(`${clientId} kb: ${kbRun.error}`);
        }
      }
    }

    // The central (no-company) Hudu KB is not a client, so it runs once outside
    // the per-client loop.
    if (runKb && kbConfig?.settings.include_central && summary.kb) {
      const centralRun = await syncHuduKbRealmCore(tenant, actorUserId, null, { config: kbConfig });
      if (centralRun.state === 'ok') {
        accumulate(summary.kb, centralRun);
        noteIssues('central', 'kb', centralRun.issues ?? []);
      } else if (centralRun.state === 'error') {
        summary.errors.push(`central kb: ${centralRun.error}`);
      }
    }

    const completed = new Date().toISOString();
    summary.completed_at = completed;
    carryForwardSkippedPhases(summary, previousSummary, {
      assets: assetsPhase,
      contacts: runContacts,
      kb: runKb,
    });

    await writeState({
      // The run finished; per-item/per-client problems are reported in sync_error.
      status: 'completed',
      error: summary.errors.length > 0 ? summary.errors.slice(0, 5).join('; ') : null,
      ...stampFullSync(completed),
      summary: summary as unknown as Record<string, unknown>,
    });

    logger.info('[HuduTenantSync] run finished', {
      tenant,
      sync_type: summary.sync_type,
      clients: summary.clients,
      created: summary.items_created,
      updated: summary.items_updated,
      skipped: summary.items_skipped,
      failed: summary.items_failed,
      errors: summary.errors.length,
      phases: summary.phases,
      contacts: summary.contacts,
      kb: summary.kb,
    });

    return summary;
  } catch (error) {
    if (error instanceof HuduSyncSupersededError) throw error;
    const completed = new Date().toISOString();
    summary.completed_at = completed;
    const message = error instanceof Error ? error.message : String(error);
    summary.errors.push(message);
    carryForwardSkippedPhases(summary, previousSummary, {
      assets: assetsPhase,
      contacts: summary.contacts !== undefined,
      kb: summary.kb !== undefined,
    });
    await writeState({
      status: 'error',
      error: message,
      ...stampFullSync(completed),
      summary: summary as unknown as Record<string, unknown>,
    });
    logger.error('[HuduTenantSync] run failed', { tenant, error: message });
    return summary;
  }
}
