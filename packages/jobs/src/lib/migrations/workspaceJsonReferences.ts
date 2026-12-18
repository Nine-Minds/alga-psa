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
};

/** `null`: an identity of something that deliberately stays behind; it is cleared. */
const KEYS: Readonly<Record<string, AmpEntityType | null>> = {
  serviceId: 'services',
  service_id: 'services',
  contract_line_id: 'contract_lines',
  from_contract_line_id: 'contract_lines',
  to_contract_line_id: 'contract_lines',
  from_client_contract_id: 'client_contracts',
  to_client_contract_id: 'client_contracts',
  client_contract_id: 'client_contracts',
  contract_id: 'billing_contracts',
  item_id: 'invoice_charges',
  source_item_id: 'invoice_charges',
  source_invoice_charge_id: 'invoice_charges',
  confirmed_overlap_item_ids: 'invoice_charges',
  detailItemIds: 'invoice_charge_details',
  invoice_id: 'invoices',
  source_invoice_id: 'invoices',
  converted_invoice_id: 'invoices',
  quote_id: 'quotes',
  source_quote_id: 'quotes',
  revised_quote_id: 'quotes',
  selected_optional_quote_item_ids: 'quote_items',
  deselected_optional_quote_item_ids: 'quote_items',
  decision_id: 'quote_decisions',
  contact_id: 'contacts',
  project_id: 'projects',
  document_id: 'documents',
  // Emailed links, delivery claims, materials and sales orders are not carried.
  link_id: null,
  claim_id: null,
  material_ids: null,
  so_id: null,
};
const WORK_ITEMS: Readonly<Record<string, AmpEntityType>> = { ticket: 'tickets', project_task: 'work_items', ad_hoc: 'calendar_entries' };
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
        if (key === 'workItemId') {
          const target = WORK_ITEMS[String(record.workItemType)];
          return [key, target ? reference(target, item) : item === null ? null : (unknown?.(), null)];
        }
        return [key, Object.hasOwn(KEYS, key) ? reference(KEYS[key], item) : walk(item)];
      }));
    }
    if (typeof value === 'string' && UUID.test(value)) { unknown?.(); return null; }
    return value;
  };
  return column === 'credit_eligible_service_type_ids' ? reference('service_types', document) : walk(document);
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
