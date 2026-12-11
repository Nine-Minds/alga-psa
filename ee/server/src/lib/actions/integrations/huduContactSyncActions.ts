'use server';

/**
 * Hudu contact-sync server actions (Phase 3, EE-only).
 *
 * Config-screen surface for `settings.contact_sync`: read/write the settings
 * block, suggest a field map from a live Hudu layout, list/clear the contact
 * mapping rows, and trigger a run (one client or the whole tenant). Gating
 * mirrors huduLayoutMapActions' withHuduSettingsAccess — EE tier +
 * `system_settings` RBAC (read to view, update to persist or run) — because
 * every one of these is settings administration, not a technician flow.
 */

import logger from '@alga-psa/core/logger';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { TIER_FEATURES } from '@alga-psa/types';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex } from 'server/src/lib/db';
import { createHuduClient } from '../../integrations/hudu/huduClient';
import {
  getHuduContactSyncSettings,
  setHuduContactSyncSettings,
} from '../../integrations/hudu/syncSettings';
import {
  isHuduConflictResolution,
  suggestHuduContactFieldMap,
  type HuduConflictResolution,
  type HuduContactFieldMap,
  type HuduContactSyncSettings,
} from '../../integrations/hudu/contactFieldMap';
import {
  contactDesignatedLayoutIds,
  parseAssetLayoutTypeMap,
} from '../../integrations/hudu/assetLayoutMapShared';
import { getHuduIntegration } from '../../integrations/hudu/huduIntegrationRepository';
import {
  clearHuduContactMappingRow,
  confirmHuduContactMappingRow,
  countHuduContactMappingRows,
  getHuduContactMappingById,
  getHuduContactMappingRows,
  isConflictedHuduContactMapping,
  isPendingHuduContactMapping,
  setHuduContactMappingRow,
  updateHuduContactMappingMetadata,
  type HuduContactMappingErrorCode,
  type HuduContactMappingWriteResult,
} from '../../integrations/hudu/contactMapping';
import { conflictResolutionPatch } from '../../integrations/hudu/syncFingerprint';
import {
  huduContactScopeNarrowing,
  permitsHuduContact,
} from '../../integrations/hudu/mappingScope';
import { resolveHuduCompanyIdForClient } from '../../integrations/hudu/companyMapping';
import { syncHuduClientContactsCore } from '../../integrations/hudu/contactSyncCore';
import type { HuduContactSyncResult } from '../../integrations/hudu/contactSyncCore';
import { runHuduTenantSync } from '../../integrations/hudu/tenantSync';
import type { HuduTenantSyncSummary } from '../../integrations/hudu/tenantSync';
import { huduActionErrorMessage } from './huduActionErrors';

export type HuduContactSyncActionResult<T> =
  | { success: true; data: T }
  | { success: false; error: string };

export interface HuduContactSyncLayoutOption {
  id: number;
  name: string;
  /** True when the layout map designates this layout as a contacts layout. */
  designated: boolean;
}

export interface HuduContactSyncSettingsData {
  settings: HuduContactSyncSettings;
  /** Layouts designated `contacts` in the asset-layout map (the default scope). */
  designatedLayoutIds: number[];
  /** Live Hudu layouts, so the picker can offer any of them. */
  layouts: HuduContactSyncLayoutOption[];
}

export interface HuduContactMappingView {
  mapping_id: string;
  contact_id: string;
  contact_name: string | null;
  contact_email: string | null;
  hudu_asset_id: string;
  hudu_name: string | null;
  hudu_company_id: string | null;
  url: string | null;
  stale: boolean;
  /** Both sides changed: nothing was written, an operator picks the winner. */
  conflict: boolean;
  conflict_at: string | null;
  /** A fuzzy-name candidate the sync parked: inert until an admin confirms it. */
  pending: boolean;
  /** 'email' | 'fuzzy_name' | 'manual' | null — how the link came to be. */
  match_source: string | null;
  last_synced_at: string | null;
}

