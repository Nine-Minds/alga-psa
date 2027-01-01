import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { hashQuoteDecisionSnapshot, isQuoteDecisionSnapshotIntact } from '@alga-psa/billing/lib/quoteDecisionSnapshotIntegrity';
import { rewriteAmpContent } from '@alga-psa/migration-sdk';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { builtInLayoutCodes, builtInLayoutId } from './layoutChoices';
import { contentFieldTravels } from './contentLimits';
import type { ApplierContext } from './apply/context';

/*
 * How the signed content of a quote decision crosses to another workspace.
 *
 * The package carries the content and the hash made at signing unchanged. Export and import both verify that pair,
 * so content that was corrupt at the source or changed in the package is refused. The import then rewrites the
 * record and file identities at the paths below to those of the destination and hashes the result: the restored
 * hash is NOT the one computed at signing. Nothing else in the content changes.
 *
 * Paths that are rewritten:
 *   pdf.viewModel: quote_id, client_id, contact_id;
 *     in every collection of lines: quote_item_id, applies_to_item_id, service_id, applies_to_service_id,
 *     location_id, location.id;
 *     in groups_by_location: location_id, location.id;
 *     logo_url of client, contact and tenant;
 *     file and document links of terms_and_conditions_block and terms_and_conditions_rich
 *   pdf.templateId: a layout of the tenant, or a built-in one (by the code the package states)
 *   pdf.templateAst: the literal source of image nodes
 *   view.quote.terms_and_conditions_block: file and document links
 *
 * Left as signed, on purpose:
 *   - `view` otherwise: it names lines and locations by page-local references, not by identity.
 *   - An identity of a record or file that no longer existed at the source when it was exported. No reader can
 *     resolve it on either side, and the content cannot be re-captured. (A record that still exists but is not
 *     in the package blocks the export instead.)
 *   - A standard layout code, template node ids, and addresses written as ordinary text.
 */

/** The destination's (or, while exporting, the same) identity of one record; the given one when it cannot be placed. */
export type SnapshotReference = (target: AmpEntityType, id: string) => string;
type Node = Record<string, any>;

const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const UUID = new RegExp(`^${ID}$`, 'i');
const DOCUMENT_URL = new RegExp(`^(?:(?:https?:)?//[^/?#]+)?/api/documents/(?:(view|download)/(${ID})|(${ID})/(download|thumbnail|preview|content))([?#].*)?$`, 'i');
const object = (value: unknown): value is Node => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): Node[] => Array.isArray(value) ? value.filter(object) : [];

/** A copy of the content with every identity at the listed paths passed through `map`. */
export function mapQuoteSnapshotReferences(source: unknown, map: SnapshotReference): Node {
  const content = structuredClone(source) as Node;
  const field = (record: unknown, key: string, target: AmpEntityType) => {
    if (object(record) && typeof record[key] === 'string' && UUID.test(record[key])) record[key] = map(target, record[key]);
  };
  const url = (value: string): string => {
    const match = DOCUMENT_URL.exec(value);
    if (!match) return value;
    const [, fileRoute, fileId, documentId, documentRoute, suffix = ''] = match;
    const id = fileId ?? documentId;
    const mapped = map(fileId ? 'files' : 'documents', id);
    // A link that cannot be placed stays exactly as signed.
    if (mapped === id) return value;
    return fileId ? `/api/documents/${fileRoute}/${mapped}${suffix}` : `/api/documents/${mapped}/${documentRoute}${suffix}`;
  };
  const line = (item: Node) => {
    field(item, 'quote_item_id', 'quote_items');
    field(item, 'applies_to_item_id', 'quote_items');
    field(item, 'service_id', 'services');
    field(item, 'applies_to_service_id', 'services');
    field(item, 'location_id', 'locations');
    field(item.location, 'id', 'locations');
  };
  const lines = (value: unknown) => list(value).forEach(line);
  const links = (record: unknown, key: string) => {
    if (object(record) && Array.isArray(record[key])) record[key] = rewriteAmpContent(record[key], url);
  };

  const model: Node = content.pdf?.viewModel ?? {};
  field(model, 'quote_id', 'quotes');
  field(model, 'client_id', 'organizations');
  field(model, 'contact_id', 'contacts');
  for (const key of ['line_items', 'recurring_items', 'onetime_items', 'service_items', 'product_items']) lines(model[key]);
  for (const phase of list(model.phases)) lines(phase.items);
  for (const group of list(model.groups_by_location)) {
    field(group, 'location_id', 'locations');
    field(group.location, 'id', 'locations');
    lines(group.items);
  }
  for (const group of [...list(model.groups_by_cadence), ...list(model.groups_by_cadence_with_optionals)]) {
    lines(group.items);
    lines(group.optional_items);
  }
  for (const party of [model.client, model.contact, model.tenant]) {
    if (object(party) && typeof party.logo_url === 'string') party.logo_url = url(party.logo_url);
  }
  links(model, 'terms_and_conditions_block');
  links(model, 'terms_and_conditions_rich');
  links(content.view?.quote, 'terms_and_conditions_block');
  if (object(content.pdf)) {
    field(content.pdf, 'templateId', 'quote_layouts');
    content.pdf.templateAst = rewriteAmpContent(content.pdf.templateAst, url);
  }
  return content;
}

const SIGNED_FIELDS = ['snapshot_id', 'snapshot_version', 'snapshot_content', 'snapshot_hash'] as const;

