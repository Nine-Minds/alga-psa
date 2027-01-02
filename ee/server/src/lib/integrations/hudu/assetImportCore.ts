/**
 * Hudu asset-import core (EE-only, session-free).
 *
 * The import logic behind huduAssetImportActions.ts, lifted out of the
 * `'use server'` action file so it can also run from the tenant-wide sync core
 * (runHuduTenantSync) in a background job with no session. Asset writes go
 * through the actor-injectable createAssetInTransaction service
 * (the withAuth createAsset needs a session the daily job doesn't have); the
 * caller supplies the actor user id (clicking admin, or resolved audit user).
 *
 * // LEVERAGE: friction hudu-import-core — this logic was only reachable via
 * // 'use server', so the daily auto-sync couldn't reuse it.
 */

import logger from '@alga-psa/core/logger';
import { createTenantKnex } from 'server/src/lib/db';
import type { Knex } from 'knex';
import { createAssetInTransaction } from '@alga-psa/assets/actions/assetActions';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildAssetCreatedPayload } from '@alga-psa/workflow-streams';
import { registerAfterCommit } from '@alga-psa/db';
import { listAssetTypes } from '@alga-psa/assets/lib/assetTypeRegistry';
import { fetchHuduCompanyAssets, withHuduCompanyAssetsConnection } from './huduDataCore';
import type { HuduCompanyAssetsBinding, HuduCompanyDataResult } from './huduDataCore';
import { HuduConnectionChangedError } from './secrets';
import type { HuduErrorKind } from './huduClient';
import type { HuduAsset } from './contracts';
import {
  getHuduLayoutImportScope,
  isContactOwnedLayout,
  isLayoutExcluded,
  resolveAssetTypeForLayout,
} from './assetLayoutMap';
import { projectHuduFieldsOntoSchema } from './layoutFieldSchema';
import { suggestHuduAssetMappings } from './assetMatching';
import type { AlgaMatcherAsset } from './assetMatching';
import {
  getHuduAssetMappingRows,
  resolveAlgaAssetIdForHuduAsset,
  setHuduAssetMappingRow,
} from './assetMapping';
import { deriveHuduAssetTag, huduImportAssetStatus } from './assetImport';
import { buildHuduFieldsAttribute } from './assetAttributes';

export type HuduAssetImportErrorCode =
  | 'client_not_mapped'
  | 'hudu_asset_not_found'
  | 'hudu_asset_already_mapped'
  | 'layout_excluded'
  | 'layout_contacts'
  | 'serial_conflict'
  | 'fetch_failed'
  | 'rate_limited'
  | 'connection_changed'
  | 'create_failed'
  | 'mapping_failed';

export interface HuduAssetImportFailure {
  success: false;
  error: string;
  code?: HuduAssetImportErrorCode;
  errorKind?: HuduErrorKind;
  /** serial_conflict: the tenant asset already carrying the serial (F261). */
  existing_asset_id?: string;
  existing_asset_name?: string;
  existing_client_id?: string;
}

export type HuduAssetImportResult =
  | {
      success: true;
      data: {
        asset_id: string;
        mapping_id: string;
        asset_tag: string;
        asset_type: string;
        status: string;
        projection_skipped?: string[];
      };
    }
  | HuduAssetImportFailure;

export interface HuduAssetBulkImportSummary {
  created: number;
  skipped: number;
  failed: Array<{
    huduAssetId: number;
    error: string;
    code?: HuduAssetImportErrorCode;
    existing_asset_name?: string;
  }>;
}

