import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import type { LabelRequestContext } from '@alga-psa/types';

/**
 * The parts of a product label that belong to the PRINT, not to the product: where the stock being
 * labelled sits, and who the print is for.
 *
 * Both are inventory data, so the gate is `inventory:read` — a billing caller with only `service:read`
 * prints a product label without them rather than being refused. The For line reads a record of its own,
 * so it additionally needs that record's grant (`sales_order:read`, `stock_transfer:read`): a warehouse
 * role with `inventory:read` alone must not learn a client name off an order the app refuses it.
 * Read-only; called by the composition root only (the provider never sees a print context).
 *
 * - storage location: the subject's own `locationId` (the Stock Overview filter, the PO receive
 *   location), falling back to the product's `default_location_id`. Named "storage location" so a bin
 *   can be appended to it later.
 * - For line: who the labels are for — "{client} · {SO number}" when printing from a sales order, the
 *   destination location when printing from a transfer. The renderer prefixes it ("For ..."), so this is
 *   the bare phrase, never a sentence of its own.
 */

export interface ProductLabelPrintSubject {
  recordId: string;
  /** Where this label's stock is; absent falls back to the product's default location. */
  locationId?: string;
}

/** Request-level origin of the print: one sales order OR one transfer, never both. */
export interface ProductLabelPrintOrigin {
  salesOrderId?: string;
  transferId?: string;
}

export interface ProductLabelPrintParts {
  storageLocation: string | null;
  forLine: string | null;
}

const trimmed = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > 0 ? text : null;
};

/** One entry per subject, in the same order; every field null when nothing applies or nothing is readable. */
export async function getProductLabelPrintParts(
  context: LabelRequestContext,
  subjects: ReadonlyArray<ProductLabelPrintSubject>,
  origin: ProductLabelPrintOrigin = {}
): Promise<ProductLabelPrintParts[]> {
  const empty: ProductLabelPrintParts = { storageLocation: null, forLine: null };
  if (subjects.length === 0) return [];
  if (!(await hasPermission(context.user, 'inventory', 'read'))) {
    return subjects.map(() => ({ ...empty }));
  }

  const { knex } = await createTenantKnex(context.tenant);
  const facade = tenantDb(knex, context.tenant);

  // Default locations for the subjects that name none of their own.
  const needDefault = Array.from(
    new Set(subjects.filter((subject) => !subject.locationId).map((subject) => subject.recordId))
  );
  const defaultByProduct = new Map<string, string>();
  if (needDefault.length > 0) {
    const rows = (await facade
      .table('product_inventory_settings')
      .whereIn('service_id', needDefault)
      .whereNotNull('default_location_id')
      .select('service_id', 'default_location_id')) as Array<{ service_id: string; default_location_id: string }>;
    for (const row of rows) defaultByProduct.set(row.service_id, row.default_location_id);
  }

  const locationIds = Array.from(
    new Set(
      subjects
        .map((subject) => subject.locationId ?? defaultByProduct.get(subject.recordId))
        .filter((id): id is string => Boolean(id))
    )
  );
  const locationNames = new Map<string, string>();
  if (locationIds.length > 0) {
    const rows = (await facade
      .table('stock_locations')
      .whereIn('location_id', locationIds)
      .select('location_id', 'name')) as Array<{ location_id: string; name: string | null }>;
    for (const row of rows) {
      const name = trimmed(row.name);
      if (name) locationNames.set(row.location_id, name);
    }
  }

  const forLine = await resolveForLine(context, facade, origin);

  return subjects.map((subject) => {
    const locationId = subject.locationId ?? defaultByProduct.get(subject.recordId) ?? null;
    return {
      storageLocation: locationId ? locationNames.get(locationId) ?? null : null,
      forLine,
    };
  });
}

async function resolveForLine(
  context: LabelRequestContext,
  facade: ReturnType<typeof tenantDb>,
  origin: ProductLabelPrintOrigin
): Promise<string | null> {
  if (origin.salesOrderId) {
    if (!(await hasPermission(context.user, 'sales_order', 'read'))) return null;
    const query = facade
      .table('sales_orders as so')
      .where('so.so_id', origin.salesOrderId)
      .select('so.so_number', 'c.client_name');
    facade.tenantJoin(query, 'clients as c', 'so.client_id', 'c.client_id', { type: 'left' });
    const row = (await query.first()) as { so_number: string | null; client_name: string | null } | undefined;
    if (!row) return null;
    const parts = [trimmed(row.client_name), trimmed(row.so_number)].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : null;
  }
  if (origin.transferId) {
    if (!(await hasPermission(context.user, 'stock_transfer', 'read'))) return null;
    const query = facade
      .table('stock_transfers as st')
      .where('st.transfer_id', origin.transferId)
      .select('l.name as destination');
    facade.tenantJoin(query, 'stock_locations as l', 'st.to_location_id', 'l.location_id', { type: 'left' });
    const row = (await query.first()) as { destination: string | null } | undefined;
    // The destination alone: the label already reads "For ...", so "To Van 3" would print "For To Van 3".
    return trimmed(row?.destination);
  }
  return null;
}
