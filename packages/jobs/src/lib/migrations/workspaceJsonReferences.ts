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
  invoices: ['custom_field_values'],
  invoice_charge_details: ['effective_pricing'],
  usage_measurement_revisions: ['pricing'],
  external_tax_imports: ['details'],
  contract_service_defaults: ['details'],
  work_boards: ['list_view'],
  workspaces: ['settings', 'ticket_display'],
  checklist_rules: ['organizations', 'applies_when'],
  availability: ['configuration'],
  contract_templates: ['guidance'],
  contract_template_service_defaults: ['details'],
  marketplace_supplier_offers: ['metadata'],
  marketplace_offer_costs: ['metadata'],
  marketplace_pricing_policies: ['metadata'],
  marketplace_pricing_policy_versions: ['metadata'],
  marketplace_pricing_assignments: ['metadata'],
  marketplace_pricing_decisions: ['payload'],
  marketplace_pricing_publications: ['impact', 'metadata'],
  marketplace_pricing_review_issues: ['details'],
  marketplace_quantity_links: ['metadata'],
  marketplace_reconciliation_issues: ['details', 'provenance', 'last_good_evidence'],
  marketplace_reconciliation_issue_events: ['details'],
  marketplace_invoice_evidence: ['quantity_links'],
  marketplace_renewal_rules: ['metadata'],
};

/**
 * Rows the database refuses to change after they are written, and usage prices, of which one
 * configuration has several. Their documents are resolved while they are written. So are those of the
 * marketplace rules an import switches off, which it adds a note to.
 */
export const IMMUTABLE_ENTITIES: ReadonlySet<string> = new Set(['inventory_movements', 'return_events', 'usage_measurement_revisions',
  'marketplace_pricing_assignments', 'marketplace_quantity_links', 'marketplace_renewal_rules']);

/**
 * Records of one of several types. The document does not say which, so the exporter looks the
 * identity up; in the package it begins with its type.
 */
export const LOOKED_UP_TARGETS = {
  revisionId: ['unit_pricing_revisions', 'assignment_unit_pricing_revisions'],
  adjustmentId: ['unit_adjustment_segments', 'unit_adjustments'],
  contractedRevisionId: ['unit_pricing_revisions', 'assignment_unit_pricing_revisions'],
  settledAdjustmentId: ['unit_adjustment_segments', 'unit_adjustments'],
  settledAdjustmentIds: ['unit_adjustment_segments', 'unit_adjustments'],
  adjustmentSourceId: ['unit_adjustment_segments', 'unit_adjustments', 'unit_pricing_revisions', 'assignment_unit_pricing_revisions', 'discounts'],
} as const satisfies Readonly<Record<string, readonly AmpEntityType[]>>;

/**
 * Every key a product writer stores an identity under; `workspaceJsonWriters.test.ts`
 * reads the writers and fails on one that is missing here.
 * `null`: an identity of something that deliberately stays behind; it is cleared.
 * `'text'`: an identifier another system issued. It names no Alga record and
 * travels as written, even when it happens to be a UUID.
 * A list: see `LOOKED_UP_TARGETS`.
 */