export type HuduAssetBulkImportResult =
  | { success: true; data: HuduAssetBulkImportSummary }
  | {
      success: false;
      error: string;
      code?: HuduAssetImportErrorCode;
      errorKind?: HuduErrorKind;
      partial: HuduAssetBulkImportSummary;
    };

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function fetchFailure(
  result: Exclude<HuduCompanyDataResult<HuduAsset>, { state: 'ok' }>
): HuduAssetImportFailure {
  if (result.state === 'unmapped') {
    return { success: false, error: 'Client is not mapped to a Hudu company.', code: 'client_not_mapped' };
  }
  if (result.state === 'error' && result.connectionChanged) {
    return { success: false, error: result.error, code: 'connection_changed' };
  }
  const error = result.state === 'error' ? result.error : result.state;
  const errorKind = result.state === 'error' ? result.errorKind : undefined;
  return {
    success: false,
    error,
    code: errorKind === 'rate_limited' ? 'rate_limited' : 'fetch_failed',
    ...(errorKind ? { errorKind } : {}),
  };
}

class HuduImportMappingError extends Error {}

function connectionChangedFailure(error: HuduConnectionChangedError): HuduAssetImportFailure {
  return { success: false, error: error.message, code: 'connection_changed' };
}

/**
 * F261: tenant-wide lookup for an existing asset already carrying the Hudu
 * asset's serial (trimmed, case-insensitive). Blank serials never conflict.
 */
async function findSerialConflict(
  knex: Knex,
  tenant: string,
  primarySerial: string | null | undefined
): Promise<{ asset_id: string; name: string; client_id: string | null } | null> {
  const serial = (primarySerial ?? '').trim();
  if (!serial) {
    return null;
  }
  const existing = await knex('assets')
    .where({ tenant })
    .whereRaw('lower(trim(serial_number)) = ?', [serial.toLowerCase()])
    .first('asset_id', 'name', 'client_id');
  return existing ?? null;
}

