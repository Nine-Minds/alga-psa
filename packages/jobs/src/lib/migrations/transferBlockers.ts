import { AMP_BILLING_TABLES, AMP_ENTITY_REFERENCES, AMP_ENTITY_TABLES, type AmpEntityType } from '@alga-psa/migration-spec';
import { MONEY_AREAS, RECORD_AREAS, UNCARRIED_AREAS, UNCARRIED_DETAIL_LABELS } from './uncarriedRecords';
import type { TenantExportExclusion, TransferGap } from './types';

/**
 * Reads what a package says it left out, as statements a screen can translate.
 *
 * Pure: the browser uses it for the export verdict, the worker for the import
 * review. A package is descriptive, never authority: a statement is only given a
 * meaning when its id or its sentence is one this build writes. Anything else is
 * kept in the package's own words.
 */

/** Identifies a declaration the operator's preflight accepts when its operator does. */
export const notCarriedId = (kind: 'records' | 'details', name: string): string => `not-carried:${kind}:${name}`;

const FIXED_CODES: Readonly<Record<string, string>> = {
  'credential-vault-excluded': 'CREDENTIALS',
  'commercial-catalog-excluded': 'PRODUCT_CATALOG',
  'provider-state-excluded': 'PROVIDER_STATE',
  'msp-private-stores-excluded': 'MSP_PRIVATE_STORES',
  'cross-tenant-stores-excluded': 'CROSS_TENANT_STORES',
  'files-not-requested': 'FILES_NOT_REQUESTED',
  'audit-entries-withheld:security': 'AUDIT_SECURITY_WITHHELD',
  'audit-entries-withheld:other': 'AUDIT_ENTRIES_NOT_CARRIED',
  'audit-entries-withheld:details': 'AUDIT_DETAILS_WITHHELD',
  'invoice-pdfs-rendered': 'INVOICE_PDFS_RENDERED',
};
const PREFIX_CODES: ReadonlyArray<readonly [string, string]> = [
  ['unreadable-file:', 'FILE_UNREADABLE'],
  ['private-conversation-file:', 'CONVERSATION_FILE_PRIVATE'],
  ['unlinked-conversation-file:', 'CONVERSATION_FILE_UNLINKED'],
  ['unreadable-conversation-file:', 'CONVERSATION_FILE_UNREADABLE'],
  ['invoice-pdf-missing:', 'INVOICE_PDF_MISSING'],
];

/** The code of an exclusion declared outside the record extractor, by the id its producer gives it. */
export function exclusionCode(packageRecordId: string): string | undefined {
  return (Object.hasOwn(FIXED_CODES, packageRecordId) ? FIXED_CODES[packageRecordId] : undefined)
    ?? PREFIX_CODES.find(([prefix]) => packageRecordId.startsWith(prefix))?.[1];
}

/** The id of a statement an export makes at most once, so a reader does not depend on what it counts. */
export const fixedStatementId = (code: string): string | undefined => Object.keys(FIXED_CODES).find(id => FIXED_CODES[id] === code);

/**
 * Omissions a complete export has. Nothing of the tenant's own data is missing because of them: the record
 * of an invoice without a PDF travels whole, and a stored file that does not travel has a statement of its own.
 */
const EXPECTED_CODES: ReadonlySet<string> = new Set(['CREDENTIALS', 'PROVIDER_STATE', 'CROSS_TENANT_STORES', 'PRODUCT_ARTIFACTS', 'MANAGED_ROLES',
  'AUDIT_SECURITY_WITHHELD', 'AUDIT_ENTRIES_NOT_CARRIED', 'AUDIT_DETAILS_WITHHELD', 'INVOICE_PDFS_RENDERED', 'INVOICE_PDF_MISSING']);
const FILE_CODES: ReadonlySet<string> = new Set(['FILES_NOT_REQUESTED', 'FILE_UNREADABLE', 'CONVERSATION_FILE_PRIVATE',
  'CONVERSATION_FILE_UNLINKED', 'CONVERSATION_FILE_UNREADABLE', 'PROTECTED_FILES_HELD_BACK']);
const MONEY_CODES: ReadonlySet<string> = new Set(['PRODUCT_CATALOG', 'FINANCIAL_HISTORY_UNSUPPORTED', 'USAGE_HISTORY_UNSUPPORTED',
  'CREDIT_HISTORY_MISSING', 'COMMERCIAL_TIME', 'DOCUMENTS_COMMERCIAL']);