const KEYS: Readonly<Record<string, AmpEntityType | null | 'text' | readonly AmpEntityType[]>> = {
  ...LOOKED_UP_TARGETS,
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
  quote_item_id: 'quote_items',
  decision_id: 'quote_decisions',
  contact_id: 'contacts',
  project_id: 'projects',
  document_id: 'documents',
  accepted_by: 'people',
  time_entry_ids: 'time_records',
  ticket_id: 'tickets',
  asset_id: 'assets',
  client_id: 'organizations',
  old_client_id: 'organizations',
  new_client_id: 'organizations',
  location_id: 'locations',
  vendor_id: 'suppliers',
  so_id: 'sales_orders',
  salesOrderId: 'sales_orders',
  catalogPriceId: 'service_prices',
  config_id: 'contract_line_service_configs',
  rolledBackBy: 'people',
  // Marketplace pricing: calculations, what a publication changed, and what a review found.
  clientId: 'organizations', activeClientIds: 'organizations', candidateClientIds: 'organizations',
  clientContractId: 'client_contracts', targetClientContractId: 'client_contracts', activeClientContractIds: 'client_contracts',
  contractLineId: 'contract_lines',
  configId: 'contract_line_service_configs',
  contractId: 'billing_contracts',
  bindingId: 'marketplace_quantity_links', bindingIds: 'marketplace_quantity_links', overlappingBindingIds: 'marketplace_quantity_links',
  supplierOfferId: 'marketplace_supplier_offers',
  costEntryId: 'marketplace_offer_costs',
  policyId: 'marketplace_pricing_policies', pricingPolicyId: 'marketplace_pricing_policies',
  policyVersionId: 'marketplace_pricing_policy_versions', pricingPolicyVersionId: 'marketplace_pricing_policy_versions', priorPolicyVersionId: 'marketplace_pricing_policy_versions', actualPolicyVersionId: 'marketplace_pricing_policy_versions', expectedPolicyVersionId: 'marketplace_pricing_policy_versions',
  assignmentId: 'marketplace_pricing_assignments', pricingAssignmentId: 'marketplace_pricing_assignments', actualAssignmentId: 'marketplace_pricing_assignments', expectedAssignmentId: 'marketplace_pricing_assignments',
  decisionId: 'marketplace_pricing_decisions', pricingDecisionId: 'marketplace_pricing_decisions', priorDecisionId: 'marketplace_pricing_decisions',
  publicationId: 'marketplace_pricing_publications', priorPublicationId: 'marketplace_pricing_publications',
  invoiceId: 'invoices', invoiceIds: 'invoices', originalInvoiceId: 'invoices',
  chargeItemId: 'invoice_charges', actualChargeItemId: 'invoice_charges', originalChargeItemIds: 'invoice_charges',
  item_detail_id: 'invoice_charge_details', invoiceItemDetailIds: 'invoice_charge_details',
  existingServicePriceId: 'service_prices',
  existingPriceBookId: 'price_books', priceBookId: 'price_books',
  existingCreatedBy: 'people', existingUpdatedBy: 'people',
  // What a provider reported and how a pool of it was shared stays with the connection.
  observationId: null, observationIds: null, shareIds: null, subjectMappingId: null, connectionId: null, sourceId: null,
  // References to a provider's statement or file, and names of its subjects.
  evidenceRef: 'text', evidenceRefs: 'text', sourceEvidenceRef: 'text',
  clientHeldConflictSubjectKeys: 'text', poolConflictingSubjectKeys: 'text', conflictingSubjectKeys: 'text',
  // Emailed links, delivery claims, webhook deliveries and the custody of an asset are not carried.
  link_id: null,
  claim_id: null,
  custody_id: null,
  inbound_webhook_delivery_id: null,
  inbound_webhook_status_delivery_id: null,
  // A rate tier kept in a price snapshot is a copy; the tier it was copied from may be gone.
  tier_id: null,
  tenant: null,
  // Issued by the email provider, and by the quoting tool an order came from.
  message_id: 'text',
  external_quote_id: 'text',
  // Issued by an accounting or payment system.
  externalInvoiceId: 'text',
  inbound_webhook_payment_reference: 'text',
  // Given by a manufacturer; a virtual machine's is often a UUID.
  serial_number: 'text',
  dead_unit_serial_number: 'text',
  replacement_serial_number: 'text',
};
/**
 * Keys that name something else in one document. What a default discount of a template is for may be deleted. Making
 * a contract stops at a discount that names nothing, so it keeps naming a record that is not there, as at the source.
 */
