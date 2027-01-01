import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { HELD_BY_MSP_STATUS, type Asset, type IAssetCustody, type IAssetCustodyEvent } from '@alga-psa/types';
import type { ReceiveEquipmentInput } from '../schemas/assetCustody.schema';
import { createAssetInTransaction } from '../../actions/assetActions';
import { CustodyError } from './errors';
import { getAssetTypeBySlug } from '../assetTypeRegistry';
import { openCustody } from './openCustody';
import { reconcileAssetClientForTicket, type AssetClientAuthorizer } from './transferAsset';
import { resolveAssetMatch } from '../assetMatchResolver';

/**
 * Ticket intake core (design D4). Runs inside the caller's transaction. The wrapper (msp-composition
 * `receiveEquipment`) checks asset:create/update and ticket access; the required callback checks record-level
 * asset:update after resolving the existing or newly-created asset and before custody rows are written.
 *
 * Identity reuse (S44): `new_asset` first looks up an existing asset by serial then asset tag
 * (`resolveAssetMatch`). A single match is reused (see the client rule below); several matches
 * raise a CustodyError naming the candidates. MSP-owned assets are accepted whatever their client; a client-owned
 * asset on another client is refused (`client_mismatch`, details.transferable) unless `transfer_to_ticket_client`
 * is set, which moves it to the ticket's client after the asset:update check. This path never calls checkOut/checkIn: receiving into MSP
 * custody leaves any open checkout (the accountable holder) exactly as it is.
 *
 * NEVER writes stock, money or time. It writes assets (new item only), asset_associations,
 * asset_custody, asset_custody_events, asset_history and document associations. It deliberately does not
 * import @alga-psa/inventory or @alga-psa/billing, and does not call `createAssetAssociation`.
 */

export interface ReceiveEquipmentResult {
  asset: Pick<Asset, 'asset_id' | 'asset_tag' | 'name' | 'client_id' | 'asset_type'>;
  createdAsset: boolean;
  /** True when `new_asset` matched (serial, then asset tag) and the existing asset was used instead. */
  reusedExistingAsset?: boolean;
  custody: IAssetCustody;
  event: IAssetCustodyEvent;
  /** Set when an existing `active` asset became `held_by_msp`, for the post-commit ASSET_UPDATED publish. */
  assetStatusChange?: { assetId: string; before: string; after: string } | null;
}

/**
 * An attribute validation error is thrown as JSON with `attributes.<key>` paths. Re-throw it with each issue
 * mapped to the translated "Missing required asset field: {{field}}" key, naming the field by the label from
 * the type's fields_schema, so the dialog never shows an internal path. Anything else is returned unchanged.
 */
async function withAttributeFieldLabels(error: unknown, trx: Knex.Transaction, tenant: string, assetType: string): Promise<unknown> {
  if (!(error instanceof Error) || !error.message.startsWith('{')) return error;
  let parsed: { kind?: string; issues?: Array<{ path?: Array<string | number>; message?: string; code?: string }> };
  try {
    parsed = JSON.parse(error.message);
  } catch {
    return error;
  }
  if (parsed.kind !== 'validation' || !Array.isArray(parsed.issues)) return error;
  const entry = await getAssetTypeBySlug(trx, tenant, assetType).catch(() => null);
  const issues = parsed.issues.map((issue) => {
    if (issue.path?.[0] !== 'attributes') return issue;
    const key = String(issue.path[1] ?? '');
    const label = entry?.fields_schema?.find((f) => f.key === key)?.label;
    return label
      ? {
          ...issue,
          message: `Missing required asset field: ${label}.`,
          params: { messageKey: 'msp/assets:errors.asset.missingFieldNamed', messageParams: { field: label } },
        }
      : issue;
  });
  return new Error(JSON.stringify({ ...parsed, issues }));
}

