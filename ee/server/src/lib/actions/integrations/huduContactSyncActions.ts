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
import { createTenantKnex } from 'server/src/lib/db';
import { createHuduClient } from '../../integrations/hudu/huduClient';
import {
  getHuduContactSyncSettings,
  setHuduContactSyncSettings,
} from '../../integrations/hudu/syncSettings';
import {
  suggestHuduContactFieldMap,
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
  getHuduContactMappingRows,
} from '../../integrations/hudu/contactMapping';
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
  conflict: boolean;
  last_synced_at: string | null;
}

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

/** The tenant's Hudu contact mappings, projected for the settings table. */
export const listHuduContactMappings = withHuduSettingsAccess(
  'read',
  async (
    _user,
    { tenant }
  ): Promise<HuduContactSyncActionResult<{ mappings: HuduContactMappingView[] }>> => {
    try {
      const { knex } = await createTenantKnex(tenant);
      const rows = await getHuduContactMappingRows(knex, tenant);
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
        conflict: row.metadata?.conflict === true,
        last_synced_at: row.last_synced_at ? new Date(row.last_synced_at).toISOString() : null,
      }));
      return { success: true, data: { mappings } };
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

/** Clear one contact mapping (never deletes either record). */
export const clearHuduContactMapping = withHuduSettingsAccess(
  'update',
  async (
    _user,
    { tenant },
    input: { mappingId?: string; contactId?: string }
  ): Promise<HuduContactSyncActionResult<{ cleared: number }>> => {
    try {
      if (!input?.mappingId && !input?.contactId) {
        return { success: false, error: 'A mapping id or contact id is required.' };
      }
      const { knex } = await createTenantKnex(tenant);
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
