import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveRowClients } from '@alga-psa/authorization/kernel';
import type { SearchDoc, SearchObjectType } from '@alga-psa/types';
import { STRICT_CLIENT_SCOPE_OBJECT_TYPES } from './policy';

/**
 * Where a search document gets its client scope from:
 * - `manifest` (default when `kind` is omitted): a table the tenant table manifest declares
 *   as client-owned (`by: 'column'` or `by: 'resolver'`), resolved via `resolveRowClients`.
 * - `join`: a child table whose client lives on a parent table (e.g. `invoice_items -> invoices`,
 *   `project_tasks -> project_phases -> projects`), resolved via tenant-scoped `tenantJoin`.
 */
export interface ManifestClientScopeSource {
  readonly kind?: 'manifest';
  readonly table: string;
  readonly keyColumn: string;
}

export interface JoinClientScopeSource {
  readonly kind: 'join';
  readonly table: string;
  readonly alias: string;
  readonly keyColumn: string;
  readonly joins: readonly {
    readonly table: string;
    readonly alias: string;
    readonly leftColumn: string;
    readonly rightColumn: string;
  }[];
  readonly clientColumn: string;
}

export type ClientScopeSource = ManifestClientScopeSource | JoinClientScopeSource;

/**
 * Every `client-owned` search object type in `SEARCH_TYPE_POLICY` has an entry here so both
 * indexers (`attachClientScopes`), verifiers (`clientOwnedRecordVisible`), and the per-tenant
 * backfill job (`searchClientScopeReindexHandler`) resolve client ownership from one source of truth.
 */
export const CLIENT_SCOPE_SOURCES = {
  client: { table: 'clients', keyColumn: 'client_id' },
  contact: { table: 'contacts', keyColumn: 'contact_name_id' },
  interaction: { table: 'interactions', keyColumn: 'interaction_id' },
  time_entry: { table: 'time_entries', keyColumn: 'entry_id' },
  // A document has no client column: it reaches clients through its associations (document_entity resolver).
  document: { table: 'document_associations', keyColumn: 'document_id' },
  // A schedule entry reaches its client through its work item (work_item resolver).
  schedule_entry: { table: 'schedule_entries', keyColumn: 'entry_id' },
  ticket: { table: 'tickets', keyColumn: 'ticket_id' },
  ticket_comment: {
    kind: 'join',
    table: 'comments',
    alias: 'c',
    keyColumn: 'comment_id',
    joins: [{ table: 'tickets', alias: 't', leftColumn: 't.ticket_id', rightColumn: 'c.ticket_id' }],
    clientColumn: 't.client_id',
  },
  project: { table: 'projects', keyColumn: 'project_id' },
  project_phase: {
    kind: 'join',
    table: 'project_phases',
    alias: 'ph',
    keyColumn: 'phase_id',
    joins: [{ table: 'projects', alias: 'p', leftColumn: 'p.project_id', rightColumn: 'ph.project_id' }],
    clientColumn: 'p.client_id',
  },
  project_task: {
    kind: 'join',
    table: 'project_tasks',
    alias: 'pt',
    keyColumn: 'task_id',
    joins: [
      { table: 'project_phases', alias: 'ph', leftColumn: 'ph.phase_id', rightColumn: 'pt.phase_id' },
      { table: 'projects', alias: 'p', leftColumn: 'p.project_id', rightColumn: 'ph.project_id' },
    ],
    clientColumn: 'p.client_id',
  },
  project_task_comment: {
    kind: 'join',
    table: 'project_task_comments',
    alias: 'ptc',
    keyColumn: 'task_comment_id',
    joins: [
      { table: 'project_tasks', alias: 'pt', leftColumn: 'pt.task_id', rightColumn: 'ptc.task_id' },
      { table: 'project_phases', alias: 'ph', leftColumn: 'ph.phase_id', rightColumn: 'pt.phase_id' },
      { table: 'projects', alias: 'p', leftColumn: 'p.project_id', rightColumn: 'ph.project_id' },
    ],
    clientColumn: 'p.client_id',
  },
  asset: { table: 'assets', keyColumn: 'asset_id' },
  sales_order: { table: 'sales_orders', keyColumn: 'so_id' },
  stock_unit: { table: 'stock_units', keyColumn: 'unit_id' },
  invoice: { table: 'invoices', keyColumn: 'invoice_id' },
  invoice_item: {
    kind: 'join',
    table: 'invoice_items',
    alias: 'ii',
    keyColumn: 'item_id',
    joins: [{ table: 'invoices', alias: 'i', leftColumn: 'i.invoice_id', rightColumn: 'ii.invoice_id' }],
    clientColumn: 'i.client_id',
  },
  invoice_annotation: {
    kind: 'join',
    table: 'invoice_annotations',
    alias: 'ia',
    keyColumn: 'annotation_id',
    joins: [{ table: 'invoices', alias: 'i', leftColumn: 'i.invoice_id', rightColumn: 'ia.invoice_id' }],
    clientColumn: 'i.client_id',
  },
  client_contract: { table: 'client_contracts', keyColumn: 'client_contract_id' },
  service_request_submission: { table: 'service_request_submissions', keyColumn: 'submission_id' },
} as const satisfies Record<string, ClientScopeSource>;