export async function receiveEquipmentForTicket(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string,
  input: ReceiveEquipmentInput,
  authorizeAssetUpdate: AssetClientAuthorizer
): Promise<ReceiveEquipmentResult> {
  const db = tenantDb(trx, tenant);
  const ticket = await db
    .table('tickets')
    .where({ ticket_id: input.ticket_id })
    .select('ticket_id', 'ticket_number', 'client_id')
    .forUpdate() // serialises concurrent receives on this ticket (generated tags); tenant-keyed, Citus-safe
    .first();
  if (!ticket) throw new CustodyError('ticket_not_found', 'Ticket not found.');
  if (!ticket.client_id) {
    throw new CustodyError('ticket_has_no_client', 'This ticket has no client. Set a client before receiving equipment.');
  }

  let assetId = input.asset_id;
  let createdAsset = false;
  let reusedExistingAsset = false;
  let assetSummary: ReceiveEquipmentResult['asset'] | null = null;

  const match = input.new_asset
    ? await resolveAssetMatch(
        trx,
        tenant,
        { serialNumber: input.new_asset.serial_number, assetTag: input.new_asset.asset_tag },
        { keys: ['serial', 'asset_tag'] }
      )
    : null;

  if (match?.outcome === 'conflict') {
    const names = match.candidates.map((c) => `${c.displayName ?? 'Unnamed asset'} (${c.entityId})`).join(', ');
    throw new CustodyError(
      'asset_identity_conflict',
      `More than one existing asset matches this ${match.matchKey === 'serial' ? 'serial number' : 'asset tag'}: ${names}. Select the correct asset instead of creating a new one.`,
      { matchKey: match.matchKey, candidateAssetIds: match.candidates.map((c) => c.entityId) }
    );
  }

  if (match?.outcome === 'matched') {
    const existing = await db
      .table('assets')
      .where({ asset_id: match.assetId })
      .select('asset_id', 'asset_tag', 'name', 'client_id', 'ownership', 'asset_type')
      .first();
    if (!existing) throw new CustodyError('asset_not_found', 'Asset not found.');
    const { transferred } = await reconcileAssetClientForTicket(trx, tenant, actorUserId, existing, ticket, {
      transfer: input.transfer_to_ticket_client,
      authorize: authorizeAssetUpdate,
      message: `An existing asset (${existing.name ?? existing.asset_id}) already has this ${match.matchKey === 'serial' ? 'serial number' : 'asset tag'} but belongs to a different client than this ticket.`,
    });
    if (transferred) existing.client_id = ticket.client_id;
    assetId = existing.asset_id;
    reusedExistingAsset = true;
    const { ownership: _ownership, ...summary } = existing;
    assetSummary = summary;
  } else if (input.new_asset) {
    const n = input.new_asset;
    // New equipment participates in the tenant-wide sequence; a supplied
    // physical/scanned identifier is retained by createAssetInTransaction.
    const assetTag = n.asset_tag ?? '';
    // Intake creates a lightweight held asset: the dialog has no custom-field inputs, so do not require
    // every custom attribute. Any attributes that are supplied are still schema-validated.
    const created = await createAssetInTransaction(trx, tenant, actorUserId, {
      asset_type: n.asset_type,
      client_id: ticket.client_id,
      asset_tag: assetTag,
      name: n.name,
      status: HELD_BY_MSP_STATUS,
      ownership: 'client',
      serial_number: n.serial_number ?? undefined,
      manufacturer: n.manufacturer,
      model: n.model,
    } as any, { requireCustomAttributes: false }).catch(async (error: unknown) => {
      throw await withAttributeFieldLabels(error, trx, tenant, n.asset_type);
    });
    assetId = created.asset_id;
    createdAsset = true;
    assetSummary = {
      asset_id: created.asset_id,
      asset_tag: created.asset_tag,
      name: created.name,
      client_id: created.client_id,
      asset_type: created.asset_type,
    };
  }

  if (!match && input.asset_id) {
    const existing = await db
      .table('assets')
      .where({ asset_id: input.asset_id })
      .select('asset_id', 'client_id', 'ownership', 'name')
      .first();
    if (!existing) throw new CustodyError('asset_not_found', 'Asset not found.');
    await reconcileAssetClientForTicket(trx, tenant, actorUserId, existing, ticket, {
      transfer: input.transfer_to_ticket_client,
      authorize: authorizeAssetUpdate,
      message: `This asset (${existing.name ?? existing.asset_id}) belongs to a different client than this ticket.`,
    });
  }

  // For a new asset this check runs after creation but before custody rows are written; denial rolls the
  // newly-created asset back with the caller's transaction. Existing assets are checked at this same boundary.
  await authorizeAssetUpdate(assetId!);

  // openCustody enforces client match, open-episode and location/holder validity.
  const opened = await openCustody(trx, tenant, actorUserId, {
    asset_id: assetId!,
    ticket_id: input.ticket_id,
    purpose: input.purpose,
    location_id: input.location_id,
    bin: input.bin,
    holder_user_id: input.holder_user_id,
    next_action_party: input.next_action_party,
    next_action_note: input.next_action_note,
    follow_up_on: input.follow_up_on,
    condition_note: input.condition_note,
    accessories: input.accessories,
    document_ids: input.document_ids,
    occurred_at: input.occurred_at,
    note: input.note,
  });

  if (opened.event.document_ids.length) {
    await db.table('document_associations').insert(
      opened.event.document_ids.map((document_id) => ({
        tenant, document_id, entity_id: assetId!, entity_type: 'asset',
      }))
    ).onConflict(['tenant', 'document_id', 'entity_id', 'entity_type']).ignore();
  }

  if (!assetSummary) {
    const existing = await db
      .table('assets')
      .where({ asset_id: assetId })
      .select('asset_id', 'asset_tag', 'name', 'client_id', 'asset_type')
      .first();
    assetSummary = existing;
  }

  // Link asset to ticket directly (not via createAssetAssociation: that is a server action with its own auth).
  const already = await db
    .table('asset_associations')
    .where({ asset_id: assetId, entity_type: 'ticket', entity_id: input.ticket_id })
    .first('asset_id');
  if (!already) {
    await db.table('asset_associations').insert({
      tenant,
      asset_id: assetId,
      entity_id: input.ticket_id,
      entity_type: 'ticket',
      relationship_type: 'affected',
      created_by: actorUserId,
      created_at: new Date().toISOString(),
    });
  }

  return { asset: assetSummary!, createdAsset, reusedExistingAsset, custody: opened.custody, event: opened.event, assetStatusChange: opened.assetStatusChange };
}
