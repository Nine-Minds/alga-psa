'use server';

/**
 * Hudu knowledge-base sync server actions (Phase 3, EE-only).
 *
 * Config-screen surface for `settings.kb_sync`: read/write the settings block,
 * list/clear the article↔document mapping rows, and trigger a run (one client,
 * the central KB, or the whole tenant). Same gate as the contact actions — EE
 * tier + `system_settings` RBAC — because this is settings administration.
 */

import logger from '@alga-psa/core/logger';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { TIER_FEATURES } from '@alga-psa/types';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex } from 'server/src/lib/db';
import { getHuduKbSyncSettings, setHuduKbSyncSettings } from '../../integrations/hudu/syncSettings';
import type { HuduKbSyncSettings } from '../../integrations/hudu/kbSyncConfig';
import {
  clearHuduKbMappingRow,
  countHuduKbMappingRows,
  getHuduKbMappingById,
  getHuduKbMappingRealmsForDocuments,
  getHuduKbMappingRows,
  isConflictedHuduKbMapping,
  listMappedHuduArticleIds,
  setHuduKbMappingRow,
  updateHuduKbMappingMetadata,
  type HuduKbMappingWriteResult,
} from '../../integrations/hudu/kbMapping';
import { conflictResolutionPatch } from '../../integrations/hudu/syncFingerprint';
import {
  huduScopedRealms,
  permitsHuduClient,
  permitsHuduKbRealm,
} from '../../integrations/hudu/mappingScope';
import {
  isHuduConflictResolution,
  type HuduConflictResolution,
} from '../../integrations/hudu/contactFieldMap';
import { resolveHuduCompanyIdForClient } from '../../integrations/hudu/companyMapping';
import { syncHuduKbRealmCore } from '../../integrations/hudu/kbSyncCore';
import type { HuduKbSyncResult } from '../../integrations/hudu/kbSyncCore';
import { runHuduTenantSync } from '../../integrations/hudu/tenantSync';
import type { HuduTenantSyncSummary } from '../../integrations/hudu/tenantSync';
import { huduActionErrorMessage } from './huduActionErrors';

export type HuduKbSyncActionResult<T> =
  | { success: true; data: T }
  | { success: false; error: string };

export interface HuduKbMappingView {
  mapping_id: string;
  document_id: string;
  document_name: string | null;
  hudu_article_id: string;
  hudu_article_name: string | null;
  realm: string | null;
  url: string | null;
  stale: boolean;
  /** Both sides changed: nothing was written, an operator picks the winner. */
  conflict: boolean;
  conflict_at: string | null;
  last_synced_at: string | null;
}

/**
 * How many KB links one settings-table page holds (see the contact actions).
 * Module-local: a `'use server'` file may only export async functions.
 */
const HUDU_KB_MAPPING_PAGE_SIZE = 50;

type HuduActionPermission = 'read' | 'update';

function withHuduSettingsAccess<TArgs extends unknown[], TResult>(
  requiredPermission: HuduActionPermission,
  handler: (user: IUserWithRoles, context: { tenant: string }, ...args: TArgs) => Promise<TResult>
) {
  return withAuth(async (user, context, ...args: TArgs): Promise<TResult> => {
    if (user.user_type === 'client') {
      throw new Error('Forbidden');
    }

    const allowed = await hasPermission(user, 'system_settings', requiredPermission);
    if (!allowed) {
      throw new Error(`Forbidden: insufficient permissions (${requiredPermission})`);
    }

    await assertTierAccess(TIER_FEATURES.INTEGRATIONS);

    return handler(user, context as { tenant: string }, ...args);
  });
}

/**
 * Technician-flow gate (`client` read), matching huduGlobalDocsActions: the
 * Documents page "Hudu" tab is browsable by any technician, so its "Imported"
 * badge cannot be gated on settings administration or it silently never
 * renders for the people reading the tab.
 */
