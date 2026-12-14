import { Knex } from 'knex';
import { tenantDb, withTransaction, admitOperationalWrite } from '@alga-psa/db';
import { IStockUnit, CreateAssetInput, AssetOwnership } from '@alga-psa/types';
import { createAsset } from '@alga-psa/assets/actions';
import { resolveAssetMatch } from '@alga-psa/assets/lib/assetMatchResolver';
import { checkIn, checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import { buildDefaultAssetSeeds } from './assetDefaultMetadata';

/**
 * A condition on the asset side of a delivery that the user should hear about (identity conflict,
 * deployment checkout refused). Callers already treat asset-link failures as warnings, never an unwind;
 * they show this error's message verbatim instead of the generic "asset creation failed" text.
 */
export class DeliveredAssetWarning extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeliveredAssetWarning';
  }
}

/** A delivered serialized unit awaiting post-commit asset creation (F029). */
export interface PendingAssetLink {
  unit: IStockUnit;
  serviceId: string;
  serviceName: string;
  clientId: string;
  /**
   * Product make (service_catalog.manufacturer). Seeds the created asset's
   * `manufacturer` column so the delivery preserves the product's make.
   */
  manufacturer?: string | null;
  /**
   * Ticket/project the delivery was installed on. When set, the created asset is also
   * associated with that entity (asset_associations) so it shows up in its asset section.
   */
  parentType?: 'ticket' | 'project';
  parentId?: string;
  /** User credited with the association; falls back to the tenant's earliest user. */
  createdBy?: string | null;
  /**
   * Per-delivery ownership override. Wins over the product's default_asset_ownership,
   * which in turn wins over 'client'. Null/undefined means "no override".
   */
  assetOwnership?: AssetOwnership | null;
  /**
   * Checkout source for the end-user deployment checkout: 'staging' when the install came from a project
   * staging line, 'delivery' otherwise. The contact comes from the parent ticket/project
   * (`contact_name_id`); with no parent or no contact there is no checkout.
   */
  checkoutSource?: 'delivery' | 'staging';
  /**
   * The ticket/project material this delivery belongs to. Written into the deployment checkout's note so an
   * undo of that material can find the checkout this delivery opened (see `unwindDeliveredAsset`).
   */
  materialId?: string;
}

/** Note stamped on the deployment checkout a delivery opens; `unwindDeliveredAsset` matches on it. */
function deliveryCheckoutNote(parentType: 'ticket' | 'project', materialId: string): string {
  return `Deployed by ${parentType} material ${materialId}`;
}

export interface UnwindDeliveredAssetInput {
  unitId: string;
  parentType: 'ticket' | 'project';
  parentId: string;
  /** The ticket/project material whose delivery is being undone. */
  materialId: string;
}

/**
 * Undo the asset side of a ticket/project material delivery whose material line is being
 * removed (material delete, undo install, restock of an unbilled line). The stock side is
 * restored by the caller.
 *
 * - The asset's association with the ticket/project (asset section) is removed.
 * - The deployment checkout THIS delivery opened (source 'delivery'/'staging', still open, noted with the
 *   material, opened at or after the consume movement) is checked in through the checkout engine, whether or
 *   not the asset is retired below. A checkout held by anyone else, or opened by something else, is untouched.
 * - When the unit's asset was created BY this delivery (still linked to the unit and created
 *   after the delivery's consume movement), it is retired and unlinked from the unit. A wrong
 *   serial can only be fixed by remove + re-add, and every delivery creates a new asset, so
 *   leaving it active on the client would pile up duplicates. Assets that predate the delivery
 *   (e.g. an RMA asset carried over to the unit, or an existing asset the delivery matched by serial
 *   and reused, S44) are left as they are: only the association is removed.
 *
 * No-op when the unit never produced an asset.
 */
export async function unwindDeliveredAsset(
  trx: Knex.Transaction,
  tenant: string,
  input: UnwindDeliveredAssetInput,
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const unit = await db.table('stock_units')
    .where({ unit_id: input.unitId })
    .select('asset_id')
    .first();
  const assetId = (unit as { asset_id?: string | null } | undefined)?.asset_id;
  if (!assetId) return;
  await db.table('asset_associations')
    .where({ asset_id: assetId, entity_id: input.parentId, entity_type: input.parentType })
    .delete();

  const delivery = await db.table('stock_movements')
    .where({
      unit_id: input.unitId,
      movement_type: 'consume',
      source_doc_type: `${input.parentType}_material`,
      source_doc_id: input.materialId,
    })
    .orderBy('created_at', 'desc')
    .first('created_at');
  const asset = await db.table('assets')
    .where({ asset_id: assetId, stock_unit_id: input.unitId })
    .first('created_at');
  if (!delivery?.created_at) return;

  // Check in the deployment checkout this delivery opened, before any retire, so the ledger is closed by the
  // engine (checkouts are append-only) and a retired asset never keeps an open holder.
  const deliveryCheckout = await db.table('checkouts')
    .where({
      item_kind: 'asset',
      item_id: assetId,
      checkout_note: deliveryCheckoutNote(input.parentType, input.materialId),
    })
    .whereNull('checked_in_at')
    .whereIn('source', ['delivery', 'staging'])
    .where('checked_out_at', '>=', delivery.created_at)
    .first('checkout_id');
  if (deliveryCheckout) {
    await checkIn(trx, tenant, deliveryCheckout.checkout_id as string, {
      note: 'Delivery undone',
    });
  }

  if (!asset?.created_at) return;
  if (new Date(asset.created_at).getTime() < new Date(delivery.created_at).getTime()) return;

  await admitOperationalWrite(trx, tenant, 'assets', 'asset-unwind-delivery');
  await db.table('assets')
    .where({ asset_id: assetId })
    .update({ status: 'retired', stock_unit_id: null, updated_at: trx.fn.now() });
  await db.table('stock_units')
    .where({ unit_id: input.unitId })
    .update({ asset_id: null, updated_at: trx.fn.now() });
}