/** The verified signed content of a packaged decision; null when it has none. Throws on anything in between. */
export function packagedQuoteSnapshot(payload: Record<string, unknown>): { content: Node; standardLayoutCode: string | null } | null {
  const present = SIGNED_FIELDS.filter(field => payload[field] != null);
  const standardLayoutCode = payload.snapshot_standard_layout_code == null ? null : String(payload.snapshot_standard_layout_code);
  if (!present.length && standardLayoutCode === null) return null;
  const content = present.length === SIGNED_FIELDS.length ? JSON.parse(String(payload.snapshot_content)) : null;
  if (!content || !isQuoteDecisionSnapshotIntact(payload.snapshot_version, content, payload.snapshot_hash)) {
    throw new Error('Quote decision snapshot is incomplete or does not match the hash made at signing');
  }
  return { content, standardLayoutCode };
}

/** Every identity the content names at the listed paths. */
function namedRecords(content: Node): Array<[AmpEntityType, string]> {
  const named = new Map<string, [AmpEntityType, string]>();
  mapQuoteSnapshotReferences(content, (target, id) => { named.set(`${target} ${id}`, [target, id]); return id; });
  return [...named.values()];
}

/**
 * The four columns of a decision as they are written here, verified against the signed hash first.
 * Null when the decision has no signed content.
 */
export async function nativeQuoteSnapshot(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>,
  packageId: (entity: string, id: unknown) => string) {
  const packaged = packagedQuoteSnapshot(payload);
  if (!packaged) return null;
  const own = tenantDb(trx, context.tenant), resolved = new Map<string, string>();
  for (const [target, id] of namedRecords(packaged.content)) {
    const record = packageId(target, id);
    const here = await context.resolveReference(trx, target, record);
    if (here) resolved.set(`${target} ${id}`, here);
    else if (await own.table('migration_staged_records').where({ migration_job_id: context.migrationJobId, entity_type: target, package_record_id: record }).first('package_record_id')) {
      throw new Error(`Unapplied dependency of a quote decision snapshot: ${target}`);
    }
  }
  const content = mapQuoteSnapshotReferences(packaged.content, (target, id) => resolved.get(`${target} ${id}`) ?? id);
  if (packaged.standardLayoutCode !== null) content.pdf.templateId = await builtInLayoutId(own, 'quote_layouts', packaged.standardLayoutCode);
  const json = JSON.stringify(content);
  return {
    snapshot_id: String(payload.snapshot_id),
    snapshot_version: Number(payload.snapshot_version),
    snapshot_content: json,
    snapshot_hash: hashQuoteDecisionSnapshot(JSON.parse(json)),
  };
}

/**
 * Takes the signed content of exported decisions. What cannot be carried whole and intact is taken out of its row
 * completely, and counted so that the export declares it.
 */
export async function packageQuoteSnapshots(own: ReturnType<typeof tenantDb>, rows: Record<string, unknown>[]): Promise<number> {
  const builtIn = await builtInLayoutCodes(own, 'quote_layouts');
  let withheld = 0;
  for (const row of rows) {
    if (SIGNED_FIELDS.every(field => row[field] == null)) continue;
    try {
      const { content } = packagedQuoteSnapshot(row)!;
      if (!contentFieldTravels(String(row.snapshot_content), true)) throw new Error('over the content limit');
      row.snapshot_standard_layout_code = builtIn.get(String(content.pdf?.templateId)) ?? null;
    } catch {
      for (const field of SIGNED_FIELDS) row[field] = null;
      withheld += 1;
    }
  }
  return withheld;
}

/** Where a record a snapshot can name is kept, to tell one that was deleted from one that is left out. */
const NATIVE: Partial<Record<AmpEntityType, { table: string; key: string; where?: Record<string, unknown> }>> = {
  quotes: { table: 'quotes', key: 'quote_id' },
  quote_items: { table: 'quote_items', key: 'quote_item_id' },
  quote_layouts: { table: 'quote_document_templates', key: 'template_id' },
  organizations: { table: 'clients', key: 'client_id' },
  contacts: { table: 'contacts', key: 'contact_name_id' },
  locations: { table: 'client_locations', key: 'location_id' },
  services: { table: 'service_catalog', key: 'service_id' },
  files: { table: 'external_files', key: 'file_id', where: { is_deleted: false } },
  documents: { table: 'documents', key: 'document_id' },
};

/** How many records the exported snapshots name that exist here and are not in the package. */
export async function unpackagedSnapshotReferences(own: ReturnType<typeof tenantDb>, output: Record<string, Record<string, unknown>[]>,
  packageId: (entity: string, id: unknown) => string): Promise<number> {
  const missing = new Map<AmpEntityType, Set<string>>(), included = new Map<string, Set<unknown>>();
  const isIncluded = (target: AmpEntityType, id: string) => {
    let ids = included.get(target);
    if (!ids) included.set(target, ids = new Set((output[target] ?? []).map(row => row.package_record_id)));
    return ids.has(packageId(target, id));
  };
  for (const row of output.quote_decisions ?? []) {
    if (row.snapshot_content == null) continue;
    for (const [target, id] of namedRecords(JSON.parse(String(row.snapshot_content)))) {
      // A built-in layout travels as its code.
      if (target === 'quote_layouts' && row.snapshot_standard_layout_code != null) continue;
      if (!isIncluded(target, id)) missing.set(target, (missing.get(target) ?? new Set()).add(id));
    }
  }
  let count = 0;
  for (const [target, ids] of missing) {
    const { table, key, where } = NATIVE[target]!;
    count += (await own.table(table).where(where ?? {}).whereIn(key, [...ids]).select(key)).length;
  }
  return count;
}