/** Fetch outside the write transaction, retaining the batch binding on refetch. */
export async function importHuduAssetCore(
  tenant: string,
  actorUserId: string,
  clientId: string,
  huduAssetId: string | number,
  binding?: HuduCompanyAssetsBinding
): Promise<HuduAssetImportResult> {
  const assetsResult = await fetchHuduCompanyAssets(
    tenant, clientId, undefined, binding?.connectionVersion, binding?.huduCompanyId
  );
  if (assetsResult.state !== 'ok') {
    return fetchFailure(assetsResult);
  }

  const { knex: db } = await createTenantKnex(tenant);
  try {
    return await withHuduCompanyAssetsConnection<HuduAssetImportResult>(db, tenant, clientId, assetsResult, async (knex) => {
      const huduAsset = assetsResult.items.find((asset) => String(asset.id) === String(huduAssetId));
      if (!huduAsset) {
        return {
          success: false,
          error: `Hudu asset ${huduAssetId} was not found for this company.`,
          code: 'hudu_asset_not_found',
        };
      }

      const mappedAssetId = await resolveAlgaAssetIdForHuduAsset(knex, tenant, huduAsset.id);
      if (mappedAssetId) {
        return {
          success: false,
          error: `Hudu asset ${huduAsset.id} is already mapped to an asset. Clear that mapping first.`,
          code: 'hudu_asset_already_mapped',
        };
      }

      const layoutScope = await getHuduLayoutImportScope(knex, tenant);
      const layoutMap = layoutScope.map;
      // F258: excluded layouts fail typed before any serial/tag work (FR8).
      if (huduAsset.asset_layout_id != null && isLayoutExcluded(layoutMap, huduAsset.asset_layout_id)) {
        return {
          success: false,
          error: `Hudu asset ${huduAsset.id} belongs to a layout marked "Don't import".`,
          code: 'layout_excluded',
        };
      }
      // Phase 3: a contact-owned layout holds People, not devices — the contact
      // sync owns it (by designation, or because an enabled contact sync explicitly
      // reads it), so the asset import must never create a device here.
      if (isContactOwnedLayout(layoutScope, huduAsset.asset_layout_id)) {
        return {
          success: false,
          error: `Hudu asset ${huduAsset.id} belongs to a layout imported as contacts.`,
          code: 'layout_contacts',
        };
      }

      // F261: a tenant-wide serial collision fails typed before anything is created.
      const serialConflict = await findSerialConflict(knex, tenant, huduAsset.primary_serial);
      if (serialConflict) {
        return {
          success: false,
          error: `An asset with serial number "${(huduAsset.primary_serial ?? '').trim()}" already exists: "${serialConflict.name}".`,
          code: 'serial_conflict',
          existing_asset_id: serialConflict.asset_id,
          existing_asset_name: serialConflict.name,
          ...(serialConflict.client_id ? { existing_client_id: serialConflict.client_id } : {}),
        };
      }

      // F315/F317: a configured custom slug only resolves when it's still in the
      // tenant's registry; a custom target additionally gets the Hudu field values
      // projected onto its fields_schema keys.
      const registryTypes = await listAssetTypes(knex, tenant);
      const assetType =
        huduAsset.asset_layout_id != null
          ? resolveAssetTypeForLayout(
              layoutMap,
              huduAsset.asset_layout_id,
              new Set(registryTypes.map((type) => type.slug))
            )
          : 'unknown';
      const customType = registryTypes.find((type) => type.slug === assetType && !type.is_builtin);
      const projection = customType
        ? projectHuduFieldsOntoSchema(customType.fields_schema, huduAsset.fields)
        : { attributes: {}, skipped: [] };

      const assetTag = await deriveHuduAssetTag(knex, tenant, {
        huduAssetId: huduAsset.id,
        primarySerial: huduAsset.primary_serial,
      });
      const status = huduImportAssetStatus();

      const asset = await createAssetInTransaction(knex, tenant, actorUserId, {
        asset_type: assetType,
        client_id: clientId,
        asset_tag: assetTag,
        name: huduAsset.name,
        status,
        serial_number: huduAsset.primary_serial ?? undefined,
        attributes: {
          ...projection.attributes,
          hudu_fields: buildHuduFieldsAttribute(huduAsset.fields),
          hudu_synced_at: new Date().toISOString(),
        },
      }, { requireCustomAttributes: false });

      const mapping = await setHuduAssetMappingRow(knex, tenant, {
        assetId: asset.asset_id,
        clientId,
        huduAssetId: huduAsset.id,
        huduCompanyId: assetsResult.huduCompanyId,
        metadata: {
          hudu_asset_name: huduAsset.name,
          asset_layout_id: huduAsset.asset_layout_id ?? null,
          asset_layout_name: huduAsset.asset_type ?? null,
          primary_serial: huduAsset.primary_serial ?? null,
          url: huduAsset.hudu_url ?? huduAsset.url ?? null,
        },
      }).catch(() => {
        throw new HuduImportMappingError('Unable to save the Hudu asset mapping. Please try again.');
      });
      if (mapping.ok === false) {
        throw new HuduImportMappingError(mapping.message);
      }

      // Hudu imports do not set warranty dates. Defer the creation event to
      // the owning transaction so a rollback also discards the event.
      const occurredAt = asset.created_at || new Date().toISOString();
      registerAfterCommit(knex, () => publishWorkflowEvent({
        eventType: 'ASSET_CREATED',
        payload: buildAssetCreatedPayload({
          assetId: asset.asset_id,
          clientId: asset.client_id || undefined,
          createdByUserId: actorUserId,
          createdAt: occurredAt,
          assetType: asset.asset_type,
          serialNumber: asset.serial_number,
        }),
        ctx: { tenantId: tenant, occurredAt, actor: { actorType: 'USER', actorUserId } },
      }), `ASSET_CREATED asset=${asset.asset_id}`);

      return {
        success: true,
        data: {
          asset_id: asset.asset_id,
          mapping_id: mapping.mapping.id,
          asset_tag: asset.asset_tag,
          asset_type: asset.asset_type,
          status: asset.status,
          ...(projection.skipped.length > 0 ? { projection_skipped: projection.skipped } : {}),
        },
      };
    });
  } catch (error) {
    if (error instanceof HuduConnectionChangedError) return connectionChangedFailure(error);
    return {
      success: false,
      error: toErrorMessage(error),
      code: error instanceof HuduImportMappingError ? 'mapping_failed' : 'create_failed',
    };
  }
}