/**
 * How many mapping rows one settings-table page holds. The card renders the
 * rows it is given, so an unbounded list meant a tenant with thousands of
 * links shipped (and rendered) every one of them; the rows that need a human
 * are ordered first, and "Show more" raises this by a page.
 *
 * Module-local on purpose: a `'use server'` file may only export async
 * functions, so exporting this constant broke the whole module's compile.
 */
const HUDU_CONTACT_MAPPING_PAGE_SIZE = 50;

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

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Settings + the designated layout ids + the live Hudu layout list. The layout
 * list needs a Hudu call; when Hudu is unreachable the settings still load with
 * an empty list so an admin can at least see and change the direction.
 */
export const getHuduContactSync = withHuduSettingsAccess(
  'read',
  async (_user, { tenant }): Promise<HuduContactSyncActionResult<HuduContactSyncSettingsData>> => {
    try {
      const { knex } = await createTenantKnex(tenant);
      const row = await getHuduIntegration(knex, tenant);
      const settings = await getHuduContactSyncSettings(knex, tenant);
      const designatedLayoutIds = contactDesignatedLayoutIds(parseAssetLayoutTypeMap(row?.settings));

      let layouts: HuduContactSyncLayoutOption[] = [];
      try {
        const client = await createHuduClient(tenant);
        layouts = (await client.listAssetLayouts()).map((layout) => ({
          id: layout.id,
          name: layout.name,
          designated: designatedLayoutIds.includes(layout.id),
        }));
      } catch (error) {
        logger.warn('[HuduContactSyncActions] layout list unavailable', {
          tenant,
          error: toErrorMessage(error),
        });
      }

      return { success: true, data: { settings, designatedLayoutIds, layouts } };
    } catch (error) {
      logger.error('[HuduContactSyncActions] getHuduContactSync failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to load the Hudu contact sync settings. Please try again.'),
      };
    }
  }
);

/** Validate + persist settings.contact_sync, preserving sibling settings keys. */
export const setHuduContactSync = withHuduSettingsAccess(
  'update',
  async (
    _user,
    { tenant },
    input: Partial<HuduContactSyncSettings>
  ): Promise<HuduContactSyncActionResult<{ settings: HuduContactSyncSettings }>> => {
    try {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { success: false, error: 'Contact sync settings are required.' };
      }
      const { knex } = await createTenantKnex(tenant);
      const settings = await setHuduContactSyncSettings(knex, tenant, input);
      logger.info('[HuduContactSyncActions] contact sync saved', {
        tenant,
        enabled: settings.enabled,
        direction: settings.direction,
        layouts: settings.layout_ids.length,
      });
      return { success: true, data: { settings } };
    } catch (error) {
      logger.error('[HuduContactSyncActions] setHuduContactSync failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to save the Hudu contact sync settings. Please try again.'),
      };
    }
  }
);

/** Read the layout's live field definitions and derive a suggested field map. */
export const suggestHuduContactFields = withHuduSettingsAccess(
  'read',
  async (
    _user,
    { tenant },
    input: { layoutId: number | string }
  ): Promise<HuduContactSyncActionResult<{ fieldMap: HuduContactFieldMap; labels: string[] }>> => {
    try {
      const layoutId = input?.layoutId;
      if (layoutId === undefined || layoutId === null || layoutId === '') {
        return { success: false, error: 'layoutId is required.' };
      }
      const client = await createHuduClient(tenant);
      const layout = await client.getAssetLayout(Number(layoutId));
      const labels = (layout?.fields ?? [])
        .map((field) => String(field.label ?? '').trim())
        .filter((label) => label.length > 0);
      return {
        success: true,
        data: { fieldMap: suggestHuduContactFieldMap(layout?.fields), labels },
      };
    } catch (error) {
      logger.error('[HuduContactSyncActions] suggestHuduContactFields failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to read the Hudu layout fields. Please try again.'),
      };
    }
  }
);