async function createDeliveredAsset(
  db: Knex,
  tenant: string,
  p: PendingAssetLink,
): Promise<{ asset_id: string }> {
  const serial = p.unit.serial_number || p.unit.unit_id;
  // F026: the product's configured default asset type, falling back to 'unknown'.
  // Alongside it, the product's default spec metadata seeds the extension row so
  // delivered assets start out filled out (QuickAddAsset "unknown" fill semantics).
  const settings = await db('product_inventory_settings')
    .where({ tenant, service_id: p.serviceId })
    .select('default_asset_type', 'default_asset_metadata', 'default_asset_ownership')
    .first();
  const assetType = (settings?.default_asset_type as string | null | undefined)?.trim() || 'unknown';
  const { base: specBase, extension } = buildDefaultAssetSeeds(
    assetType,
    (settings?.default_asset_metadata as Record<string, unknown> | null | undefined) ?? null,
  );
  // The one ownership rule: per-delivery override ?? product default ?? 'client'.
  const ownership: AssetOwnership =
    p.assetOwnership ?? (settings?.default_asset_ownership as AssetOwnership | null | undefined) ?? 'client';
  const manufacturer = p.manufacturer?.trim();
  const req: CreateAssetInput & Record<string, unknown> = {
    asset_type: assetType,
    ...(ownership === 'msp' ? {} : { client_id: p.clientId }),
    // Delivery supplies inventory identity, not a scanned physical asset tag.
    // Omit asset_tag so the shared tenant sequence assigns the physical label.
    name: p.serviceName ? `${p.serviceName} ${serial}`.trim() : serial,
    status: 'active',
    ownership,
    serial_number: p.unit.serial_number || undefined,
    ...(manufacturer ? { manufacturer } : {}),
    ...(typeof p.unit.mac_address === 'string' && p.unit.mac_address.trim()
      ? { attributes: { mac_address: p.unit.mac_address } }
      : {}),
    ...(p.unit.warranty_expires_at
      ? { warranty_end_date: new Date(p.unit.warranty_expires_at as any).toISOString() }
      : {}),
  } as CreateAssetInput & Record<string, unknown>;
  // Seed the built-in type's extension row (workstation/server/...) from the product defaults.
  if (extension) {
    req[assetType] = extension;
  }
  // Spec values that target base asset columns (e.g. Model on assets.model for
  // types whose extension table has no model column).
  for (const [column, value] of Object.entries(specBase)) {
    req[column] = value;
  }
  // createAsset is an ABAC-respecting server action; it runs in its own transaction.
  const asset = await createAsset(req);
  if (!asset || !('asset_id' in asset)) {
    const error = asset as { actionError?: string; permissionError?: string; messageKey?: string } | null;
    throw Object.assign(new Error(error?.actionError ?? error?.permissionError ?? 'Asset creation did not return an asset'), { messageKey: error?.messageKey });
  }
  return { asset_id: asset.asset_id };
}

/**
 * Create a managed asset for a delivered serialized unit and wire the bidirectional
 * link (assets.service_id + assets.stock_unit_id, and the stock_units.asset_id
 * back-pointer). Carries serial + warranty. See design §6.B.5 (F085/F086).
 *
 * Runs AFTER the stock transaction has committed (F029): createAsset commits in its
 * own transaction, so creating it mid-flight orphaned assets when the stock work
 * rolled back. The link updates get their own short transaction; a failure here is
 * surfaced to the caller as a warning, never an unwind of the delivery.
 */