/**
 * F217/F218: import every plain-unmatched Hudu asset (no mapping row, no
 * suggestion) for one mapped client, sequentially. Excluded-layout assets are
 * skipped (counted, F258). Per-item failures are isolated; a rate-limited Hudu
 * fetch stops the batch with the partial summary.
 */
export async function importUnmatchedHuduAssetsCore(
  tenant: string,
  actorUserId: string,
  clientId: string,
  binding?: HuduCompanyAssetsBinding
): Promise<HuduAssetBulkImportResult> {
  const summary: HuduAssetBulkImportSummary = { created: 0, skipped: 0, failed: [] };

  const result = await fetchHuduCompanyAssets(
    tenant, clientId, undefined, binding?.connectionVersion, binding?.huduCompanyId
  );
  if (result.state !== 'ok') {
    const failure = fetchFailure(result);
    return { ...failure, partial: summary };
  }

  const huduAssets = result.items;
  const { knex: db } = await createTenantKnex(tenant);
  const importable = await withHuduCompanyAssetsConnection(db, tenant, clientId, result, async (knex) => {
    const mappingRows = await getHuduAssetMappingRows(knex, tenant, {
      huduCompanyId: result.huduCompanyId,
    });
    const mappedHuduAssetIds = new Set(mappingRows.map((m) => m.external_entity_id));

    const algaAssets: AlgaMatcherAsset[] = await knex('assets')
      .where({ tenant, client_id: clientId })
      .select('asset_id', 'name as asset_name', 'serial_number');
    const suggestions = suggestHuduAssetMappings(
      huduAssets,
      algaAssets,
      mappingRows.map((m) => ({ asset_id: m.alga_entity_id, hudu_asset_id: m.external_entity_id }))
    );

    const unmatched = huduAssets.filter(
      (asset) => !mappedHuduAssetIds.has(String(asset.id)) && !suggestions.has(asset.id)
    );

    const layoutScope = await getHuduLayoutImportScope(knex, tenant);
    // Excluded AND contact-owned layouts are both skipped (counted): the first by
    // the admin's choice, the second because the contact sync reads it as People.
    const eligible = unmatched.filter(
      (asset) =>
        asset.asset_layout_id == null ||
        !(
          isLayoutExcluded(layoutScope.map, asset.asset_layout_id) ||
          isContactOwnedLayout(layoutScope, asset.asset_layout_id)
        )
    );
    summary.skipped = unmatched.length - eligible.length;
    return eligible;
  }).catch((error: unknown) => {
    if (error instanceof HuduConnectionChangedError) return connectionChangedFailure(error);
    throw error;
  });
  if (!Array.isArray(importable)) return { ...importable, partial: summary };

  for (const asset of importable) {
    const importResult = await importHuduAssetCore(tenant, actorUserId, clientId, asset.id, result);
    if (importResult.success) {
      summary.created += 1;
      continue;
    }
    const failure = importResult as HuduAssetImportFailure;
    if (failure.code === 'connection_changed') return { ...failure, partial: summary };
    if (failure.code === 'rate_limited') {
      logger.warn('[HuduAssetImportCore] bulk import stopped on rate limit', {
        tenant,
        clientId,
        created: summary.created,
        skipped: summary.skipped,
        failed: summary.failed.length,
      });
      return {
        success: false,
        error: failure.error,
        code: 'rate_limited',
        errorKind: 'rate_limited',
        partial: summary,
      };
    }
    summary.failed.push({
      huduAssetId: asset.id,
      error: failure.error,
      ...(failure.code ? { code: failure.code } : {}),
      ...(failure.existing_asset_name ? { existing_asset_name: failure.existing_asset_name } : {}),
    });
  }

  return { success: true, data: summary };
}
