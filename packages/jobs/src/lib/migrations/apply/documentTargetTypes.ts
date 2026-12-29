import { AMP_LINK_TARGETS, type AmpEntityType } from '@alga-psa/migration-spec';

/**
 * Every tenant is seeded with folder rules for content AMP has no entity for.
 * The rule is still the tenant's own filing convention, so its kind travels
 * under this namespace: a reader can tell a producer's native vocabulary from
 * an AMP entity name, and an importer restores the native value instead of
 * refusing a record it cannot classify.
 */
export const NATIVE_FOLDER_RULE_KIND_PREFIX = 'native:';

/** The native entity type a namespaced folder-rule kind carries, or null when the kind is AMP's own. */
export function nativeFolderRuleKind(kind: unknown): string | null {
  const value = String(kind ?? '');
  if (!value.startsWith(NATIVE_FOLDER_RULE_KIND_PREFIX)) return null;
  return value.slice(NATIVE_FOLDER_RULE_KIND_PREFIX.length) || null;
}

/**
 * The native `document_default_folders.entity_type` a folder-rule record files
 * for: the producer's own value when the kind is namespaced, otherwise the
 * native kind behind an AMP entity name. Null for a kind that is neither, which
 * the applier refuses rather than guesses at.
 */
export function folderRuleEntityType(kind: unknown): string | null {
  return (
    nativeFolderRuleKind(kind) ??
    Object.entries(DOCUMENT_TARGET_TYPES)
      .reverse()
      .find(([, entity]) => entity === kind)?.[0] ??
    null
  );
}

export const DOCUMENT_TARGET_TYPES: Record<string, AmpEntityType> = {
  ...Object.fromEntries(AMP_LINK_TARGETS.map(entity => [entity, entity])),
  team: 'teams',
  tenant: 'workspaces', ticket: 'tickets', client: 'organizations', contact: 'contacts', asset: 'assets', user: 'people',
  project: 'projects', project_task: 'work_items', document: 'documents', interaction: 'interactions',
  schedule_entry: 'calendar_entries', kb_article: 'knowledge_articles',
};

/**
 * Owners of filed billing documents: a sent invoice, a signed quote, an
 * uploaded contract, a sales order, a product. Only an export that carries the billing domain links to
 * them, and only a full transfer restores the link. Folder rules keep their
 * `native:` spelling for these kinds.
 */
const BILLING_DOCUMENT_TARGET_TYPES: Record<string, AmpEntityType> = {
  invoice: 'invoices', quote: 'quotes', contract: 'billing_contracts', sales_order: 'sales_orders',
};
/** A product is a service whose `item_kind` says so; the product files documents under its own kind. */
const PRODUCT = 'product';

export const TENANT_OWNER_DOCUMENT_TARGET_TYPES: Record<string, AmpEntityType> = {
  ...DOCUMENT_TARGET_TYPES,
  ...BILLING_DOCUMENT_TARGET_TYPES,
  [PRODUCT]: 'services',
};

/** The native `entity_type` behind the AMP entity a document or asset is linked to. `record` is the linked record, when it can be a product. */
export function linkedEntityType(entity: string, record?: Record<string, unknown>): string | undefined {
  if (entity === 'services') return record?.item_kind === PRODUCT ? PRODUCT : entity;
  return Object.entries(TENANT_OWNER_DOCUMENT_TARGET_TYPES).reverse().find(([, target]) => target === entity)?.[0];
}

/** Linkable records AMP has no entity for, by the area of `uncarriedRecords.ts` that declares them. */
export const UNCARRIED_DOCUMENT_OWNERS: Readonly<Record<string, string>> = {
  opportunity: 'opportunities',
};

/** The records a tag can be on, and the settings that name one, by the product's own word for them. */
export const TAG_TARGET_TYPES: Readonly<Record<string, AmpEntityType>> = {
  client: 'organizations', contact: 'contacts', ticket: 'tickets', project: 'projects', project_task: 'work_items',
  workflow_form: 'workflow_forms', document: 'documents', knowledge_base_article: 'knowledge_articles',
};
export const TAG_REFERRER_TYPES: Readonly<Record<string, AmpEntityType>> = { tag_display_rule: 'tag_display_rules', checklist_template_apply_rule: 'checklist_rules' };
/**
 * The same for settings of an area that is not carried; `opportunity` is in `UNCARRIED_DOCUMENT_OWNERS`.
 * A workflow is carried, but names its tags: it refers to them again once it is saved here.
 */
export const UNCARRIED_TAG_REFERRERS: ReadonlySet<string> = new Set(['service_request_audience', 'ticket_template', 'recurring_ticket_definition',
  'webhook_tag_filter', 'workflow_draft', 'workflow_version']);
export const nativeTagOwner = (types: Readonly<Record<string, AmpEntityType>>, entity: unknown): string | undefined => Object.keys(types).find(type => types[type] === entity);
