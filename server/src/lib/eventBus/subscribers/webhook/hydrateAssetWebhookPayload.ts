import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '../../../db/db';
import type { HydratedEntityWebhookData } from '../entityWebhookSubscriber';

function toIsoOrString(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Hydrates asset identity fields (and opt-in-only commercial fields kept separate
 * from the default/filter payload) for non-delete asset webhook events.
 *
 * Explicit column selection ensures license keys or unrelated secret columns are
 * never read or emitted. Tolerates missing rows without failing delivery.
 */
export async function hydrateAssetWebhookPayload(
  tenantId: string,
  internalEvent: string,
  rawData: Record<string, unknown>,
): Promise<HydratedEntityWebhookData | null> {
  if (internalEvent === 'ASSET_DELETED') {
    return null;
  }

  const assetId = nonEmptyString(rawData.asset_id);
  if (!assetId) {
    return null;
  }

  try {
    const knex = await getConnection(tenantId);
    if (!knex || typeof knex !== 'function') {
      return null;
    }

    const row = await tenantDb(knex, tenantId)
      .table('assets')
      .where({ asset_id: assetId })
      .first<Record<string, unknown>>(
        'name',
        'asset_tag',
        'serial_number',
        'asset_type',
        'status',
        'location_id',
        'client_id',
        'created_at',
        'updated_at',
        'purchase_cost',
        'purchase_cost_currency',
        'purchase_date',
        'order_number',
        'vendor_id',
      );

    if (!row) {
      return null;
    }

    const baseFields: Record<string, unknown> = {};
    const name = nonEmptyString(row.name);
    const assetTag = nonEmptyString(row.asset_tag);
    const serialNumber = nonEmptyString(row.serial_number);
    const assetType = nonEmptyString(row.asset_type);
    const status = nonEmptyString(row.status);
    const locationId = nonEmptyString(row.location_id);
    const clientId = nonEmptyString(row.client_id);
    const createdAt = toIsoOrString(row.created_at);
    const updatedAt = toIsoOrString(row.updated_at);

    if (name !== undefined) baseFields.name = name;
    if (assetTag !== undefined) baseFields.asset_tag = assetTag;
    if (serialNumber !== undefined) baseFields.serial_number = serialNumber;
    if (assetType !== undefined) baseFields.asset_type = assetType;
    if (status !== undefined) baseFields.status = status;
    if (locationId !== undefined) baseFields.location_id = locationId;
    if (clientId !== undefined) baseFields.client_id = clientId;
    if (createdAt !== undefined) baseFields.created_at = createdAt;
    if (updatedAt !== undefined) baseFields.updated_at = updatedAt;

    const optInFields: Record<string, unknown> = {
      purchase_cost: toNullableNumber(row.purchase_cost),
      purchase_cost_currency: nonEmptyString(row.purchase_cost_currency) ?? null,
      purchase_date: toIsoOrString(row.purchase_date) ?? null,
      order_number: nonEmptyString(row.order_number) ?? null,
      vendor_id: nonEmptyString(row.vendor_id) ?? null,
    };

    return { baseFields, optInFields };
  } catch (error) {
    logger.warn('[AssetWebhookSubscriber] Failed to hydrate asset row; delivering domain event payload only', {
      tenantId,
      assetId,
      internalEvent,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    return null;
  }
}