export type ClientScopedObjectType = keyof typeof CLIENT_SCOPE_SOURCES;

export function isClientScopedObjectType(objectType: string): objectType is ClientScopedObjectType {
  return Object.hasOwn(CLIENT_SCOPE_SOURCES, objectType);
}

/** Ordered list of all registry-declared client-owned search types for backfill and validation. */
export const BACKFILL_CLIENT_SCOPE_OBJECT_TYPES: readonly ClientScopedObjectType[] = Object.freeze(
  STRICT_CLIENT_SCOPE_OBJECT_TYPES.filter((type): type is ClientScopedObjectType => isClientScopedObjectType(type)),
);

/**
 * A record has one client scope. A record that reaches no client has none (NULL: strict types hide it
 * from narrowed subjects). A record that reaches several clients (a document linked to tickets of two
 * clients) is ambiguous, and an ambiguous owner is also NULL: no narrowed subject is shown a record
 * that may belong to a client they cannot read.
 */
export function clientScopeFromClients(clientIds: readonly string[]): string | null {
  const distinct = [...new Set(clientIds)];
  return distinct.length === 1 ? distinct[0] : null;
}

async function resolveJoinedClientScopes(
  knex: Knex,
  tenant: string,
  source: JoinClientScopeSource,
  objectIds: readonly string[],
): Promise<Map<string, string | null>> {
  const wanted = [...new Set(objectIds.filter(Boolean))];
  if (wanted.length === 0) return new Map();

  const scoped = tenantDb(knex, tenant);
  const query = scoped.table(`${source.table} as ${source.alias}`);
  for (const join of source.joins) {
    scoped.tenantJoin(query, `${join.table} as ${join.alias}`, join.leftColumn, join.rightColumn);
  }
  const rows = (await query
    .whereIn(`${source.alias}.${source.keyColumn}`, wanted)
    .select<{ key: string; client_id: string | null }[]>({
      key: `${source.alias}.${source.keyColumn}`,
      client_id: source.clientColumn,
    })) as Array<{ key: string; client_id: string | null }>;

  const owners = new Map<string, Set<string>>();
  for (const id of wanted) owners.set(id, new Set());
  for (const row of rows) {
    if (row.client_id) owners.get(String(row.key))?.add(row.client_id);
  }
  return new Map(objectIds.map((id) => [id, clientScopeFromClients([...(owners.get(id) ?? [])])]));
}

/** Resolve client scopes for many records of one type with one bulk lookup. */
export async function resolveClientScopes(
  knex: Knex,
  tenant: string,
  objectType: ClientScopedObjectType,
  objectIds: readonly string[],
): Promise<Map<string, string | null>> {
  const source: ClientScopeSource = CLIENT_SCOPE_SOURCES[objectType];
  if (source.kind === 'join') {
    return resolveJoinedClientScopes(knex, tenant, source, objectIds);
  }
  const owners = await resolveRowClients(knex, tenant, source.table, source.keyColumn, objectIds);
  return new Map(objectIds.map((id) => [id, clientScopeFromClients(owners.get(id) ?? [])]));
}

/** Set `acl.clientScopeId` on freshly built docs of `objectType`. */
export async function attachClientScopes(
  knex: Knex,
  tenant: string,
  objectType: ClientScopedObjectType,
  docs: SearchDoc[],
): Promise<SearchDoc[]> {
  if (docs.length === 0) return docs;
  const scopes = await resolveClientScopes(knex, tenant, objectType, docs.map((doc) => doc.objectId));
  return docs.map((doc) => ({
    ...doc,
    acl: { ...doc.acl, clientScopeId: scopes.get(doc.objectId) ?? undefined },
  }));
}

export type _AssertClientScopeCoversSearchType = SearchObjectType;
