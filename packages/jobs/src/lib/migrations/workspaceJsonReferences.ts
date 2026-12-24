import type { Knex } from 'knex';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import type { ApplierContext } from './apply/context';

/**
 * Billing documents stored as JSON that name other records. A source identity
 * copied as it stands would point at nothing (or at the source installation),
 * so each one travels as a package reference and is resolved through the ledger
 * once every record exists.
 */
const DOCUMENTS: Readonly<Record<string, readonly string[]>> = {
  billing_contracts: ['origin'],
  tax_rates: ['conditions'],
  tax_rate_components: ['conditions'],
  client_billing_settings: ['credit_eligible_service_type_ids'],
  invoice_charges: ['manual_details', 'bundle'],
  invoice_time_links: ['snapshot'],
  quote_activities: ['details'],
  quote_decisions: ['selections'],
  hour_block_history: ['details'],
  return_events: ['details', 'documents'],
  purchase_orders: ['drop_ship_address'],
  sales_orders: ['ship_to'],
};

/** Rows the database refuses to change after they are written. Their documents are resolved while they are written. */
export const IMMUTABLE_ENTITIES: ReadonlySet<string> = new Set(['inventory_movements', 'return_events']);

/**
 * Every key a product writer stores an identity under; `workspaceJsonWriters.test.ts`
 * reads the writers and fails on one that is missing here.
 * `null`: an identity of something that deliberately stays behind; it is cleared.
 * `'text'`: an identifier another system issued. It names no Alga record and
 * travels as written, even when it happens to be a UUID.
 */
const KEYS: Readonly<Record<string, AmpEntityType | null | 'text'>> = {
  serviceId: 'services',
  service_id: 'services',
  contract_line_id: 'contract_lines',
  from_contract_line_id: 'contract_lines',
  to_contract_line_id: 'contract_lines',
  from_client_contract_id: 'client_contracts',
  to_client_contract_id: 'client_contracts',
  client_contract_id: 'client_contracts',
  contract_id: 'billing_contracts',
  tax_rate_id: 'tax_rates',
  item_id: 'invoice_charges',
  itemId: 'invoice_charges',
  source_item_id: 'invoice_charges',
  source_invoice_charge_id: 'invoice_charges',
  confirmed_overlap_item_ids: 'invoice_charges',
  detailItemIds: 'invoice_charge_details',
  invoice_id: 'invoices',
  source_invoice_id: 'invoices',
  converted_invoice_id: 'invoices',
  releasedInvoiceId: 'invoices',
  quote_id: 'quotes',
  source_quote_id: 'quotes',
  revised_quote_id: 'quotes',
  supersededByQuoteId: 'quotes',
  selected_optional_quote_item_ids: 'quote_items',
  deselected_optional_quote_item_ids: 'quote_items',
  decision_id: 'quote_decisions',
  contact_id: 'contacts',
  project_id: 'projects',
  document_id: 'documents',
  accepted_by: 'people',
  time_entry_ids: 'time_records',
  ticket_id: 'tickets',
  asset_id: 'assets',
  client_id: 'organizations',
  vendor_id: 'suppliers',
  so_id: 'sales_orders',
  salesOrderId: 'sales_orders',
  // Emailed links, delivery claims, quantity revisions, their mid-period adjustments and the custody of an asset are not carried.
  link_id: null,
  claim_id: null,
  adjustmentId: null,
  revisionId: null,
  custody_id: null,
  // Issued by the email provider, and by the quoting tool an order came from.
  message_id: 'text',
  external_quote_id: 'text',
  // Given by a manufacturer; a virtual machine's is often a UUID.
  serial_number: 'text',
  dead_unit_serial_number: 'text',
  replacement_serial_number: 'text',
};
/** Keys whose record type is named by a sibling key. */
const TYPED_KEYS: Readonly<Record<string, { type: string; targets: Readonly<Record<string, AmpEntityType>> }>> = {
  workItemId: { type: 'workItemType', targets: { ticket: 'tickets', project_task: 'work_items', ad_hoc: 'calendar_entries' } },
  parent_id: { type: 'parent_type', targets: { ticket: 'tickets', project: 'projects' } },
  material_ids: { type: 'parent_type', targets: { ticket: 'ticket_materials', project: 'project_materials' } },
};
/** Documents that are a bare list of identities. */
const LISTS: Readonly<Record<string, AmpEntityType>> = { credit_eligible_service_type_ids: 'service_types', documents: 'documents' };
export const jsonReferenceKeys: ReadonlySet<string> = new Set([...Object.keys(KEYS), ...Object.keys(TYPED_KEYS)]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const jsonReferenceDocuments = (entity: string): readonly string[] => DOCUMENTS[entity] ?? [];

type MapReference = (target: AmpEntityType, id: string) => string | null;

/** Rewrites every identity in one document. `unknown` reports one this build cannot place; it is cleared. */
export function mapJsonReferences(column: string, document: unknown, map: MapReference, unknown?: () => void): unknown {
  const reference = (target: AmpEntityType | null, value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(item => reference(target, item)).filter(item => item !== null);
    if (typeof value !== 'string') return walk(value);
    return target ? map(target, value) : null;
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.entries(record).map(([key, item]) => {
        if (Object.hasOwn(TYPED_KEYS, key)) {
          const { type, targets } = TYPED_KEYS[key];
          const target = targets[String(record[type])];
          return [key, target ? reference(target, item) : item === null ? null : (unknown?.(), Array.isArray(item) ? [] : null)];
        }
        if (!Object.hasOwn(KEYS, key)) return [key, walk(item)];
        const target = KEYS[key];
        return [key, target === 'text' ? item : reference(target, item)];
      }));
    }
    if (typeof value === 'string' && UUID.test(value)) { unknown?.(); return null; }
    return value;
  };
  return Object.hasOwn(LISTS, column) ? reference(LISTS[column], document) : walk(document);
}

/** The destination's own form of a packaged document. A record deleted at the source has no mapping and clears its link. */
export async function nativeJsonDocument(trx: Knex.Transaction, context: ApplierContext, column: string, packaged: unknown): Promise<unknown> {
  const document = JSON.parse(String(packaged));
  const wanted = new Map<string, [AmpEntityType, string]>();
  mapJsonReferences(column, document, (target, id) => { wanted.set(`${target} ${id}`, [target, id]); return id; });
  const resolved = new Map<string, string | null>();
  for (const [key, [target, id]] of wanted) resolved.set(key, await context.resolveReference(trx, target, id));
  return mapJsonReferences(column, document, (target, id) => resolved.get(`${target} ${id}`) ?? null);
}