function withHuduClientReadAccess<TArgs extends unknown[], TResult>(
  handler: (user: IUserWithRoles, context: { tenant: string }, ...args: TArgs) => Promise<TResult>
) {
  return withAuth(async (user, context, ...args: TArgs): Promise<TResult> => {
    if (user.user_type === 'client') {
      throw new Error('Forbidden');
    }

    const allowed = await hasPermission(user, 'client', 'read');
    if (!allowed) {
      throw new Error('Forbidden: insufficient permissions (read)');
    }

    await assertTierAccess(TIER_FEATURES.INTEGRATIONS);

    return handler(user, context as { tenant: string }, ...args);
  });
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const getHuduKbSync = withHuduSettingsAccess(
  'read',
  async (
    _user,
    { tenant }
  ): Promise<HuduKbSyncActionResult<{ settings: HuduKbSyncSettings; importedCount: number }>> => {
    try {
      const { knex } = await createTenantKnex(tenant);
      const settings = await getHuduKbSyncSettings(knex, tenant);
      const imported = await listMappedHuduArticleIds(knex, tenant);
      return { success: true, data: { settings, importedCount: imported.size } };
    } catch (error) {
      logger.error('[HuduKbSyncActions] getHuduKbSync failed', { tenant, error: toErrorMessage(error) });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to load the Hudu knowledge base settings. Please try again.'),
      };
    }
  }
);

export const setHuduKbSync = withHuduSettingsAccess(
  'update',
  async (
    _user,
    { tenant },
    input: Partial<HuduKbSyncSettings>
  ): Promise<HuduKbSyncActionResult<{ settings: HuduKbSyncSettings }>> => {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { success: false, error: 'Knowledge base sync settings are required.' };
      }
      const { knex } = await createTenantKnex(tenant);
      const settings = await setHuduKbSyncSettings(knex, tenant, input);
      logger.info('[HuduKbSyncActions] kb sync saved', {
        tenant,
        enabled: settings.enabled,
        direction: settings.direction,
      });
      return { success: true, data: { settings } };
    } catch (error) {
      logger.error('[HuduKbSyncActions] setHuduKbSync failed', { tenant, error: toErrorMessage(error) });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to save the Hudu knowledge base settings. Please try again.'),
      };
    }
  }
);

/** Hudu article ids already imported — drives the Documents tab "Imported" badge. */
export const listImportedHuduArticleIds = withHuduClientReadAccess(
  async (_user, { tenant }): Promise<HuduKbSyncActionResult<{ articleIds: string[] }>> => {
    try {
      const { knex } = await createTenantKnex(tenant);
      const ids = await listMappedHuduArticleIds(knex, tenant);
      return { success: true, data: { articleIds: [...ids] } };
    } catch (error) {
      logger.error('[HuduKbSyncActions] listImportedHuduArticleIds failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to load the imported Hudu articles. Please try again.'),
      };
    }
  }
);

/**
 * One capped page of the KB links the caller may see, pending conflicts first.
 *
 * Narrowed in SQL to the caller's own clients' realms plus the central KB —
 * `system_settings` is tenant-wide, so without this a co-managed seat would
 * read every client's documentation titles off this one table.
 */
export const listHuduKbMappings = withHuduSettingsAccess(
  'read',
  async (
    user,
    { tenant },
    input?: { limit?: number }
  ): Promise<
    HuduKbSyncActionResult<{ mappings: HuduKbMappingView[]; total: number; hasMore: boolean }>
  > => {
    try {
      const requested = Number(input?.limit);
      const limit =
        Number.isFinite(requested) && requested > 0
          ? Math.min(Math.floor(requested), 500)
          : HUDU_KB_MAPPING_PAGE_SIZE;
      const { knex } = await createTenantKnex(tenant);
      const scopedRealms = (await huduScopedRealms(knex, tenant, user)) ?? undefined;
      const [rows, total] = await Promise.all([
        getHuduKbMappingRows(knex, tenant, { limit, scopedRealms }),
        countHuduKbMappingRows(knex, tenant, { scopedRealms }),
      ]);
      const mappings: HuduKbMappingView[] = rows.map((row) => ({
        mapping_id: row.id,
        document_id: row.alga_entity_id,
        document_name: row.document_name ?? null,
        hudu_article_id: row.external_entity_id,
        hudu_article_name: row.metadata?.hudu_article_name ?? null,
        realm: row.external_realm_id ?? null,
        url: row.metadata?.url ?? null,
        stale: row.metadata?.stale === true,
        conflict: isConflictedHuduKbMapping(row),
        conflict_at: row.metadata?.conflict_at ?? null,
        last_synced_at: row.last_synced_at ? new Date(row.last_synced_at).toISOString() : null,
      }));
      return { success: true, data: { mappings, total, hasMore: total > mappings.length } };
    } catch (error) {
      logger.error('[HuduKbSyncActions] listHuduKbMappings failed', { tenant, error: toErrorMessage(error) });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to load the Hudu knowledge base links. Please try again.'),
      };
    }
  }
);