const DOCUMENT_KEYS: Readonly<Record<string, Readonly<Record<string, AmpEntityType | 'text'>>>> = {
  guidance: { contract_line_id: 'contract_template_lines', scope_service_id: 'services', template_discount_key: 'text' },
};
/** Keys whose record type is named by a sibling key. */
const TYPED_KEYS: Readonly<Record<string, { type: string; targets: Readonly<Record<string, AmpEntityType>> }>> = {
  workItemId: { type: 'workItemType', targets: { ticket: 'tickets', project_task: 'work_items', ad_hoc: 'calendar_entries' } },
  parent_id: { type: 'parent_type', targets: { ticket: 'tickets', project: 'projects' } },
  material_ids: { type: 'parent_type', targets: { ticket: 'ticket_materials', project: 'project_materials' } },
};
/** Documents that are a bare list of identities. */
const LISTS: Readonly<Record<string, AmpEntityType>> = { credit_eligible_service_type_ids: 'service_types', documents: 'documents', quantity_links: 'marketplace_quantity_links' };
export const jsonReferenceKeys: ReadonlySet<string> = new Set([...Object.keys(KEYS), ...Object.keys(TYPED_KEYS), ...Object.values(DOCUMENT_KEYS).flatMap(Object.keys)]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const jsonReferenceDocuments = (entity: string): readonly string[] => DOCUMENTS[entity] ?? [];

type MapReference = (target: AmpEntityType, id: string) => string | null;

/**
 * Settings an administrator made, where a record is named under a key or in a condition. A value there can also
 * be a word (`me`, `no-board`, the text of a tag), which means the same everywhere and stays as it is.
 */
const SETTING_KEYS: Readonly<Record<string, AmpEntityType>> = {
  boardId: 'work_boards', boardIds: 'work_boards', excludeBoardIds: 'work_boards', statusId: 'work_statuses', priorityId: 'work_priorities',
  categoryId: 'work_categories', categoryIds: 'work_categories', excludeCategoryIds: 'work_categories', clientId: 'organizations',
  contactId: 'contacts', assignedToIds: 'people', assignedTeamIds: 'teams',
  approver_user_ids: 'people', approver_team_ids: 'teams', default_approver_id: 'people', default_portal_service_id: 'services',
  parent_client_id: 'organizations', primary_contact_id: 'contacts', account_manager_id: 'people',
};
/** The ticket query paths whose values are identities (`shared/lib/ticketQuery`). */
const CONDITION_PATHS: Readonly<Record<string, AmpEntityType | null>> = {
  board_id: 'work_boards', status_id: 'work_statuses', priority_id: 'work_priorities', category_id: 'work_categories', subcategory_id: 'work_categories',
  category: 'work_categories', location_id: 'locations', 'contact.locations': 'locations', assigned_to: 'people', assigned_team_id: 'teams',
  involves_user: 'people', 'client.id': 'organizations', 'contact.id': 'contacts', tags: 'tags', 'client.tags': 'tags', 'contact.tags': 'tags',
  // Service request forms are not carried.
  service_request_definition_id: null,
};
export const conditionPaths: ReadonlySet<string> = new Set(Object.keys(CONDITION_PATHS));
const SETTINGS: ReadonlySet<string> = new Set(['list_view', 'ticket_display', 'settings', 'configuration', 'organizations', 'applies_when', 'properties']);
/** Named in place of a record that is gone: like at the source, nothing has this identity. */
const NO_RECORD = '00000000-0000-0000-0000-000000000000';
const FILE_ADDRESS = /^(\/api\/documents\/(?:view|download)\/)((?:files:)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(.*)$/i;

function mapSettings(column: string, document: unknown, map: MapReference): unknown {
  const identity = (value: unknown): value is string => typeof value === 'string' && (UUID.test(value) || /^(?:[a-z_]+:|org-|contact-|loc-)[0-9a-f-]{36}$/i.test(value));
  const kept = (value: unknown) => value !== undefined;
  const reference = (target: AmpEntityType, value: unknown): unknown => Array.isArray(value) ? value.map(item => reference(target, item)).filter(kept)
    : identity(value) ? map(target, value) ?? undefined : value;
  const compared = (target: AmpEntityType | null, value: unknown): unknown => Array.isArray(value) ? value.map(item => compared(target, item))
    : identity(value) && value !== NO_RECORD ? target && map(target, value) || NO_RECORD : value;
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk).filter(kept);
    if (typeof value === 'string') {
      const [, address, file, rest] = FILE_ADDRESS.exec(value) ?? [];
      if (!file) return value;
      const mapped = map('files', file);
      return mapped ? `${address}${mapped}${rest}` : undefined;
    }
    if (value === null || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    if (typeof record.path === 'string' && typeof record.operator === 'string') {
      return Object.hasOwn(CONDITION_PATHS, record.path) && 'value' in record ? { ...record, value: compared(CONDITION_PATHS[record.path], record.value) } : record;
    }
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, Object.hasOwn(SETTING_KEYS, key) ? reference(SETTING_KEYS[key], item) : walk(item)])
      .filter(([, item]) => kept(item)));
  };
  // The clients a rule is for: with none left it applies to none, not to all.
  return column === 'organizations' ? compared('organizations', document) : walk(document) ?? null;
}
/** Which of these types the record is of; undefined when it is of none. */
export type LocateRecord = (targets: readonly AmpEntityType[], id: string) => AmpEntityType | undefined;
const packagedType: LocateRecord = (targets, id) => targets.find(target => id.startsWith(`${target}:`));

