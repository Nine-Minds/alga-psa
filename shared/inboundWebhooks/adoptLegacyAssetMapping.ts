import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { tenantDb } from '@alga-psa/db';
import { inboundAssetMappingNamespace } from './assetMappingNamespace';

/**
 * Webhook asset mappings used to be keyed by the raw slug (plain payloads) or by
 * the RMM provider name shared with native integrations (device snapshots).
 * Neither key says who sent the data, so a legacy row moves to the webhook's
 * namespace only when the server-written delivery log proves this webhook
 * created the asset. Anything short of proof leaves the row and asset alone.
 */
export type LegacyAssetFeed =
  | { kind: 'plain' }
  | { kind: 'snapshot'; provider: string; realm: string };

export interface AdoptLegacyAssetMappingInput {
  tenant: string;
  webhookSlug: string;
  /** The delivery being processed; it names the current sender. */
  deliveryId: string;
  externalId: string;
  feed: LegacyAssetFeed;
}

type MappingRow = { id: string; alga_entity_id: string; metadata: Record<string, unknown> | null };

type SkipReason =
  | 'sender_unknown'
  | 'asset_missing'
  | 'creation_evidence_missing'
  | 'other_webhook_delivery'
  | 'native_integration_present';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function adoptLegacyAssetMapping(
  trx: Knex.Transaction,
  input: AdoptLegacyAssetMappingInput,
): Promise<void> {
  const { tenant, webhookSlug, deliveryId, externalId, feed } = input;
  const db = tenantDb(trx, tenant);
  const namespace = inboundAssetMappingNamespace(webhookSlug);
  const realm = feed.kind === 'snapshot' ? feed.realm : null;

  const mappings = (integrationType: string) => db.table('tenant_external_entity_mappings')
    .where({
      integration_type: integrationType,
      alga_entity_type: 'asset',
      external_entity_id: externalId,
    })
    .modify(query => {
      if (realm === null) query.whereNull('external_realm_id');
      else query.where('external_realm_id', realm);
    });
  const alreadyMapped = async () => Boolean(await mappings(namespace).first('id'));

  if (await alreadyMapped()) return;

  const legacy: MappingRow | undefined = await mappings(feed.kind === 'snapshot' ? feed.provider : webhookSlug)
    .whereNull('deleted_at')
    .forUpdate()
    .first('id', 'alga_entity_id', 'metadata');
  // A concurrent delivery may have moved the row while this one waited on it.
  if (!legacy || await alreadyMapped()) return;

  const sender: { inbound_webhook_id: string | null } | undefined = await db.table('inbound_webhook_deliveries')
    .where({ delivery_id: deliveryId, auth_status: 'verified' })
    .first('inbound_webhook_id');
  const webhookId = sender?.inbound_webhook_id ?? null;

  const skipReason = await findSkipReason(trx, { tenant, webhookId, externalId, feed, legacy });
  if (skipReason) {
    logger.warn('[inboundWebhooks] Legacy asset mapping not adopted', {
      tenant,
      webhookId,
      externalId,
      mappingId: legacy.id,
      reason: skipReason,
    });
    return;
  }

  await db.table('tenant_external_entity_mappings')
    .where({ id: legacy.id })
    .update({ integration_type: namespace, updated_at: trx.fn.now() });

  if (feed.kind === 'snapshot') {
    // Native integration operations treat these columns as device identity.
    // Cleared here so a delete delivery, which only retires, clears them too.
    await db.table('assets')
      .where({ asset_id: legacy.alga_entity_id })
      .update({ rmm_device_id: null, rmm_organization_id: null });
  }
}

async function findSkipReason(
  trx: Knex.Transaction,
  args: {
    tenant: string;
    webhookId: string | null;
    externalId: string;
    feed: LegacyAssetFeed;
    legacy: MappingRow;
  },
): Promise<SkipReason | null> {
  const { tenant, webhookId, externalId, feed, legacy } = args;
  const db = tenantDb(trx, tenant);
  const assetId = legacy.alga_entity_id;

  if (!webhookId) return 'sender_unknown';

  const asset = await db.table('assets').where({ asset_id: assetId }).forUpdate().first('asset_id');
  if (!asset) return 'asset_missing';

  if (feed.kind === 'snapshot') {
    const native = await db.table('rmm_integrations')
      .where({ provider: feed.provider })
      .first('integration_id');
    if (native) return 'native_integration_present';
  }

  const creation = db.table('inbound_webhook_deliveries')
    .where({
      inbound_webhook_id: webhookId,
      auth_status: 'verified',
      dispatch_status: 'dispatched',
    })
    .whereRaw("handler_outcome->>'entity_type' = 'asset'")
    .whereRaw("handler_outcome->>'entity_id' = ?", [assetId])
    .whereRaw("handler_outcome->>'external_id' = ?", [externalId]);

  if (feed.kind === 'plain') {
    // The plain path wrote the creating delivery onto the mapping, on create only.
    const createdBy = legacy.metadata?.delivery_id;
    if (legacy.metadata?.source !== 'inbound_webhook'
      || typeof createdBy !== 'string' || !UUID_PATTERN.test(createdBy)) {
      return 'creation_evidence_missing';
    }
    creation.where({ delivery_id: createdBy });
  } else {
    // An `updated` outcome is no proof: the old path could update a native asset.
    creation
      .whereRaw("handler_outcome->'metadata'->>'rmm' = 'true'")
      .whereRaw("handler_outcome->'metadata'->>'action' = 'created'");
  }
  if (!await creation.first('delivery_id')) return 'creation_evidence_missing';

  // Deleting a webhook nulls its id on deliveries, so a null sender is another sender.
  const other = await db.table('inbound_webhook_deliveries')
    .whereRaw("handler_outcome->>'entity_id' = ?", [assetId])
    .whereRaw('inbound_webhook_id IS DISTINCT FROM ?', [webhookId])
    .first('delivery_id');
  return other ? 'other_webhook_delivery' : null;
}