export async function createAndLinkDeliveredAsset(
  db: Knex,
  tenant: string,
  p: PendingAssetLink,
): Promise<string | null> {
  // S44: look for an existing asset first (serial, then tag; delivery has no scanned tag). A single match is
  // reused instead of minting a duplicate; several matches create nothing and surface as a warning.
  const match = await resolveAssetMatch(
    db,
    tenant,
    { serialNumber: p.unit.serial_number },
    { keys: ['serial', 'asset_tag'] },
  );
  if (match.outcome === 'conflict') {
    const names = match.candidates.map((c) => `${c.displayName ?? 'Unnamed asset'} (${c.entityId})`).join(', ');
    throw new DeliveredAssetWarning(
      `Several existing assets match serial ${p.unit.serial_number}: ${names}. The delivery succeeded; link the correct asset manually.`,
    );
  }
  let asset: { asset_id: string };
  if (match.outcome === 'matched') {
    const existing = await db('assets')
      .where({ tenant, asset_id: match.assetId })
      .select('asset_id', 'client_id', 'ownership', 'stock_unit_id')
      .first();
    if (!existing) throw new Error('Matched asset not found');
    if (existing.ownership !== 'msp' && existing.client_id && existing.client_id !== p.clientId) {
      throw new DeliveredAssetWarning(
        `An existing asset with serial ${p.unit.serial_number} belongs to a different client. The delivery succeeded; link the correct asset manually.`,
      );
    }
    if (existing.stock_unit_id && existing.stock_unit_id !== p.unit.unit_id) {
      throw new DeliveredAssetWarning(
        `The existing asset with serial ${p.unit.serial_number} is already linked to another stock unit. The delivery succeeded; link the correct asset manually.`,
      );
    }
    asset = { asset_id: existing.asset_id };
  } else {
    asset = await createDeliveredAsset(db, tenant, p);
  }

  await withTransaction(db, async (trx: Knex.Transaction) => {
    await admitOperationalWrite(trx, tenant, 'assets', 'asset-link-unit');
    await trx('assets')
      .where({ tenant, asset_id: asset.asset_id })
      .update({ service_id: p.serviceId, stock_unit_id: p.unit.unit_id, updated_at: trx.fn.now() });
    await trx('stock_units')
      .where({ tenant, unit_id: p.unit.unit_id })
      .update({ asset_id: asset.asset_id, updated_at: trx.fn.now() });

    // Ticket/project installs show the delivered unit in their asset section: associate
    // the new asset with the parent (mirrors shared associateAssetWithTicket, extended
    // to projects). created_by is NOT NULL, so fall back to the tenant's earliest user.
    if (p.parentType && p.parentId) {
      const db = tenantDb(trx, tenant);
      let createdBy = p.createdBy ?? null;
      if (!createdBy) {
        const auditUser = await db.table('users').orderBy('created_at', 'asc').first('user_id');
        createdBy = (auditUser as { user_id?: string } | undefined)?.user_id ?? null;
      }
      if (createdBy) {
        try {
          await db.table('asset_associations').insert({
            tenant,
            asset_id: asset.asset_id,
            entity_id: p.parentId,
            entity_type: p.parentType,
            relationship_type: 'affected',
            created_by: createdBy,
            created_at: trx.fn.now(),
          });
        } catch (error: any) {
          // A concurrent association for the same (asset, entity) is fine.
          if (error?.code !== '23505') throw error;
        }
      }
    }
  });

  if (p.parentType && p.parentId) {
    const { revalidatePath } = await import('next/cache');
    const base = p.parentType === 'ticket' ? '/msp/tickets' : '/msp/projects';
    revalidatePath(`${base}/${p.parentId}`);
    revalidatePath('/msp/assets');
  }

  await checkOutDeployedAsset(db, tenant, asset.asset_id, p);

  return asset.asset_id;
}

/**
 * F098: deploy the delivered asset to the parent's end-user contact through the checkout engine.
 * - Contact = tickets.contact_name_id / projects.contact_name_id of the parent. No parent or no contact: no
 *   checkout (nothing to attribute it to).
 * - Already open to the same contact: no change. Open to anyone else: left alone (no transfer); the accountable
 *   holder is never silently reassigned by a delivery. Both are silent no-ops.
 * - An engine refusal (e.g. contact of another client) is surfaced as a warning; the delivery is not unwound.
 */
async function checkOutDeployedAsset(
  db: Knex,
  tenant: string,
  assetId: string,
  p: PendingAssetLink,
): Promise<void> {
  if (!p.parentType || !p.parentId) return;
  const parent = await tenantDb(db, tenant)
    .table(p.parentType === 'ticket' ? 'tickets' : 'projects')
    .where(p.parentType === 'ticket' ? { ticket_id: p.parentId } : { project_id: p.parentId })
    .first('contact_name_id');
  const contactId = (parent as { contact_name_id?: string | null } | undefined)?.contact_name_id ?? null;
  if (!contactId) return;

  const open = await tenantDb(db, tenant)
    .table('checkouts')
    .where({ item_kind: 'asset', item_id: assetId })
    .whereNull('checked_in_at')
    .whereNot({ state: 'requested' })
    .first('checkout_id');
  if (open) return;

  try {
    await checkOut(
      db,
      tenant,
      { kind: 'asset', id: assetId },
      { kind: 'contact', id: contactId },
      {
        source: p.checkoutSource ?? 'delivery',
        actorUserId: p.createdBy ?? null,
        ...(p.materialId && p.parentType ? { note: deliveryCheckoutNote(p.parentType, p.materialId) } : {}),
      },
    );
  } catch (e) {
    throw new DeliveredAssetWarning(
      `The asset was linked, but checking it out to the end user failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