/**
 * One page of the Hudu contact mappings the caller may see, projected for the
 * settings table. Capped: the table renders every row it receives, and the
 * links that need a human (parked suggestions, pending conflicts) come first.
 *
 * Narrowed to the caller's own clients in SQL — `system_settings` is
 * tenant-wide, so without this a co-managed seat would read every client's
 * contact names and emails off this one table (see mappingScope.ts).
 */
export const listHuduContactMappings = withHuduSettingsAccess(
  'read',
  async (
    user,
    { tenant },
    input?: { limit?: number }
  ): Promise<
    HuduContactSyncActionResult<{
      mappings: HuduContactMappingView[];
      total: number;
      hasMore: boolean;
    }>
  > => {
    try {
      const requested = Number(input?.limit);
      const limit =
        Number.isFinite(requested) && requested > 0
          ? Math.min(Math.floor(requested), 500)
          : HUDU_CONTACT_MAPPING_PAGE_SIZE;
      const { knex } = await createTenantKnex(tenant);
      const narrowing = (await huduContactScopeNarrowing(knex, tenant, user)) ?? undefined;
      const [rows, total] = await Promise.all([
        getHuduContactMappingRows(knex, tenant, { limit, narrowing }),
        countHuduContactMappingRows(knex, tenant, { narrowing }),
      ]);
      const mappings: HuduContactMappingView[] = rows.map((row) => ({
        mapping_id: row.id,
        contact_id: row.alga_entity_id,
        contact_name: row.contact_name ?? null,
        contact_email: row.contact_email ?? null,
        hudu_asset_id: row.external_entity_id,
        hudu_name: row.metadata?.hudu_name ?? null,
        hudu_company_id: row.external_realm_id ?? null,
        url: row.metadata?.url ?? null,
        stale: row.metadata?.stale === true,
        conflict: isConflictedHuduContactMapping(row),
        conflict_at: row.metadata?.conflict_at ?? null,
        pending: isPendingHuduContactMapping(row),
        match_source: row.metadata?.match_source ?? null,
        last_synced_at: row.last_synced_at ? new Date(row.last_synced_at).toISOString() : null,
      }));
      return { success: true, data: { mappings, total, hasMore: total > mappings.length } };
    } catch (error) {
      logger.error('[HuduContactSyncActions] listHuduContactMappings failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to load the Hudu contact mappings. Please try again.'),
      };
    }
  }
);

/**
 * Link one AlgaPSA contact to one Hudu People asset by hand.
 *
 * The unattended sync only auto-links on an exact email match, so this is how
 * an admin establishes (or re-establishes, after a clear) the link the matcher
 * would not make on its own — including confirming a parked fuzzy suggestion
 * via `confirmHuduContactMapping` below.
 */
export const setHuduContactMapping = withHuduSettingsAccess(
  'update',
  async (
    user,
    { tenant },
    input: { contactId: string; huduAssetId: string | number; huduCompanyId?: string | number }
  ): Promise<
    HuduContactSyncActionResult<{ mappingId: string }> & { code?: HuduContactMappingErrorCode }
  > => {
    try {
      if (!input?.contactId || input?.huduAssetId === undefined || input?.huduAssetId === null) {
        return { success: false, error: 'A contact id and a Hudu asset id are required.' };
      }
      const { knex } = await createTenantKnex(tenant);
      // Every contact belongs to a client; read it up front (whether or not the
      // caller also names a huduCompanyId) so the link can be scoped to a
      // client the caller may act on — `system_settings` is tenant-wide, not
      // client-scoped, so without this a co-managed seat could link a contact
      // outside their own portfolio.
      const contact = await knex('contacts')
        .where({ tenant, contact_name_id: input.contactId })
        .first('client_id');
      if (!contact?.client_id) {
        return { success: false, error: 'That contact is not attached to a client.' };
      }
      const clientScope = await createClientScopeContext(knex, tenant, user);
      if (!(await clientScope.permits('client', String(contact.client_id)))) {
        return { success: false, error: 'You do not have access to that contact’s client.' };
      }

      // The realm is the client's own Hudu company unless the caller names one.
      let huduCompanyId = input.huduCompanyId;
      if (huduCompanyId === undefined || huduCompanyId === null || huduCompanyId === '') {
        const resolved = await resolveHuduCompanyIdForClient(knex, tenant, String(contact.client_id));
        if (!resolved) {
          return { success: false, error: 'That contact’s client is not mapped to a Hudu company yet.' };
        }
        huduCompanyId = resolved;
      }

      const write = await setHuduContactMappingRow(knex, tenant, {
        contactId: input.contactId,
        huduAssetId: input.huduAssetId,
        huduCompanyId,
        metadata: { match_source: 'manual', match_confidence: 1 },
      });
      if (!write.ok) {
        // EE tsconfig is non-strict, so `!write.ok` alone does not narrow.
        const failure = write as Extract<HuduContactMappingWriteResult, { ok: false }>;
        return { success: false, error: failure.message, code: failure.code };
      }
      return { success: true, data: { mappingId: write.mapping.id } };
    } catch (error) {
      logger.error('[HuduContactSyncActions] setHuduContactMapping failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to link the Hudu contact. Please try again.'),
      };
    }
  }
);

