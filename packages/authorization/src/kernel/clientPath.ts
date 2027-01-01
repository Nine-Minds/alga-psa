import type { Knex } from 'knex';

// ---------------------------------------------------------------------------
// Client paths: how a record of one kind reaches its client.
//
// A polymorphic table (time_entries, tag_mappings, ...) points at records of
// several kinds with a (discriminator, id) pair. For each kind the question is
// "which client owns the record the id points at?". A `ClientPath` states that
// once, as data: the table the id lands on, zero or more parent hops, and the
// column on the last table that holds the client.
//
// Both facets are DERIVED from the one declaration, so they cannot drift:
//   - resolveClient(): the row facet, one query for one id;
//   - narrowToClients(): the SQL facet, a correlated EXISTS body.
// Every hop joins on `tenant` as well as the key (Citus co-location, and no
// cross-tenant match is possible even for a forged id).
// ---------------------------------------------------------------------------

/** One step from a table to a parent that is closer to the client. */
export interface ClientPathHop {
  /** Column on the table the hop starts from. */
  column: string;
  /** Parent table the hop lands on. */
  table: string;
  /** Parent column that `column` matches. */
  parentColumn: string;
}

export interface ClientPath {
  /** The table an id of this kind lands on. */
  table: string;
  /** The column of `table` that holds the id. */
  idColumn: string;
  /** Hops from `table` toward the client; empty when `table` itself carries the client. */
  via?: readonly ClientPathHop[];
  /** Column of the LAST table on the path that holds the client id. */
  clientColumn: string;
  /**
   * The kernel resource the LAST table on the path is (a task's path ends at its project). A write on a record of
   * this kind is also a write on that parent, so a subject whose rules narrow the parent (a shared project) is held
   * to them. Absent for a path whose last table is not a kernel resource of its own (it ends at the client).
   */
  parent?: { resource: string; idColumn: string };
}

/** The record a path's last table holds, as the kernel's resource that governs the record the id points at. */
export interface ResourceParentRef {
  resource: string;
  id: string;
  clientId: string | null;
}

/** Where, in the outer (polymorphic) query, the SQL facet finds the row's tenant and id. */
export interface PolymorphicRowRefs {
  tenantRef: string;
  /**
   * The tenant being read, as a constant. When given, the subquery also pins its first relation to it besides
   * correlating on `tenantRef`. Citus plans a query on one shard only when it sees every relation restricted to the
   * same tenant value, and it does not carry the correlation into a subquery nested under an OR beside other
   * subqueries (a co-managed seat's document scope); without the constant such a query fails to plan.
   */
  tenant?: string;
  idRef: string;
}

/** Both facets for one discriminator value of one resolver. */
export interface DiscriminatorClientResolver {
  /** Row facet: the client that owns record `id`, or null when it has none or does not exist. */
  resolveClient(db: Knex | Knex.Transaction, tenant: string, id: string): Promise<string | null>;
  /**
   * Bulk row facet: the owning client of every id, in one query. An id that has no client or does not
   * exist maps to null. Derived from the same path as `resolveClient`, so the two cannot disagree.
   */
  resolveClients(db: Knex | Knex.Transaction, tenant: string, ids: readonly string[]): Promise<Map<string, string | null>>;
  /**
   * The kernel resource that governs record `id` and its identity, read along the same path as the client, or null
   * when the kind declares no parent resource or the record does not exist.
   */
  resolveParent(db: Knex | Knex.Transaction, tenant: string, id: string): Promise<ResourceParentRef | null>;
  /** The kernel resource type `resolveParent` answers with, known without reading anything. */
  readonly parentResource: string | null;
  /** Scalar SQL facet of the same path; absent for custom resolvers without SQL projection. */
  clientSql?(db: Knex, refs: PolymorphicRowRefs): Knex.QueryBuilder;
  /**
   * SQL facet: fill `subquery` (the body of an `EXISTS`) so that it matches only
   * when the record the outer row points at belongs to one of `clientIds`.
   */
  narrowToClients(subquery: Knex.QueryBuilder, refs: PolymorphicRowRefs, clientIds: readonly string[]): void;
  /**
   * SQL facet: fill `subquery` (the body of an `EXISTS`) so that it matches when the record the outer row
   * points at has A client, any client. Negated, this is "the row has no client": the row facet's null.
   */
  narrowToOwned(subquery: Knex.QueryBuilder, refs: PolymorphicRowRefs): void;
}