/**
 * Link one in-app document to one Hudu article by hand — the counterpart to
 * clearHuduKbMapping, so a link cleared (or never made) can be re-established
 * without waiting for a pull to create a second document.
 *
 * `clientId` decides the realm: its mapped Hudu company, or the central KB when
 * omitted. The realm is what keeps a client's documentation out of the shared
 * central KB, so it is recorded here rather than guessed later.
 */
export const setHuduKbMapping = withHuduSettingsAccess(
  'update',
  async (
    user,
    { tenant },
    input: { documentId: string; huduArticleId: string | number; clientId?: string | null }
  ): Promise<HuduKbSyncActionResult<{ mappingId: string }>> => {
    try {
      if (!input?.documentId || input?.huduArticleId === undefined || input?.huduArticleId === null) {
        return { success: false, error: 'A document id and a Hudu article id are required.' };
      }
      const { knex } = await createTenantKnex(tenant);
      let huduCompanyId: string | null = null;
      if (input.clientId) {
        // The named client decides the realm this document is written to, so it
        // must be one the caller may act on (`system_settings` is tenant-wide).
        if (!(await permitsHuduClient(knex, tenant, user, input.clientId))) {
          return { success: false, error: 'You do not have access to that client.' };
        }
        huduCompanyId = await resolveHuduCompanyIdForClient(knex, tenant, input.clientId);
        if (!huduCompanyId) {
          return { success: false, error: 'That client is not mapped to a Hudu company yet.' };
        }
      }
      const write = await setHuduKbMappingRow(knex, tenant, {
        documentId: input.documentId,
        huduArticleId: input.huduArticleId,
        huduCompanyId,
      });
      if (!write.ok) {
        // EE tsconfig is non-strict, so `!write.ok` alone does not narrow.
        const failure = write as Extract<HuduKbMappingWriteResult, { ok: false }>;
        return { success: false, error: failure.message };
      }
      return { success: true, data: { mappingId: write.mapping.id } };
    } catch (error) {
      logger.error('[HuduKbSyncActions] setHuduKbMapping failed', { tenant, error: toErrorMessage(error) });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to link the Hudu article. Please try again.'),
      };
    }
  }
);

/**
 * Resolve one parked two-way KB conflict by picking the side to keep.
 *
 * The sync writes nothing when both sides changed an article; this records the
 * operator's choice (by acknowledging the losing side's change) so the next run
 * applies the chosen side. Same `system_settings` update gate as the rest.
 */
export const resolveHuduKbConflict = withHuduSettingsAccess(
  'update',
  async (
    user,
    { tenant },
    input: { mappingId: string; winner: HuduConflictResolution }
  ): Promise<HuduKbSyncActionResult<{ resolved: number; winner: HuduConflictResolution }>> => {
    try {
      if (!input?.mappingId) {
        return { success: false, error: 'A mapping id is required.' };
      }
      if (!isHuduConflictResolution(input?.winner)) {
        return { success: false, error: 'Choose which side to keep: AlgaPSA or Hudu.' };
      }
      const { knex } = await createTenantKnex(tenant);
      const row = await getHuduKbMappingById(knex, tenant, input.mappingId);
      if (!row) {
        return { success: false, error: 'That Hudu article link no longer exists.' };
      }
      // Picking a winner decides which side the next run overwrites: the link's
      // realm must be the caller's own client (or the central KB).
      if (!(await permitsHuduKbRealm(knex, tenant, user, row.external_realm_id))) {
        return { success: false, error: 'You do not have access to that client’s knowledge base.' };
      }
      if (!isConflictedHuduKbMapping(row)) {
        return { success: false, error: 'That Hudu article link has no pending conflict.' };
      }
      const resolved = await updateHuduKbMappingMetadata(
        knex,
        tenant,
        row.id,
        conflictResolutionPatch(row.metadata, input.winner, new Date().toISOString())
      );
      logger.info('[HuduKbSyncActions] kb conflict resolved', {
        tenant,
        mappingId: row.id,
        winner: input.winner,
      });
      return { success: true, data: { resolved, winner: input.winner } };
    } catch (error) {
      logger.error('[HuduKbSyncActions] resolveHuduKbConflict failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to resolve the Hudu article conflict. Please try again.'),
      };
    }
  }
);