/** Rewrites every identity in one document. `unknown` reports one this build cannot place; it is cleared. */
export function mapJsonReferences(column: string, document: unknown, map: MapReference, unknown?: () => void, locate: LocateRecord = packagedType): unknown {
  if (SETTINGS.has(column)) return mapSettings(column, document, map);
  const reference = (target: AmpEntityType | readonly AmpEntityType[] | null, value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(item => reference(target, item)).filter(item => item !== null);
    if (typeof value !== 'string') return walk(value);
    const type = target && typeof target !== 'string' ? locate(target, value) : target;
    return type ? map(type as AmpEntityType, value) : null;
  };
  const ownKeys = DOCUMENT_KEYS[column] ?? {};
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.entries(record).map(([key, item]) => {
        if (Object.hasOwn(ownKeys, key)) return [key, ownKeys[key] === 'text' || !item ? item : reference(ownKeys[key] as AmpEntityType, item) ?? NO_RECORD];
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

/**
 * Texts the product composes with the ids of records, and finds a row by: the key of an offer that was typed in begins
 * with its vendor, and the content of a cost names its offer and who entered it. With the ids of the source, a price list
 * applied again would not find its own costs. In the package each id begins with its type.
 */
const COMPOSED_TEXTS: Readonly<Record<string, readonly string[]>> = {
  marketplace_supplier_offers: ['key'],
  marketplace_offer_costs: ['evidence_ref', 'content_fingerprint'],
  marketplace_pricing_decisions: ['cost_evidence_ref', 'cost_content_fingerprint'],
};
export const composedTexts = (entity: string): readonly string[] => COMPOSED_TEXTS[entity] ?? [];
export const NAMED_IN_TEXTS = ['marketplace_supplier_offers', 'suppliers', 'people'] as const satisfies readonly AmpEntityType[];
const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const NAMED_RECORD = new RegExp(`(${NAMED_IN_TEXTS.join('|')}):(${ID})`, 'g');

export const packagedText = (text: string, map: MapReference, locate: LocateRecord): string => text.replace(new RegExp(ID, 'g'), id => {
  const type = locate(NAMED_IN_TEXTS, id);
  return type ? map(type, id) ?? id : id;
});

/** The destination's own form of such a text. The id of a record that did not come across stays as it was. */
export async function nativeText(trx: Knex.Transaction, context: ApplierContext, packaged: unknown): Promise<string> {
  let text = String(packaged);
  for (const [named, type, id] of text.matchAll(NAMED_RECORD)) {
    text = text.replaceAll(named, await context.resolveReference(trx, type as AmpEntityType, named) ?? id);
  }
  return text;
}

/** The same before anything is written, for the records that will become one that is `here`. Any other stays as packaged, which is no text here. */
export const expectedText = (packaged: unknown, here: ReadonlyMap<string, string>): string =>
  String(packaged).replace(NAMED_RECORD, named => here.get(named) ?? named);

/** The destination's own form of a packaged document. A record deleted at the source has no mapping and clears its link. */
export async function nativeJsonDocument(trx: Knex.Transaction, context: ApplierContext, column: string, packaged: unknown): Promise<unknown> {
  const document = JSON.parse(String(packaged));
  const wanted = new Map<string, [AmpEntityType, string]>();
  mapJsonReferences(column, document, (target, id) => { wanted.set(`${target} ${id}`, [target, id]); return id; });
  const resolved = new Map<string, string | null>();
  for (const [key, [target, id]] of wanted) resolved.set(key, await context.resolveReference(trx, target, id));
  return mapJsonReferences(column, document, (target, id) => resolved.get(`${target} ${id}`) ?? null);
}