function joinPath(query: Knex.QueryBuilder, path: ClientPath): string {
  let previous = 'p0';
  (path.via ?? []).forEach((hop, index) => {
    const alias = `p${index + 1}`;
    query.join(`${hop.table} as ${alias}`, function onHop(this: Knex.JoinClause) {
      this.on(`${alias}.tenant`, `${previous}.tenant`).andOn(`${alias}.${hop.parentColumn}`, `${previous}.${hop.column}`);
    });
    previous = alias;
  });
  return previous;
}

/** The shared body of both SQL facets: the record the outer row points at, joined along the path. Returns the last alias. */
function pointedAt(subquery: Knex.QueryBuilder, path: ClientPath, refs: PolymorphicRowRefs): string {
  subquery.from(`${path.table} as p0`).select('p0.tenant');
  const last = joinPath(subquery, path);
  subquery
    .whereRaw('?? = ??', ['p0.tenant', refs.tenantRef])
    .whereRaw('?? = ??', [`p0.${path.idColumn}`, refs.idRef]);
  if (refs.tenant) subquery.where('p0.tenant', refs.tenant);
  return last;
}

/** Build both facets from one path declaration. */
export function clientPath(path: ClientPath): DiscriminatorClientResolver {
  return {
    parentResource: path.parent?.resource ?? null,
    clientSql(db, refs) {
      const query = db.queryBuilder();
      const last = pointedAt(query, path, refs);
      return query.clearSelect().select(`${last}.${path.clientColumn}`).limit(1);
    },
    async resolveParent(db, tenant, id) {
      if (!id || !path.parent) return null;
      const query = db.queryBuilder().from(`${path.table} as p0`);
      const last = joinPath(query, path);
      const row = await query
        .where('p0.tenant', tenant)
        .where(`p0.${path.idColumn}`, id)
        .first<{ parent_id: string | null; client_id: string | null } | undefined>({
          parent_id: `${last}.${path.parent.idColumn}`,
          client_id: `${last}.${path.clientColumn}`,
        });
      return row?.parent_id ? { resource: path.parent.resource, id: String(row.parent_id), clientId: row.client_id ?? null } : null;
    },
    async resolveClient(db, tenant, id) {
      if (!id) return null;
      const query = db.queryBuilder().from(`${path.table} as p0`);
      const last = joinPath(query, path);
      const row = await query
        .where('p0.tenant', tenant)
        .where(`p0.${path.idColumn}`, id)
        .first<{ client_id: string | null } | undefined>({ client_id: `${last}.${path.clientColumn}` });
      return row?.client_id ?? null;
    },
    async resolveClients(db, tenant, ids) {
      const owners = new Map<string, string | null>();
      const wanted = [...new Set(ids.filter(Boolean))];
      if (wanted.length === 0) return owners;
      for (const id of wanted) owners.set(id, null);
      const query = db.queryBuilder().from(`${path.table} as p0`);
      const last = joinPath(query, path);
      const rows = await query
        .where('p0.tenant', tenant)
        .whereIn(`p0.${path.idColumn}`, wanted)
        .select<Array<{ id: string; client_id: string | null }>>({
          id: `p0.${path.idColumn}`,
          client_id: `${last}.${path.clientColumn}`,
        });
      for (const row of rows) owners.set(String(row.id), row.client_id ?? null);
      return owners;
    },
    narrowToClients(subquery, refs, clientIds) {
      const last = pointedAt(subquery, path, refs);
      subquery.whereIn(`${last}.${path.clientColumn}`, [...clientIds]);
    },
    narrowToOwned(subquery, refs) {
      const last = pointedAt(subquery, path, refs);
      subquery.whereNotNull(`${last}.${path.clientColumn}`);
    },
  };
}
