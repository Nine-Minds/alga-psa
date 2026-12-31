import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IQuoteExternalSource } from '@alga-psa/types';
import type {
  ImportedProduct,
  ImportStepName,
  ImportStepOutcome,
  OrderedQuoteOptions,
  ParsedOrderedQuote,
} from './types';

/**
 * The link between an outside quote and the AlgaPSA quote it became, and the memory of the import:
 * one `tenant_external_entity_mappings` row with alga_entity_type `quote`. Its unique index on
 * (tenant, integration type, entity type, external id) is what makes the import idempotent.
 */
const TABLE = 'tenant_external_entity_mappings';
const ENTITY_TYPE = 'quote';

/** One imported line, in input order. */
export interface ImportedLine {
  quote_item_id: string;
  is_product: boolean;
  is_recurring: boolean;
}

export interface ImportMetadata {
  kind: 'ordered_quote';
  external_number: string | null;
  external_url: string | null;
  content_hash: string;
  options: OrderedQuoteOptions;
  opportunity_id: string | null;
  /** The first call was allowed to create serial-tracked products; a repeat needs the same permission. */
  may_create_serialized: boolean;
  lines: ImportedLine[];
  products_created: ImportedProduct[];
  warnings: string[];
  steps: Partial<Record<ImportStepName, ImportStepOutcome>>;
}

export interface ImportMapping {
  id: string;
  quoteId: string;
  metadata: ImportMetadata;
}

type MappingRow = { id: string; alga_entity_id: string; metadata: ImportMetadata | null };

function toMapping(row: MappingRow | undefined): ImportMapping | null {
  // A quote mapping written by something else is not an import this service can resume.
  if (!row || row.metadata?.kind !== 'ordered_quote') return null;
  return { id: row.id, quoteId: row.alga_entity_id, metadata: row.metadata };
}

export async function findImport(
  conn: Knex | Knex.Transaction,
  tenant: string,
  source: ParsedOrderedQuote['source'],
): Promise<ImportMapping | null> {
  const row = await tenantDb(conn, tenant).table(TABLE)
    .where({ integration_type: source.system, alga_entity_type: ENTITY_TYPE, external_entity_id: source.external_quote_id })
    .whereNull('external_realm_id')
    .whereNull('deleted_at')
    .first('id', 'alga_entity_id', 'metadata') as MappingRow | undefined;
  return toMapping(row);
}

export async function insertImport(
  trx: Knex.Transaction,
  tenant: string,
  source: ParsedOrderedQuote['source'],
  quoteId: string,
  metadata: ImportMetadata,
): Promise<string> {
  const [row] = await tenantDb(trx, tenant).table(TABLE)
    .insert({
      tenant,
      integration_type: source.system,
      alga_entity_type: ENTITY_TYPE,
      alga_entity_id: quoteId,
      external_entity_id: source.external_quote_id,
      external_realm_id: null,
      sync_status: 'synced',
      last_synced_at: new Date().toISOString(),
      metadata: JSON.stringify(metadata),
    })
    .returning('id') as Array<{ id: string }>;
  return row.id;
}

/** Lock the import row, so a step runs once however many times the same quote is sent. */
export async function lockImport(trx: Knex.Transaction, tenant: string, mappingId: string): Promise<ImportMapping> {
  const row = await tenantDb(trx, tenant).table(TABLE)
    .where({ id: mappingId })
    .forUpdate()
    .first('id', 'alga_entity_id', 'metadata') as MappingRow | undefined;
  const mapping = toMapping(row);
  if (!mapping) throw new Error('The ordered-quote import record disappeared while it was being processed');
  return mapping;
}

/** Call with the row locked: the metadata is rewritten as a whole. */
export async function saveStepOutcome(
  trx: Knex.Transaction,
  tenant: string,
  mapping: ImportMapping,
  step: ImportStepName,
  outcome: ImportStepOutcome,
): Promise<void> {
  const metadata: ImportMetadata = {
    ...mapping.metadata,
    steps: { ...mapping.metadata.steps, [step]: outcome },
  };
  const now = new Date().toISOString();
  await tenantDb(trx, tenant).table(TABLE)
    .where({ id: mapping.id })
    .update({ metadata: JSON.stringify(metadata), last_synced_at: now, updated_at: now });
}

/** Where a quote was ordered, for the quote detail. Null for a quote written in AlgaPSA. */
export async function loadQuoteExternalSource(
  conn: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<IQuoteExternalSource | null> {
  const row = await tenantDb(conn, tenant).table(TABLE)
    .where({ alga_entity_type: ENTITY_TYPE, alga_entity_id: quoteId })
    .whereNull('deleted_at')
    .orderBy('created_at', 'asc')
    .first('integration_type', 'external_entity_id', 'metadata') as
      | { integration_type: string; external_entity_id: string; metadata: ImportMetadata | null }
      | undefined;
  if (!row || row.metadata?.kind !== 'ordered_quote') return null;
  return {
    system: row.integration_type,
    external_quote_id: row.external_entity_id,
    external_number: row.metadata.external_number,
    url: row.metadata.external_url,
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([, entry]) => entry !== undefined && entry !== null)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, entry]) => [key, canonical(entry)]));
  }
  return value;
}

/** Fingerprint of the quote itself, without the options; key order and absent-versus-null do not matter. */
export function contentHash(order: ParsedOrderedQuote): string {
  const { options: _options, ...content } = order;
  const normalized = { ...content, accepted_at: new Date(order.accepted_at).toISOString() };
  return createHash('sha256').update(JSON.stringify(canonical(normalized))).digest('hex');
}

export function optionsDiffer(a: OrderedQuoteOptions, b: OrderedQuoteOptions): boolean {
  return JSON.stringify(canonical(a)) !== JSON.stringify(canonical(b));
}