/** Promote a parked fuzzy suggestion to a confirmed link (it then syncs). */
export const confirmHuduContactMapping = withHuduSettingsAccess(
  'update',
  async (
    user,
    { tenant },
    input: { mappingId: string }
  ): Promise<HuduContactSyncActionResult<{ confirmed: number }>> => {
    try {
      if (!input?.mappingId) {
        return { success: false, error: 'A mapping id is required.' };
      }
      const { knex } = await createTenantKnex(tenant);
      // Confirming starts syncing this person's fields in both directions, so
      // the mapped contact must be one the caller may act on.
      const row = await getHuduContactMappingById(knex, tenant, input.mappingId);
      if (!row) {
        return { success: false, error: 'That Hudu contact link no longer exists.' };
      }
      if (!(await permitsHuduContact(knex, tenant, user, row.alga_entity_id))) {
        return { success: false, error: 'You do not have access to that contact’s client.' };
      }
      const confirmed = await confirmHuduContactMappingRow(knex, tenant, input.mappingId);
      return { success: true, data: { confirmed } };
    } catch (error) {
      logger.error('[HuduContactSyncActions] confirmHuduContactMapping failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to confirm the Hudu contact link. Please try again.'),
      };
    }
  }
);

/**
 * Resolve one parked two-way conflict by picking the side to keep.
 *
 * The sync never picks for you: when both sides changed the same person it
 * writes nothing and flags the link. This records the operator's choice by
 * acknowledging the LOSING side's change as seen, so the next run applies the
 * chosen side through the ordinary sync path (and the record is not re-flagged
 * on sight). Same gate as every other write here: `system_settings` update.
 */
export const resolveHuduContactConflict = withHuduSettingsAccess(
  'update',
  async (
    user,
    { tenant },
    input: { mappingId: string; winner: HuduConflictResolution }
  ): Promise<HuduContactSyncActionResult<{ resolved: number; winner: HuduConflictResolution }>> => {
    try {
      if (!input?.mappingId) {
        return { success: false, error: 'A mapping id is required.' };
      }
      if (!isHuduConflictResolution(input?.winner)) {
        return { success: false, error: 'Choose which side to keep: AlgaPSA or Hudu.' };
      }
      const { knex } = await createTenantKnex(tenant);
      const row = await getHuduContactMappingById(knex, tenant, input.mappingId);
      if (!row) {
        return { success: false, error: 'That Hudu contact link no longer exists.' };
      }
      // Picking a winner decides which side's data the next run overwrites, so
      // it is scoped like every other write here.
      if (!(await permitsHuduContact(knex, tenant, user, row.alga_entity_id))) {
        return { success: false, error: 'You do not have access to that contact’s client.' };
      }
      if (!isConflictedHuduContactMapping(row)) {
        return { success: false, error: 'That Hudu contact link has no pending conflict.' };
      }
      const resolved = await updateHuduContactMappingMetadata(
        knex,
        tenant,
        row.id,
        conflictResolutionPatch(row.metadata, input.winner, new Date().toISOString())
      );
      logger.info('[HuduContactSyncActions] contact conflict resolved', {
        tenant,
        mappingId: row.id,
        winner: input.winner,
      });
      return { success: true, data: { resolved, winner: input.winner } };
    } catch (error) {
      logger.error('[HuduContactSyncActions] resolveHuduContactConflict failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to resolve the Hudu contact conflict. Please try again.'),
      };
    }
  }
);