export const clearHuduKbMapping = withHuduSettingsAccess(
  'update',
  async (
    user,
    { tenant },
    input: { mappingId?: string; documentId?: string }
  ): Promise<HuduKbSyncActionResult<{ cleared: number }>> => {
    try {
      if (!input?.mappingId && !input?.documentId) {
        return { success: false, error: 'A mapping id or document id is required.' };
      }
      const { knex } = await createTenantKnex(tenant);
      // Unlinking stops an article syncing, so the link's realm must be the
      // caller's own client (or the central KB) — by document id as much as by
      // mapping id.
      let realm: string | null = null;
      if (input.mappingId) {
        const row = await getHuduKbMappingById(knex, tenant, input.mappingId);
        if (!row) {
          return { success: true, data: { cleared: 0 } };
        }
        realm = row.external_realm_id ?? null;
      } else {
        const realms = await getHuduKbMappingRealmsForDocuments(knex, tenant, [input.documentId!]);
        if (!realms.has(String(input.documentId))) {
          return { success: true, data: { cleared: 0 } };
        }
        realm = realms.get(String(input.documentId)) ?? null;
      }
      if (!(await permitsHuduKbRealm(knex, tenant, user, realm))) {
        return { success: false, error: 'You do not have access to that client’s knowledge base.' };
      }
      const cleared = await clearHuduKbMappingRow(knex, tenant, {
        ...(input.mappingId ? { mappingId: input.mappingId } : {}),
        ...(input.documentId ? { documentId: input.documentId } : {}),
      });
      return { success: true, data: { cleared } };
    } catch (error) {
      logger.error('[HuduKbSyncActions] clearHuduKbMapping failed', { tenant, error: toErrorMessage(error) });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to clear the Hudu knowledge base link. Please try again.'),
      };
    }
  }
);

/** Run the KB sync for one mapped client, or for the central KB (clientId omitted). */
export const syncHuduClientKb = withHuduSettingsAccess(
  'update',
  async (
    user,
    { tenant },
    input?: { clientId?: string | null }
  ): Promise<HuduKbSyncActionResult<HuduKbSyncResult>> => {
    try {
      const clientId = input?.clientId ?? null;
      // A null clientId is the central KB (not any one client's data); a named
      // client must be one the caller may act on — `system_settings` alone is
      // tenant-wide, not client-scoped.
      if (clientId) {
        const { knex } = await createTenantKnex(tenant);
        const clientScope = await createClientScopeContext(knex, tenant, user);
        if (!(await clientScope.permits('client', clientId))) {
          return { success: false, error: 'You do not have access to that client.' };
        }
      }
      const result = await syncHuduKbRealmCore(tenant, user.user_id, clientId);
      return { success: true, data: result };
    } catch (error) {
      logger.error('[HuduKbSyncActions] syncHuduClientKb failed', { tenant, error: toErrorMessage(error) });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to sync the Hudu knowledge base. Please try again.'),
      };
    }
  }
);

/** Run the KB sync for every mapped client (assets and contacts untouched). */
export const syncAllHuduKb = withHuduSettingsAccess(
  'update',
  async (user, { tenant }): Promise<HuduKbSyncActionResult<HuduTenantSyncSummary>> => {
    try {
      const summary = await runHuduTenantSync(tenant, {
        importNew: false,
        actorUserId: user.user_id,
        phases: { assets: false, contacts: false, kb: true },
      });
      return { success: true, data: summary };
    } catch (error) {
      logger.error('[HuduKbSyncActions] syncAllHuduKb failed', { tenant, error: toErrorMessage(error) });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to sync the Hudu knowledge base. Please try again.'),
      };
    }
  }
);
