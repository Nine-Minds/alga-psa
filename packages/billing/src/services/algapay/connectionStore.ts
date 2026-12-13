import type { Knex } from 'knex';
import { algapayTables, type AlgapayConnectionRow } from '@alga-psa/db';

export type AlgapayConnectionInsert = Pick<
  AlgapayConnectionRow,
  'installation_ref' | 'tenant_ref' | 'status' | 'health' | 'capabilities' | 'grants'
>;

export type AlgapayConnectionPatch = Partial<
  Pick<
    AlgapayConnectionRow,
    'installation_ref' | 'tenant_ref' | 'status' | 'health' | 'terms_ref' | 'grants' | 'capabilities' | 'last_sync_at' | 'revoked_at'
  >
>;

/** Operations available inside one tenant-locked unit of work. Every call is tenant scoped. */
export interface AlgaPayConnectionTx {
  /** Latest connection row for the tenant (any status), or null. Locks it for update. */
  findLatest(tenant: string): Promise<AlgapayConnectionRow | null>;
  /** Tenant-scoped lookup by id; a row of another tenant is indistinguishable from a missing row. */
  findById(tenant: string, connectionId: string): Promise<AlgapayConnectionRow | null>;
  insert(tenant: string, values: AlgapayConnectionInsert): Promise<AlgapayConnectionRow>;
  update(tenant: string, connectionId: string, patch: AlgapayConnectionPatch): Promise<AlgapayConnectionRow>;
}

/** Persistence port for the connection lifecycle. The knex implementation is below. */
export interface AlgaPayConnectionStore {
  /** Runs `fn` in a transaction that serializes concurrent lifecycle work for the tenant. */
  transaction<T>(tenant: string, fn: (tx: AlgaPayConnectionTx) => Promise<T>): Promise<T>;
  /** Non-locking read of the tenant's latest row, for the usability guard. */
  latest(tenant: string): Promise<AlgapayConnectionRow | null>;
}

function txFor(trx: Knex.Transaction, now: () => Date): AlgaPayConnectionTx {
  return {
    async findLatest(tenant) {
      const row = await algapayTables(trx, tenant)
        .connections()
        .orderBy('created_at', 'desc')
        .orderBy('connection_id', 'desc')
        .forUpdate()
        .first();
      return (row as AlgapayConnectionRow | undefined) ?? null;
    },
    async findById(tenant, connectionId) {
      const row = await algapayTables(trx, tenant).connections().where({ connection_id: connectionId }).forUpdate().first();
      return (row as AlgapayConnectionRow | undefined) ?? null;
    },
    async insert(tenant, values) {
      const [row] = await algapayTables(trx, tenant)
        .connections()
        .insert({ ...values, tenant } as never)
        .returning('*');
      return row as AlgapayConnectionRow;
    },
    async update(tenant, connectionId, patch) {
      const [row] = await algapayTables(trx, tenant)
        .connections()
        .where({ connection_id: connectionId })
        .update({ ...patch, updated_at: now() } as never)
        .returning('*');
      return row as AlgapayConnectionRow;
    },
  };
}

export function createKnexAlgaPayConnectionStore(
  knex: Knex,
  now: () => Date = () => new Date(),
): AlgaPayConnectionStore {
  return {
    async transaction(tenant, fn) {
      return knex.transaction(async (trx) => {
        // Serializes start/poll/revoke for one tenant, including the first insert, which has no row to lock yet.
        await trx.raw('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`algapay:connection:${tenant}`]);
        return fn(txFor(trx, now));
      });
    },
    async latest(tenant) {
      const row = await algapayTables(knex, tenant)
        .connections()
        .orderBy('created_at', 'desc')
        .orderBy('connection_id', 'desc')
        .first();
      return (row as AlgapayConnectionRow | undefined) ?? null;
    },
  };
}
