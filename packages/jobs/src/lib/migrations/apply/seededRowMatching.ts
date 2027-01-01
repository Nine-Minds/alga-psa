import type { Knex } from 'knex';
import { advanceCatalogRateRevision, catalogRateFieldsChanged, lockCatalogRateFields, tenantDb } from '@alga-psa/db';
import { AMP_212_TABLES, workspaceFields, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { ownRows } from '../ownRows';
import { WORKSPACE_MAPPING } from './workspaceMapping';
import { isReplaceable, stillTheSame } from '../tenantImportReplacements';
import { NATURAL_KEYS, type ApplierContext } from './context';
import type { AppliedTarget } from './entityAppliers';

/**
 * How a packaged record meets a row the destination already has, on a tenant admin's import.
 *
 * Creation and onboarding write the same settings in every tenant, so restoring the source's
 * beside them would give two of each, or break a unique index halfway. A packaged record that
 * names a setting of the destination is mapped to that row; the ledger then remembers the
 * match, so a resumed import repeats nothing. Only rows from before the import count: two
 * records of one package never merge into each other.
 *
 * Names are compared without case, but the database keeps "High" and "high" apart and so may
 * the source. A row goes to the record that is spelled the same; another spelling gets it only
 * when the package has no such record. Otherwise the first of them would take the row, and the
 * second could not be written beside it.
 *
 * Products, vendors, stock locations and supplier offers are records somebody made, so one is written
 * over only when the admin agreed to it by name (`tenantImportReplacements`). Any other that is in the
 * way makes its packaged record fail, and the import stops until it is renamed.
 *
 * Clients, contacts and teams are never matched. People are matched by email, and the
 * account they are matched to is left exactly as it is.
 */

/** The ledger's target type for a packaged record that must not be written here; its reason is in the outcome. */
export const SET_ASIDE = 'set_aside';
/** Outcome warnings of a tenant admin's import; the final screen lists them. */
export const IMPORT_NOTE = 'TENANT_IMPORT';
export type ImportNoteCode = 'CLIENT_RENAMED' | 'CONTACT_EMAIL_TAKEN' | 'TICKET_RENUMBERED' | 'PROJECT_RENUMBERED' | 'ASSET_PREFIX_TAKEN' | 'FOLDER_LEFT_OUT' | 'TIME_SHEET_KEPT' | 'PRODUCT_PRICING_REPLACED' | 'OFFER_COSTS_REPLACED' | 'SET_ASIDE';
export const importNote = (code: ImportNoteCode, subject: string): string => `${IMPORT_NOTE}:${code}:${subject}`;

type Row = Record<string, any>;
interface MatchRule {
  same: (existing: Row, packaged: Row) => boolean;
  /** The column with the name, when `same` accepts another spelling of it. */
  name?: string;
  /** Several packaged records may be this one row. */
  shared?: boolean;
  /** What restored records rely on must read as the source had it, so the row takes the packaged values. A function when only some rows do. */
  aligned?: boolean | ((packaged: Row) => boolean);
  /** Columns such a row keeps all the same: they are settled among the rows of this tenant. */
  keeps?: readonly string[];
}

const text = (value: unknown): string => String(value ?? '').trim().toLowerCase();
const flag = (value: unknown): boolean => value === true;
const number = (value: unknown): number | null => value == null ? null : Number(value);
const byName = (column: string): MatchRule => ({ name: column, same: (existing, packaged) => text(existing[column]) === text(packaged[column]) });
const day = (value: unknown): string => value instanceof Date
  ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}` : String(value ?? '').slice(0, 10);

function sameScope(existing: Row, packaged: Row): boolean {
  return existing.scope_type === packaged.scope_type && (existing.scope_id ?? null) === (packaged.scope_id ?? null);
}

const RULES: Partial<Record<AmpWorkspaceEntity, MatchRule>> = {
  roles: { name: 'role_name', same: (existing, packaged) => existing.managed_by == null && text(existing.role_name) === text(packaged.role_name)
    && flag(existing.msp) === flag(packaged.msp) && flag(existing.client) === flag(packaged.client) },
  permissions: { shared: true, same: (existing, packaged) => existing.resource === packaged.resource && existing.action === packaged.action
    && flag(existing.msp) === flag(packaged.msp) && flag(existing.client) === flag(packaged.client) },
  work_boards: { ...byName('board_name'), aligned: true, keeps: ['is_default'] },
  work_statuses: { name: 'name', aligned: true, keeps: ['is_default', 'order_number', 'is_closed'], same: (existing, packaged) => text(existing.name) === text(packaged.name) && existing.status_type === (packaged.status_type ?? 'ticket')
    && (existing.board_id ?? null) === (packaged.board_id ?? null) },
  work_priorities: { name: 'priority_name', aligned: true, same: (existing, packaged) => text(existing.priority_name) === text(packaged.priority_name)
    && (existing.item_type ?? 'ticket') === (packaged.item_type ?? 'ticket') },
  // A category of the ITIL set stays that category when somebody renames it, and a board has each of them once.
  work_categories: { name: 'category_name', aligned: true, same: (existing, packaged) => (text(existing.category_name) === text(packaged.category_name)
    || (packaged.standard_category_id != null && existing.standard_category_id === packaged.standard_category_id))
    && (existing.board_id ?? null) === (packaged.board_id ?? null) && (existing.parent_category ?? null) === (packaged.parent_category ?? null) },
  work_severities: byName('severity_name'),
  work_urgencies: byName('urgency_name'),
  work_impacts: byName('impact_name'),
  tax_regions: { aligned: true, same: (existing, packaged) => existing.region_code === packaged.region_code },
  tax_rates: { aligned: true, same: (existing, packaged) => (existing.region_code ?? null) === (packaged.region_code ?? null)
    && Number(existing.tax_percentage) === Number(packaged.tax_percentage) && text(existing.description) === text(packaged.description) },
  // What a matched rate was set up with here: the same thing twice would tax twice.
  tax_rate_components: { aligned: true, same: (existing, packaged) => existing.tax_rate_id === packaged.tax_rate_id && text(existing.name) === text(packaged.name)
    && Number(existing.rate) === Number(packaged.rate) && number(existing.sequence) === number(packaged.sequence) && flag(existing.is_compound) === flag(packaged.is_compound)
    && day(existing.start_date) === day(packaged.start_date) && day(existing.end_date) === day(packaged.end_date) },
  tax_holidays: { same: (existing, packaged) => existing.tax_rate_id === packaged.tax_rate_id && (existing.description ?? null) === (packaged.description ?? null)
    && day(existing.start_date) === day(packaged.start_date) && day(existing.end_date) === day(packaged.end_date) },
  tax_thresholds: { same: (existing, packaged) => existing.tax_rate_id === packaged.tax_rate_id
    && ['min_amount', 'max_amount', 'rate'].every(column => number(existing[column]) === number(packaged[column])) },
  service_types: { ...byName('name'), aligned: true, keeps: ['order_number'] },
  service_categories: byName('category_name'),
  // Only the service the product itself adds. One the admin made during setup stays beside the restored ones.
  services: { name: 'service_name', aligned: true, same: (existing, packaged) => text(existing.service_name) === text(packaged.service_name)
    && text(existing.service_name) === text(MISCELLANEOUS_SERVICE) && existing.item_kind !== 'product' && packaged.item_kind !== 'product' },
  invoice_layout_assignments: { aligned: true, same: sameScope },
  quote_layout_assignments: { aligned: true, same: sameScope },
  units_of_measure: { aligned: true, same: (existing, packaged) => existing.label === packaged.label },
  asset_kinds: { same: (existing, packaged) => existing.slug === packaged.slug },
  document_types: byName('type_name'),
  document_folder_rules: { same: (existing, packaged) => existing.entity_type === packaged.entity_type && existing.folder_path === packaged.folder_path },
  interaction_kinds: { ...byName('type_name'), aligned: true, keeps: ['display_order'] },
  contact_phone_labels: { same: (existing, packaged) => existing.normalized_label === packaged.normalized_label },
  contact_email_labels: { same: (existing, packaged) => existing.normalized_label === packaged.normalized_label },
  time_period_kinds: byName('type_name'),
  time_periods: { same: (existing, packaged) => day(existing.start_date) === day(packaged.start_date) && day(existing.end_date) === day(packaged.end_date) },
  time_sheets: { same: (existing, packaged) => existing.user_id === packaged.user_id && existing.period_id === packaged.period_id },
  knowledge_templates: byName('name'),
  workflow_definitions: byName('name'),
  workflow_task_types: byName('name'),
  software: { same: (existing, packaged) => existing.normalized_name === packaged.normalized_name && (existing.publisher ?? null) === (packaged.publisher ?? null) },
  // The hours of an account that was here are its own.
  availability: { aligned: packaged => packaged.person_package_record_id == null, same: (existing, packaged) => existing.setting_type === packaged.setting_type && (existing.user_id ?? null) === (packaged.user_id ?? null)
    && (existing.service_id ?? null) === (packaged.service_id ?? null) && (existing.day_of_week ?? null) === (packaged.day_of_week ?? null)
    && String(existing.start_time ?? '').slice(0, 5) === String(packaged.start_time ?? '').slice(0, 5) },
  tags: { name: 'tag_text', aligned: true, same: (existing, packaged) => text(existing.tag_text) === text(packaged.tag_text) && existing.tagged_type === packaged.tagged_type },
  tag_display_rules: { aligned: true, same: (existing, packaged) => existing.tag_id === packaged.tag_id && existing.tagged_type === packaged.tagged_type
    && existing.audience === packaged.audience },
  invoice_custom_fields: { ...byName('name'), aligned: true },
  attribute_definitions: { aligned: true, same: (existing, packaged) => existing.attribute_name === packaged.attribute_name },
  marketplace_offer_costs: { aligned: true, same: (existing, packaged) => existing.supplier_offer_id === packaged.supplier_offer_id && existing.source_kind === packaged.source_kind
    && existing.content_fingerprint === packaged.content_fingerprint },
};
const MISCELLANEOUS_SERVICE = 'Miscellaneous / One-time charge';

/**
 * What is set up with a catalog item, and the column that names the item. A matched item takes the source's
 * whole: a price typed here is dated the day it was typed, so beside the source's it would be the one that is
 * billed, and a kit would keep a part it does not have.
 */
const SET_UP_WITH_ITEM: Readonly<Record<string, string>> = {
  service_prices: 'service_id', service_catalog_mode_defaults: 'service_id', vendor_products: 'service_id',
  product_inventory_settings: 'service_id', kit_components: 'kit_service_id', stock_levels: 'service_id', service_rate_tiers: 'service_id',
};

/** Records that decide what somebody may do, and folders without their record: an import may leave them out, never guess. */
export const MAY_BE_SET_ASIDE: ReadonlySet<string> = new Set<AmpWorkspaceEntity>(
  ['permissions', 'role_grants', 'person_roles', 'contact_emails', 'workflow_versions', 'labor_cost_rates', 'document_folders']);

const alignedBy = (rule: MatchRule | undefined, payload: Row): boolean => typeof rule?.aligned === 'function' ? rule.aligned(payload) : Boolean(rule?.aligned);
/** Whether a matched row takes the packaged values instead of keeping its own. */
export const isAligned = (entity: string, payload: Row): boolean => alignedBy(RULES[entity as AmpWorkspaceEntity], payload) || isReplaceable(entity)
  // The stock settings of a matched product are written anew under its own id, which was here before.
  || entity === 'service_policy_settings' || entity === 'inventory_settings';

/**
 * Native columns that are settled here instead of copied: a default when the tenant has none (`restoreDefaults`), a position
 * when it is free, and the picture of an account that was here.
 */
export const SETTLED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(Object.entries(RULES).map(([entity, rule]) => [entity, rule.keeps ?? []])),
  document_links: ['is_entity_logo'],
};

/** A flag only one row of its table may carry. The packaged row that has it takes it from the row that was here before. */
const ONE_OF_A_KIND: Partial<Record<AmpWorkspaceEntity, string>> = {
  inventory_locations: 'is_default',
  service_policies: 'is_itil_standard',
  invoice_layouts: 'is_default',
  quote_layouts: 'is_default',
};

const setAside = (id: string, subject: string): AppliedTarget =>
  ({ targetEntityType: SET_ASIDE, targetEntityId: id, matchedExisting: true, warnings: [importNote('SET_ASIDE', subject)] });

/**
 * The row a packaged record is mapped to, or null to create it. `native` is the row about to
 * be written, with its references resolved, and `payload` the record it was made of; a clash that needs another position or no default
 * flag is settled on it. `notes` takes what the admin has to know about a record that is created.
 */
export async function matchSeededRow(
  trx: Knex.Transaction, context: ApplierContext, entity: AmpWorkspaceEntity, id: string, native: Row, payload: Row, notes: string[],
): Promise<AppliedTarget | null> {
  const own = tenantDb(trx, context.tenant);
  const { table, key } = WORKSPACE_MAPPING[entity];
  const matched = (target: string): AppliedTarget => ({ targetEntityType: table, targetEntityId: target, matchedExisting: true });

  const single = ONE_OF_A_KIND[entity];
  if (single && native[single]) {
    await own.table(table).where({ [single]: true })
      .whereIn(key, (await context.rowsFromBefore(trx, table, key)).map(row => row[key])).update({ [single]: false });
  }

  switch (entity) {
    case 'people': {
      if (!native.email) return null;
      const existing: Row[] = await own.table('users').whereRaw('lower(email) = ?', [text(native.email)]).where({ user_type: native.user_type }).select('user_id');
      for (const user of existing) {
        if (await context.wasThereBefore(trx, 'users', user.user_id) && !await claimed(trx, context, entity, user.user_id)) return matched(user.user_id);
      }
      return null;
    }
    case 'person_roles': {
      // An account that was here keeps the roles it had.
      if (await context.wasThereBefore(trx, 'users', native.user_id)) return setAside(id, 'person_roles');
      const user = await own.table('users').where({ user_id: native.user_id }).first('user_type');
      const role = await own.table('roles').where({ role_id: native.role_id }).first('msp', 'client', 'managed_by');
      if (!user || !role || role.managed_by || !(user.user_type === 'internal' ? role.msp : role.client)) return setAside(id, 'person_roles');
      return await own.table(table).where({ user_id: native.user_id, role_id: native.role_id }).first('user_id') ? matched(native.user_id) : null;
    }
    case 'role_grants': {
      // The permission is this installation's own row, so its side is not the package's to say.
      const permission = await own.table('permissions').where({ permission_id: native.permission_id }).first('msp', 'client');
      const role = await own.table('roles').where({ role_id: native.role_id }).first('msp', 'client', 'managed_by');
      if (!permission || !role || role.managed_by || !((role.msp && permission.msp) || (role.client && permission.client))) return setAside(id, 'role_grants');
      return await own.table(table).where({ role_id: native.role_id, permission_id: native.permission_id }).first('role_id') ? matched(native.role_id) : null;
    }
    case 'workflow_versions': {
      // A new version of a workflow that is already here could be the one its next run picks.
      if (!await context.wasThereBefore(trx, 'workflow_definitions', native.workflow_id)) return null;
      const version = await own.table(table).where({ workflow_id: native.workflow_id, version: native.version }).first(key);
      return version ? matched(version[key]) : setAside(id, 'workflow_versions');
    }
    case 'working_hours':
      return await own.table(table).where({ user_id: native.user_id, day_of_week: native.day_of_week }).first('user_id') ? matched(native.user_id) : null;
    case 'labor_cost_rates':
      return await context.wasThereBefore(trx, 'users', native.user_id) && await own.table(table).where({ user_id: native.user_id })
        .whereNotIn(key, mappedTargets(trx, context, entity)).first(key) ? setAside(id, 'labor_cost_rates') : null;
    case 'contact_emails': {
      const address = text(native.email_address);
      const taken = await own.table('contacts').whereRaw('lower(btrim(email)) = ?', [address]).first('contact_name_id')
        ?? await own.table(table).where({ normalized_email_address: address }).first(key);
      return taken ? { ...setAside(id, 'contact_emails'), warnings: [importNote('CONTACT_EMAIL_TAKEN', address)] } : null;
    }
    case 'service_policy_settings': {
      const { tenant: _tenant, ...values } = native;
      return await own.table(table).update(values) ? matched(context.tenant) : null;
    }
    case 'tag_references':
      return await own.table(table).where({ tag_id: native.tag_id, referrer_type: native.referrer_type, referrer_id: native.referrer_id }).first('tag_id') ? matched(native.tag_id) : null;
    case 'tax_composites': {
      const row = () => ownRows(own, table).where({ composite_tax_id: native.composite_tax_id, tax_component_id: native.tax_component_id });
      if (!await row().first(key)) return null;
      await row().update({ sequence: native.sequence });
      return matched(native.composite_tax_id);
    }
    case 'marketplace_pricing_policies': {
      // Another policy, whatever its key: contracts are priced by the one they came with.
      const packaged = native.policy_key;
      for (let next = 2; await own.table(table).where({ policy_key: native.policy_key }).first(key); next++) native.policy_key = `${packaged}-${next}`;
      return null;
    }
    case 'marketplace_pricing_assignments':
      // Two active rules of one product cannot start on the same day. `replaceMarketplacePricing` does the rest.
      if (native.scope_kind === 'product' && native.status === 'active' && await switchOffProductRules(trx, context, native.service_id)) {
        notes.push(importNote('PRODUCT_PRICING_REPLACED', (await own.table('service_catalog').where({ service_id: native.service_id }).first('service_name')).service_name));
      }
      return null;
    case 'service_policies':
    case 'business_calendars':
      // Kept apart from the destination's own; only one of them can be the default.
      if (native.is_default && await own.table(table).where({ is_default: true }).first(key)) native.is_default = false;
      return null;
  }

  if (isReplaceable(entity)) {
    const target = context.replacedRow(entity, String(payload.package_record_id));
    const replaced = target && (await context.rowsFromBefore(trx, table, key)).some(existing => String(existing[key]) === target && stillTheSame(entity, existing, native));
    if (entity === 'services') await freeProductCodes(own, context, native, replaced ? target : undefined);
    if (replaced) {
      if (entity === 'services') await clearSetUp(trx, context.tenant, target);
      await align(trx, context, entity, target, native, payload);
      return matched(target);
    }
  }

  const rule = RULES[entity];
  if (rule) {
    const candidates = (await context.rowsFromBefore(trx, table, key)).filter(existing => rule.same(existing, native));
    const spelledSame = (existing: Row) => !rule.name || existing[rule.name] === native[rule.name];
    // The one spelled the same first: "Open" and "open" may both be here.
    const exact = (existing: Row) => Object.keys(native).filter(column => column !== key && typeof native[column] === 'string' && existing[column] === native[column]).length;
    candidates.sort((left, right) => Number(spelledSame(right)) - Number(spelledSame(left)) || exact(right) - exact(left));
    for (const existing of candidates) {
      const target = String(existing[key]);
      if (NATURAL_KEYS[entity]) { await align(trx, context, entity, target, native, payload); return matched(id); }
      if (!rule.shared && await claimed(trx, context, entity, target)) continue;
      if (!spelledSame(existing) && await spelledSameElsewhere(trx, context, entity, rule, existing, native, payload)) continue;
      if (entity === 'services') await clearSetUp(trx, context.tenant, target);
      if (alignedBy(rule, payload)) await align(trx, context, entity, target, native, payload);
      if (entity === 'work_statuses' && flag(existing.is_closed) !== flag(native.is_closed) && !(existing.is_default && native.is_closed)) {
        // No ticket uses this status yet, and the restored ones rely on what it means.
        await own.table(table).where({ [key]: target }).update({ is_closed: flag(native.is_closed) });
      }
      if (entity === 'time_sheets' && native.approval_status && existing.approval_status !== native.approval_status) {
        // Its approval is not the package's to give or to take back.
        return { ...matched(target), warnings: [importNote('TIME_SHEET_KEPT', await sheetName(own, native))] };
      }
      return matched(target);
    }
  }
  if (entity === 'permissions') return setAside(id, `permissions:${native.resource}:${native.action}`);
  if (entity === 'work_statuses') await placeStatus(own, native);
  if (entity === 'work_categories') await freeStandardCategory(own, native);
  return null;
}

async function sheetName(own: ReturnType<typeof tenantDb>, sheet: Row): Promise<string> {
  const person = await own.table('users').where({ user_id: sheet.user_id }).first('first_name', 'last_name', 'email');
  const period = await own.table('time_periods').where({ period_id: sheet.period_id }).first('start_date');
  return `${[person?.first_name, person?.last_name].filter(Boolean).join(' ') || person?.email} ${day(period?.start_date)}`;
}

/** What `matchSeededRow` writes over an aligned row: everything the package carries but its identity, and nothing where the source had nothing. */
async function align(trx: Knex.Transaction, context: ApplierContext, entity: AmpWorkspaceEntity, target: string, native: Row, payload: Row): Promise<void> {
  const { table, key, columns } = WORKSPACE_MAPPING[entity];
  const { tenant: _tenant, [key]: _key, created_at: _created, ...values } = native;
  const info = await context.columns(trx, table);
  for (const [column, nativeColumn] of Object.entries(columns)) {
    if (payload[column] === null && info[nativeColumn]?.nullable) values[nativeColumn] ??= null;
  }
  for (const column of RULES[entity]?.keeps ?? []) delete values[column];
  if (entity === 'work_categories') await freeStandardCategory(tenantDb(trx, context.tenant), values, target);
  if (!Object.keys(values).length) return;
  const previous = entity === 'services' ? await lockCatalogRateFields(trx, context.tenant, target, values) : undefined;
  const update = tenantDb(trx, context.tenant).table(table).where({ [key]: target }).update(values);
  if (!previous) {
    await update;
    return;
  }
  const [updated] = await update.returning('*');
  if (updated && catalogRateFieldsChanged(previous, updated)) await advanceCatalogRateRevision(trx, context.tenant);
}

async function clearSetUp(trx: Knex.Transaction, tenant: string, item: string): Promise<void> {
  const own = tenantDb(trx, tenant);
  for (const [table, column] of Object.entries(SET_UP_WITH_ITEM)) {
    const removed = await own.table(table).where({ [column]: item }).delete();
    if (table === 'service_prices' && removed > 0) await advanceCatalogRateRevision(trx, tenant);
  }
}

/**
 * A tenant has one product per SKU and per barcode, and the restored one has them. Two products here can share
 * them with one of the package, or one here with two: whichever is not `target` gives its own up, if the admin agreed.
 */
async function freeProductCodes(own: ReturnType<typeof tenantDb>, context: ApplierContext, native: Row, target?: string): Promise<void> {
  if (native.item_kind !== 'product') return;
  for (const code of ['sku', 'barcode']) {
    if (native[code] == null) continue;
    const holder = await own.table('service_catalog').where({ item_kind: 'product', [code]: native[code] }).first('service_id');
    if (holder && holder.service_id !== target && context.mayLoseCode(holder.service_id)) {
      await own.table('service_catalog').where({ service_id: holder.service_id }).update({ [code]: null });
    }
  }
}

const mappedTargets = (trx: Knex.Transaction, context: ApplierContext, entity: string) =>
  tenantDb(trx, context.tenant).table('migration_identity_mappings')
    .where({ migration_job_id: context.migrationJobId, entity_type: entity }).select('target_entity_id');

/** Whether another record of this package is already mapped to the row. */
async function claimed(trx: Knex.Transaction, context: ApplierContext, entity: string, target: string): Promise<boolean> {
  return Boolean(await tenantDb(trx, context.tenant).table('migration_identity_mappings')
    .where({ migration_job_id: context.migrationJobId, entity_type: entity, target_entity_id: target }).first('target_entity_id'));
}

/** Whether the package has a record that is this row and spells its name the same, which `payload` does not. */
async function spelledSameElsewhere(
  trx: Knex.Transaction, context: ApplierContext, entity: AmpWorkspaceEntity, rule: MatchRule, existing: Row, native: Row, payload: Row,
): Promise<boolean> {
  const columns = Object.entries(WORKSPACE_MAPPING[entity].columns as Record<string, string>), fields = workspaceFields(entity);
  const named = columns.find(([, nativeColumn]) => nativeColumn === rule.name)![0];
  const others = await tenantDb(trx, context.tenant).table('migration_staged_records')
    .where({ migration_job_id: context.migrationJobId, entity_type: entity }).whereRaw('payload->>? = ?', [named, existing[rule.name!]]).select('payload');
  return others.some(({ payload: stored }) => {
    const other: Row = typeof stored === 'string' ? JSON.parse(stored) : stored;
    // What it would be written as. A reference it shares is resolved already; any other cannot be to this row's.
    return rule.same(existing, Object.fromEntries(columns.map(([column, nativeColumn]) => [nativeColumn,
      fields[column].kind === 'flag' ? other[column] === 1
        : fields[column].kind === 'reference' && (other[column] ?? null) === (payload[column] ?? null) ? native[nativeColumn] : other[column]])));
  });
}

/** Another category of the board is that one of the ITIL set already: this one is not. */
async function freeStandardCategory(own: ReturnType<typeof tenantDb>, native: Row, target?: string): Promise<void> {
  if (native.standard_category_id == null) return;
  const holder = await own.table('categories').where({ board_id: native.board_id, standard_category_id: native.standard_category_id }).first('category_id');
  if (holder && holder.category_id !== target) native.standard_category_id = null;
}

/** A row takes the position it had, or the next free one: the database gives each to one row only. */
export async function freePosition(own: ReturnType<typeof tenantDb>, table: string, column: string, native: Row): Promise<void> {
  if (native[column] == null || !await own.table(table).where({ [column]: native[column] }).first(column)) return;
  native[column] = Number((await own.table(table).max(`${column} as last`).first())?.last ?? 0) + 1;
}

/**
 * The packaged default board, and the default status of each board and kind, wherever the tenant has none once
 * everything is here. A board the source has switched off is no default either.
 */
export async function restoreDefaults(trx: Knex.Transaction, context: ApplierContext): Promise<void> {
  const own = tenantDb(trx, context.tenant);
  const defaults = async (entity: 'work_boards' | 'work_statuses') => own.table('migration_staged_records').where({ migration_job_id: context.migrationJobId, entity_type: entity })
    .whereRaw("payload->>'default' = '1'").orderBy('package_record_id').pluck('package_record_id');
  await own.table('boards').where({ is_default: true, is_inactive: true }).update({ is_default: false });
  for (const packaged of await defaults('work_boards')) {
    if (await own.table('boards').where({ is_default: true }).first('board_id')) break;
    await own.table('boards').where({ board_id: await context.resolveReference(trx, 'work_boards', packaged) }).update({ is_default: true });
  }
  for (const packaged of await defaults('work_statuses')) {
    const id = await context.resolveReference(trx, 'work_statuses', packaged);
    const status = await own.table('statuses').where({ status_id: id }).first('status_type', 'board_id');
    if (!status || await own.table('statuses').where({ status_type: status.status_type, board_id: status.board_id, is_default: true }).first('status_id')) continue;
    await own.table('statuses').where({ status_id: id }).update({ is_default: true });
  }
}

/** A status takes the position it had, or the next free one on its board or kind. */
async function placeStatus(own: ReturnType<typeof tenantDb>, native: Row): Promise<void> {
  const siblings = () => own.table('statuses').where({ status_type: native.status_type })
    .where(query => native.board_id ? query.where({ board_id: native.board_id }) : query.whereNull('board_id'));
  if (!await siblings().where({ order_number: native.order_number }).first('status_id')) return;
  native.order_number = Number((await siblings().max('order_number as last').first())?.last ?? 0) + 1;
}

/** Clients and contacts are never merged by name, but two cannot share a client name or an email here. */
export async function settleCoreClash(trx: Knex.Transaction, context: ApplierContext, entity: string, values: Row): Promise<string[]> {
  const own = tenantDb(trx, context.tenant);
  if (entity === 'organizations' && values.client_name) {
    const original = String(values.client_name), notes: string[] = [];
    if (values.asset_prefix_normalized && await own.table('clients').where({ asset_prefix_normalized: values.asset_prefix_normalized }).first('client_id')) {
      notes.push(importNote('ASSET_PREFIX_TAKEN', `${original}: ${values.asset_prefix}`));
      values.asset_prefix = values.asset_prefix_normalized = null;
    }
    const taken = (name: string) => own.table('clients').where({ client_name: name }).first('client_id');
    if (!await taken(original)) return notes;
    for (let position = 1; ; position++) {
      const name = position === 1 ? `${original} (imported)` : `${original} (imported ${position})`;
      if (await taken(name)) continue;
      values.client_name = name;
      return [...notes, importNote('CLIENT_RENAMED', original)];
    }
  }
  if (entity === 'contacts' && values.email) {
    const address = text(values.email);
    const taken = await own.table('contacts').whereRaw('lower(btrim(email)) = ?', [address]).first('contact_name_id')
      ?? await own.table('contact_additional_email_addresses').where({ normalized_email_address: address }).first('contact_name_id');
    if (!taken) return [];
    values.email = null;
    return [importNote('CONTACT_EMAIL_TAKEN', address)];
  }
  return [];
}

/** The active rules a product had here before the import. */
const switchOffProductRules = (trx: Knex.Transaction, context: ApplierContext, product: string): Promise<number> =>
  Promise.resolve(tenantDb(trx, context.tenant).table('marketplace_pricing_policy_assignments').where({ scope_kind: 'product', status: 'active', service_id: product })
    .whereNotIn('assignment_id', mappedTargets(trx, context, 'marketplace_pricing_assignments')).update({ status: 'inactive' }));

/**
 * A product that was here takes the source's marketplace pricing whole, as it takes its prices: its rules, its
 * supplier offers and their costs. A second offer or cost beside them would leave open what a restored rule
 * calculates from, and the charge would be held back from the invoice. Nothing is deleted: a rule is switched off, an
 * offer is unlinked from the product, and a cost no longer counts. A package without marketplace pricing changes none of it.
 * The admin agreed to each product and offer (`tenantImportReplacements`).
 */
export async function replaceMarketplacePricing(trx: Knex.Transaction, context: ApplierContext): Promise<void> {
  const own = tenantDb(trx, context.tenant), job = { migration_job_id: context.migrationJobId };
  if (!await own.table('migration_staged_records').where(job).whereIn('entity_type', [...AMP_212_TABLES]).first('package_record_id')) return;
  const matched = async (entity: AmpWorkspaceEntity): Promise<Row[]> => {
    const { table, key } = WORKSPACE_MAPPING[entity], rows: Row[] = [];
    for (const row of await own.table(table).whereIn(key, mappedTargets(trx, context, entity))) if (await context.wasThereBefore(trx, table, row[key])) rows.push(row);
    return rows;
  };
  const note = (table: string, id: string, code: ImportNoteCode, subject: string) => own.table('migration_record_outcomes')
    .where({ ...job, target_entity_type: table, target_entity_id: id }).update({ warnings: trx.raw('warnings::jsonb || ?::jsonb', [JSON.stringify([importNote(code, subject)])]) });
  for (const { service_id, service_name } of await matched('services')) {
    const rules = await switchOffProductRules(trx, context, service_id);
    const offers = await own.table('marketplace_supplier_offers').where({ service_id, mapping_status: 'mapped' })
      .whereNotIn('supplier_offer_id', mappedTargets(trx, context, 'marketplace_supplier_offers')).update({ service_id: null, mapping_status: 'unmapped' });
    if (rules || offers) await note('service_catalog', service_id, 'PRODUCT_PRICING_REPLACED', service_name);
  }
  for (const { supplier_offer_id, offer_name } of await matched('marketplace_supplier_offers')) {
    const costs = await own.table('marketplace_offer_costs').where({ supplier_offer_id, status: 'active' })
      .whereNotIn('cost_entry_id', mappedTargets(trx, context, 'marketplace_offer_costs')).update({ status: 'superseded' });
    if (costs) await note('marketplace_supplier_offers', supplier_offer_id, 'OFFER_COSTS_REPLACED', offer_name);
  }
}

/**
 * The permission set of a role that was here before becomes the source's: grants the package
 * does not give it are removed. The main Admin role and the roles of the importing admin only
 * ever gain, so nobody is locked out by a package.
 */
export async function restoreMatchedRoleGrants(trx: Knex.Transaction, context: ApplierContext): Promise<void> {
  const own = tenantDb(trx, context.tenant);
  const staged = (entity: string) => own.table('migration_staged_records').where({ migration_job_id: context.migrationJobId, entity_type: entity });
  const keeps = new Set<string>(await own.table('user_roles').whereIn('user_id', [...new Set([context.actorUserId, context.admittedBy ?? context.actorUserId])]).pluck('role_id'));
  const grants = (await staged('role_grants').select('payload')).map(row => typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload);
  for (const record of await staged('roles').select('package_record_id')) {
    const role = await context.resolveReference(trx, 'roles', record.package_record_id);
    if (!role || keeps.has(role) || !await context.wasThereBefore(trx, 'roles', role)) continue;
    const native = await own.table('roles').where({ role_id: role }).first('role_name', 'msp');
    if (native.msp && text(native.role_name) === 'admin') continue;
    const granted: string[] = [];
    for (const grant of grants) {
      if (grant.role_package_record_id !== record.package_record_id) continue;
      const permission = await context.resolveReference(trx, 'permissions', grant.permission_package_record_id);
      if (permission) granted.push(permission);
    }
    await own.table('role_permissions').where({ role_id: role }).whereNotIn('permission_id', granted).delete();
  }
}