/** The remaining codes: about money only when the record type they name is. */
const RECORD_CODES: ReadonlySet<string> = new Set(['DOMAIN_NOT_PROVISIONED', 'FIELDS_NOT_PROVISIONED', 'ASSET_ATTRIBUTE_UNDECLARED',
  'DOCUMENTS_RESTRICTED', 'FOLDER_RULE_UNCLASSIFIED', 'THREAD_WITHOUT_ROOT', 'CONTENT_TOO_LARGE', 'TEXT_SHORTENED',
  'RECORDS_NOT_CARRIED', 'DETAILS_NOT_CARRIED', 'FOLDER_OWNER_UNAVAILABLE', 'PARENT_UNAVAILABLE', 'REFERENCE_CLEARED', 'MSP_PRIVATE_STORES']);

const isBilling = (entity: string | undefined): boolean =>
  entity != null && ((AMP_BILLING_TABLES as readonly string[]).includes(entity) || entity === 'services' || entity === 'time_records'
    || MONEY_AREAS.has(entity));
const isEntity = (name: string): boolean => (AMP_ENTITY_TABLES as readonly string[]).includes(name);
const isSubject = (name: string): boolean => isEntity(name) || Object.hasOwn(UNCARRIED_AREAS, name);

/** `undefined` when the omission is one every export has. */
export function gapCategory(statement: Pick<TenantExportExclusion, 'code' | 'entity' | 'fields'>): TransferGap['category'] | undefined {
  const { code, entity } = statement;
  if (!code) return 'unknown';
  if (EXPECTED_CODES.has(code)) return undefined;
  if (FILE_CODES.has(code)) return 'files';
  if (MONEY_CODES.has(code)) return 'money';
  if (!RECORD_CODES.has(code)) return 'unknown';
  if (code === 'REFERENCE_CLEARED') {
    const target = clearedTarget(entity, statement.fields);
    if (target === 'files') return 'files';
    return isBilling(entity) || isBilling(target) ? 'money' : 'records';
  }
  return ['PARENT_UNAVAILABLE', 'DOMAIN_NOT_PROVISIONED', 'FIELDS_NOT_PROVISIONED', 'TEXT_SHORTENED'].includes(code) && isBilling(entity)
    ? 'money' : 'records';
}

function clearedTarget(entity: string | undefined, column: string | undefined): string | undefined {
  return entity && isEntity(entity)
    ? AMP_ENTITY_REFERENCES[entity as keyof typeof AMP_ENTITY_REFERENCES].find(edge => edge.column === column)?.targetTable : undefined;
}

const STATED = 'stated:';
/** The longest opaque id the format allows, less room for the position. */
const STATED_LIMIT = 220;

/** A stable id for a coded statement, so the reader does not depend on the English sentence beside it. */
export function statedId(note: { code: string; entity?: string; count?: number; fields?: string }, position: number | string): string {
  const id = [note.code, note.entity ?? '', note.count ?? '', note.fields ?? ''].join(':');
  return `${STATED}${(id.length > STATED_LIMIT ? [note.code, note.entity ?? '', note.count ?? '', ''].join(':') : id)}#${position}`;
}

/** The sentence an unreadable file is declared with; its name follows, for the admin who has to do without it. */
export const UNREADABLE_FILE_DETAIL = 'A tenant file was unreadable, changed, deleted, unsafe, or exceeded an attachment/package limit.';
const FILE_NAME = ' File: ';
export const unreadableFileDetail = (name: string): string => `${UNREADABLE_FILE_DETAIL}${FILE_NAME}${name}`;
function fileNameOf(detail: string): string | undefined {
  return detail.startsWith(UNREADABLE_FILE_DETAIL + FILE_NAME) ? detail.slice((UNREADABLE_FILE_DETAIL + FILE_NAME).length).slice(0, 300) : undefined;
}

const AREA_BY_LABEL = new Map(Object.entries(UNCARRIED_AREAS).map(([key, area]) => [area.label, key]));
const DETAIL_KEYS = (Object.entries(UNCARRIED_DETAIL_LABELS) as Array<[string, string]>).sort(([, left], [, right]) => right.length - left.length);

/** The kinds of detail a "travels without" sentence lists. A label may itself contain a comma. */
function detailKeys(list: string): string | undefined {
  const keys: string[] = [];
  let rest = list;
  while (rest) {
    const found = DETAIL_KEYS.find(([, label]) => rest === label || rest.startsWith(`${label}, `));
    if (!found) return undefined;
    keys.push(found[0]);
    rest = rest.slice(found[1].length).replace(/^, /, '');
  }
  return keys.length ? keys.join(',') : undefined;
}

/** Only the names this build has a word for; a package can write anything in an id. */
export const knownDetails = (fields: string | undefined): string =>
  (fields ?? '').split(',').filter(field => Object.hasOwn(UNCARRIED_DETAIL_LABELS, field)).join(',');