/** Clear one contact mapping (never deletes either record). */
export const clearHuduContactMapping = withHuduSettingsAccess(
  'update',
  async (
    user,
    { tenant },
    input: { mappingId?: string; contactId?: string }
  ): Promise<HuduContactSyncActionResult<{ cleared: number }>> => {
    try {
      if (!input?.mappingId && !input?.contactId) {
        return { success: false, error: 'A mapping id or contact id is required.' };
      }
      const { knex } = await createTenantKnex(tenant);
      // Unlinking stops a person syncing, so the contact behind the row must be
      // one the caller may act on — by mapping id as much as by contact id.
      let contactId = input.contactId ?? null;
      if (!contactId && input.mappingId) {
        const row = await getHuduContactMappingById(knex, tenant, input.mappingId);
        if (!row) {
          return { success: true, data: { cleared: 0 } };
        }
        contactId = row.alga_entity_id;
      }
      if (contactId && !(await permitsHuduContact(knex, tenant, user, contactId))) {
        return { success: false, error: 'You do not have access to that contact’s client.' };
      }
      const cleared = await clearHuduContactMappingRow(knex, tenant, {
        ...(input.mappingId ? { mappingId: input.mappingId } : {}),
        ...(input.contactId ? { contactId: input.contactId } : {}),
      });
      return { success: true, data: { cleared } };
    } catch (error) {
      logger.error('[HuduContactSyncActions] clearHuduContactMapping failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to clear the Hudu contact mapping. Please try again.'),
      };
    }
  }
);

/** Run the contact sync for one mapped client, now. */
export const syncHuduClientContacts = withHuduSettingsAccess(
  'update',
  async (
    user,
    { tenant },
    input: { clientId: string }
  ): Promise<HuduContactSyncActionResult<HuduContactSyncResult>> => {
    try {
      if (!input?.clientId) {
        return { success: false, error: 'A client id is required.' };
      }
      // `system_settings` gates WHO may run a sync, not WHICH client it may
      // run against; a co-managed seat holding that permission must still be
      // scoped to its own portfolio before this reads the client's contacts.
      const { knex } = await createTenantKnex(tenant);
      const clientScope = await createClientScopeContext(knex, tenant, user);
      if (!(await clientScope.permits('client', input.clientId))) {
        return { success: false, error: 'You do not have access to that client.' };
      }
      const result = await syncHuduClientContactsCore(tenant, user.user_id, input.clientId);
      return { success: true, data: result };
    } catch (error) {
      logger.error('[HuduContactSyncActions] syncHuduClientContacts failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to sync Hudu contacts. Please try again.'),
      };
    }
  }
);

/** Run the contact sync for every mapped client (assets and KB untouched). */
export const syncAllHuduContacts = withHuduSettingsAccess(
  'update',
  async (user, { tenant }): Promise<HuduContactSyncActionResult<HuduTenantSyncSummary>> => {
    try {
      const summary = await runHuduTenantSync(tenant, {
        importNew: false,
        actorUserId: user.user_id,
        phases: { assets: false, contacts: true, kb: false },
      });
      return { success: true, data: summary };
    } catch (error) {
      logger.error('[HuduContactSyncActions] syncAllHuduContacts failed', {
        tenant,
        error: toErrorMessage(error),
      });
      return {
        success: false,
        error: huduActionErrorMessage(error, 'Unable to sync Hudu contacts. Please try again.'),
      };
    }
  }
);