type Meaning = Pick<TenantExportExclusion, 'code' | 'entity' | 'count' | 'fields'>;

/** What one exclusion row means to this build; empty when it does not know. */
export function readStatement(row: { package_record_id: unknown; detail: unknown }): Meaning {
  const id = String(row.package_record_id), detail = String(row.detail ?? '');
  const fixed = exclusionCode(id);
  if (fixed) return { code: fixed };
  if (id.startsWith(STATED)) {
    const [code, entity, count, fields] = id.slice(STATED.length).replace(/#[a-z0-9-]*$/, '').split(':');
    if ((MONEY_CODES.has(code) || RECORD_CODES.has(code)) && (!entity || isSubject(entity)) && /^\d{0,9}$/.test(count ?? '')) {
      const named = code === 'FINANCIAL_HISTORY_UNSUPPORTED' ? knownDetails(fields) : fields;
      return { code, ...(entity ? { entity } : {}), ...(count ? { count: Number(count) } : {}), ...(named ? { fields: named } : {}) };
    }
    return {};
  }
  const counted = Number(/^\d+/.exec(detail)?.[0]);
  if (id === 'product-artifacts-excluded') return { code: 'PRODUCT_ARTIFACTS', count: counted || 1 };
  if (id === 'managed-roles-excluded') return { code: 'MANAGED_ROLES', count: counted || 1 };
  if (id === notCarriedId('records', 'document_folders')) return { code: 'FOLDER_OWNER_UNAVAILABLE', count: counted || 1 };
  const [, kind, name] = /^not-carried:(records|details):([a-z_]+)$/.exec(id) ?? [];
  if (kind === 'records' && RECORD_AREAS.has(name)) return { code: 'RECORDS_NOT_CARRIED', entity: name };
  if (kind === 'details' && isEntity(name)) {
    const fields = detailKeys(/ travel without (.+)\.$/.exec(detail)?.[1] ?? '');
    if (fields) return { code: 'DETAILS_NOT_CARRIED', entity: name, fields };
    return {};
  }
  // Exports made before statements had stable ids: the sentence starts with the area's label or the record type.
  const area = AREA_BY_LABEL.get(detail.split(': this format does not carry')[0]);
  if (area) return { code: area === 'usage_totals' ? 'USAGE_HISTORY_UNSUPPORTED' : 'FINANCIAL_HISTORY_UNSUPPORTED', entity: area };
  for (const [pattern, code] of [
    [/^([a-z_]+) holds billing details this format does not carry\.$/, 'FINANCIAL_HISTORY_UNSUPPORTED'],
    [/^([a-z_]+): a required parent was excluded or unavailable\.$/, 'PARENT_UNAVAILABLE'],
    [/^([a-z_]+)\.([a-z_]+): a (?:financial|workspace) reference was cleared; the record itself travels\.$/, 'REFERENCE_CLEARED'],
  ] as const) {
    const match = pattern.exec(detail);
    if (match && isEntity(match[1]) && (code !== 'REFERENCE_CLEARED' || clearedTarget(match[1], match[2]))) {
      return { code, entity: match[1], ...(match[2] ? { fields: match[2] } : {}) };
    }
  }
  return {};
}

/** More different statements than any export writes: such a package was not made by one. */
export const MAX_UNKNOWN_STATEMENTS = 500;

/** Collects every omission a package declares: one entry per distinct statement, each with how often it was made. */
export class TransferGaps {
  private readonly gaps = new Map<string, TransferGap>();
  private unknown = 0;

  add(row: { package_record_id: unknown; reason: unknown; detail: unknown }): void {
    const meaning = readStatement(row);
    const category = gapCategory(meaning);
    if (!category) return;
    const detail = String(row.detail ?? '');
    const file = fileNameOf(detail);
    this.push({ category, reason: String(row.reason), detail: file == null ? detail : UNREADABLE_FILE_DETAIL, ...meaning }, file);
  }

  /** A warning the exporter wrote about its own package, such as a value it had to shorten. */
  addDiagnostic(row: { code?: unknown; message?: unknown }): void {
    // Each shortened value is also counted by the exclusion that names its record type.
    if (row.code === 'TEXT_TRUNCATED') return;
    this.push({ category: 'unknown', reason: 'deferred', detail: String(row.message ?? row.code ?? '') });
  }

  private push(gap: TransferGap, name?: string): void {
    const key = [gap.category, gap.code ?? '', gap.entity ?? '', gap.count ?? '', gap.fields ?? '', gap.code ? '' : gap.detail].join('|');
    const known = this.gaps.get(key);
    if (known) {
      known.occurrences = (known.occurrences ?? 1) + 1;
      if (name) (known.names ??= []).push(name);
      return;
    }
    if (gap.category === 'unknown') this.unknown += 1;
    this.gaps.set(key, { ...gap, ...(name ? { names: [name] } : {}) });
  }

  get tooMany(): boolean { return this.unknown > MAX_UNKNOWN_STATEMENTS; }

  list(): TransferGap[] { return sortedGaps([...this.gaps.values()]); }
}

/**
 * Record types an import writes cancelled, ended, paused or switched off, so that nothing fires because
 * of it (`apply/workspaceAppliers.ts`). No package declares this: it is what an import does.
 */
const CHANGED_ON_ARRIVAL = {
  calendar_entries: 'ARRIVES_UNSCHEDULED',
  appointments: 'ARRIVES_CANCELLED',
  meetings: 'ARRIVES_ENDED',
  checklist_rules: 'ARRIVES_OFF', asset_maintenance_rules: 'ARRIVES_OFF', time_rules: 'ARRIVES_OFF', marketplace_renewal_rules: 'ARRIVES_OFF',
  workflow_tasks: 'ARRIVES_AS_HISTORY', workflow_history: 'ARRIVES_AS_HISTORY',
  audit_entries: 'ARRIVES_AS_AUDIT_HISTORY',
} as const satisfies Partial<Record<AmpEntityType, string>>;

/**
 * A package's protected files, which no import restores: their conversation cannot be proven here.
 * No package declares this either. `names` lists them when the package is at hand.
 */
export function heldBackOnArrival(counts: Readonly<Record<string, number | undefined>>, names?: string[]): TransferGap[] {
  const count = counts.protected_files;
  return count ? [{ category: 'files' as const, reason: 'deferred', detail: `protected_files: PROTECTED_FILES_HELD_BACK`,
    code: 'PROTECTED_FILES_HELD_BACK', count, ...(names?.length ? { names } : {}) }] : [];
}

/** The count, beside those of the record types, of tickets whose service level clock has not finished. They arrive paused. */
export const UNFINISHED_CLOCKS = 'tickets.unfinished_clocks';
/** The same tickets in a package. */
export const hasUnfinishedClock = (ticket: Readonly<Record<string, unknown>>): boolean => ticket.policy_package_record_id != null && ticket.sla_resolution_at == null;

/** Beside the record counts: finalized invoices and credit notes by where their PDF came from. Only an export with files has them. */
export const INVOICE_PDF_COUNTS = { stored: 'invoices.pdf_stored', rendered_for_export: 'invoices.pdf_rendered', none: 'invoices.pdf_missing' } as const;

export function changedOnArrival(counts: Readonly<Record<string, number | undefined>>): TransferGap[] {
  return [...Object.entries(CHANGED_ON_ARRIVAL), ['tickets', 'ARRIVES_PAUSED']].flatMap(([entity, code]) => {
    const count = counts[code === 'ARRIVES_PAUSED' ? UNFINISHED_CLOCKS : entity];
    return count ? [{ category: 'changed' as const, reason: 'deferred', detail: `${entity}: ${code}`, code, entity, count }] : [];
  });
}

/** Money first: it is what an admin must not overlook. */
const GAP_ORDER: ReadonlyArray<TransferGap['category']> = ['money', 'changed', 'files', 'unknown', 'records'];
export const sortedGaps = (gaps: TransferGap[]): TransferGap[] =>
  [...gaps].sort((left, right) => GAP_ORDER.indexOf(left.category) - GAP_ORDER.indexOf(right.category));

export interface ExportRestoreVerdict {
  verdict: 'full' | 'partial' | 'none';
  /** Why not everything comes back as it was, money first. */
  reasons: TransferGap[];
}

/** Whether a finished export can be imported into a new tenant, from what the export recorded about itself. */
export function exportRestoreVerdict(record: {
  formats: readonly string[]; exclusions: readonly TenantExportExclusion[]; rowCounts: Readonly<Record<string, number>>;
}): ExportRestoreVerdict {
  // Only the AMP package can be imported; a CSV bundle is for reading.
  if (!record.formats.includes('amp')) return { verdict: 'none', reasons: [] };
  const reasons = sortedGaps([...changedOnArrival(record.rowCounts), ...heldBackOnArrival(record.rowCounts), ...record.exclusions.flatMap(exclusion => {
    const category = gapCategory(exclusion);
    return category ? [{ ...exclusion, category }] : [];
  })]);
  return { verdict: reasons.length ? 'partial' : 'full', reasons };
}
