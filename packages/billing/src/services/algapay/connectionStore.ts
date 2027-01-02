import type { Knex } from 'knex';
import {
  algapayTables,
  type AlgapayConnectionRow,
  type AlgapayEventCursorRow,
  type AlgapayInvoiceDelegationRow,
  type AlgapayMerchantMappingRow,
} from '@alga-psa/db';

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

export type AlgapayMerchantMappingInsert = Pick<
  AlgapayMerchantMappingRow,
  'connection_id' | 'merchant_ref' | 'provider'
> &
  Partial<Pick<AlgapayMerchantMappingRow, 'is_default' | 'writer_generation' | 'status'>>;

export type AlgapayMerchantMappingPatch = Partial<
  Pick<AlgapayMerchantMappingRow, 'is_default' | 'writer_generation' | 'status'>
>;

export type AlgapayMerchantMappingFilter = {
  connectionId?: string;
  status?: AlgapayMerchantMappingRow['status'];
};

export type AlgapayInvoiceDelegationInsert = Pick<
  AlgapayInvoiceDelegationRow,
  'connection_id' | 'invoice_id' | 'mapping_id' | 'merchant_ref' | 'provider'
> &
  Partial<
    Pick<
      AlgapayInvoiceDelegationRow,
      | 'revision'
      | 'state'
      | 'remote_request_id'
      | 'hosted_url'
      | 'authority_expires_at'
      | 'writer_generation'
      | 'effective_amount_minor'
      | 'pending_amount_minor'
      | 'coordination_state'
    >
  >;

/**
 * Mutable reconciliation fields for an existing delegation.
 * Pinned routing fields (`connection_id`, `mapping_id`, `merchant_ref`, `provider`, `invoice_id`)
 * are intentionally excluded and can never be rewritten here.
 */
export type AlgapayDelegationReconciliationPatch = Partial<
  Pick<
    AlgapayInvoiceDelegationRow,
    | 'remote_request_id'
    | 'hosted_url'
    | 'revision'
    | 'state'
    | 'authority_expires_at'
    | 'writer_generation'
    | 'effective_amount_minor'
    | 'pending_amount_minor'
    | 'coordination_state'
  >
> & {
  repaymentReplacement?: { adjustmentId: string; previousRequestId: string; commandId: string };
  externalRefundReplacement?: { commandId: string; previousRequestId: string };
};

export type AlgapayEventCursorUpsert = {
  cursor: string | null;
  last_sequence: number;
  last_polled_at?: Date | null;
};

/** Read-only tenant-scoped queries usable both inside a transaction and for pure-local gate checks. */
export interface AlgaPayConnectionReads {
  latest(tenant: string): Promise<AlgapayConnectionRow | null>;
  findById(tenant: string, connectionId: string): Promise<AlgapayConnectionRow | null>;
  listConnections(tenant: string): Promise<AlgapayConnectionRow[]>;
  listMappings(tenant: string, filter?: AlgapayMerchantMappingFilter): Promise<AlgapayMerchantMappingRow[]>;
  findMappingById(tenant: string, mappingId: string): Promise<AlgapayMerchantMappingRow | null>;
  findMappingByMerchant(
    tenant: string,
    connectionId: string,
    merchantRef: string,
    provider: string,
  ): Promise<AlgapayMerchantMappingRow | null>;
  findDefaultMapping(tenant: string): Promise<AlgapayMerchantMappingRow | null>;
  findDelegationById(tenant: string, delegationId: string): Promise<AlgapayInvoiceDelegationRow | null>;
  findDelegationByInvoiceId(tenant: string, invoiceId: string): Promise<AlgapayInvoiceDelegationRow | null>;
  listDelegationsByConnection(tenant: string, connectionId: string): Promise<AlgapayInvoiceDelegationRow[]>;
  findEventCursor(tenant: string, connectionId: string): Promise<AlgapayEventCursorRow | null>;
}

/** Operations available inside one tenant-locked unit of work. Every call is tenant scoped. */
export interface AlgaPayConnectionTx extends Omit<AlgaPayConnectionReads, 'latest'> {
  /** Latest connection row for the tenant (any status), or null. Locks it for update. */
  findLatest(tenant: string): Promise<AlgapayConnectionRow | null>;
  /** Tenant-scoped lookup by id; a row of another tenant is indistinguishable from a missing row. */
  findById(tenant: string, connectionId: string): Promise<AlgapayConnectionRow | null>;
  insert(tenant: string, values: AlgapayConnectionInsert): Promise<AlgapayConnectionRow>;
  update(tenant: string, connectionId: string, patch: AlgapayConnectionPatch): Promise<AlgapayConnectionRow>;
  insertMapping(tenant: string, values: AlgapayMerchantMappingInsert): Promise<AlgapayMerchantMappingRow>;
  updateMapping(
    tenant: string,
    connectionId: string,
    mappingId: string,
    patch: AlgapayMerchantMappingPatch,
  ): Promise<AlgapayMerchantMappingRow>;
  clearDefaultMappings(tenant: string, exceptMappingId?: string): Promise<void>;
  updateMappingsByConnection(
    tenant: string,
    connectionId: string,
    patch: AlgapayMerchantMappingPatch,
  ): Promise<AlgapayMerchantMappingRow[]>;
  insertDelegation(tenant: string, values: AlgapayInvoiceDelegationInsert): Promise<AlgapayInvoiceDelegationRow>;
  updateDelegationReconciliation(
    tenant: string,
    connectionId: string,
    delegationId: string,
    patch: AlgapayDelegationReconciliationPatch,
  ): Promise<AlgapayInvoiceDelegationRow>;
  upsertEventCursor(
    tenant: string,
    connectionId: string,
    values: AlgapayEventCursorUpsert,
  ): Promise<AlgapayEventCursorRow>;
}

/** Persistence port for the connection lifecycle, routing, transfer and publish gate. */
export interface AlgaPayConnectionStore extends AlgaPayConnectionReads {
  /** Runs `fn` in a transaction that serializes concurrent lifecycle work for the tenant. */
  transaction<T>(tenant: string, fn: (tx: AlgaPayConnectionTx) => Promise<T>): Promise<T>;
}

function readsFor(conn: Knex | Knex.Transaction, lock: boolean): AlgaPayConnectionReads {
  const maybeLock = <T extends Knex.QueryBuilder>(qb: T): T => (lock ? (qb.forUpdate() as T) : qb);
  return {
    async latest(tenant) {
      const row = await maybeLock(
        algapayTables(conn, tenant)
          .connections()
          .orderBy('created_at', 'desc')
          .orderBy('connection_id', 'desc'),
      ).first();
      return (row as AlgapayConnectionRow | undefined) ?? null;
    },
    async findById(tenant, connectionId) {
      const row = await maybeLock(
        algapayTables(conn, tenant).connections().where({ connection_id: connectionId }),
      ).first();
      return (row as AlgapayConnectionRow | undefined) ?? null;
    },
    async listConnections(tenant) {
      const rows = await maybeLock(
        algapayTables(conn, tenant)
          .connections()
          .orderBy('created_at', 'desc')
          .orderBy('connection_id', 'desc'),
      );
      return rows as AlgapayConnectionRow[];
    },
    async listMappings(tenant, filter) {
      let qb = algapayTables(conn, tenant)
        .merchantMappings()
        .orderBy('created_at', 'asc')
        .orderBy('mapping_id', 'asc');
      if (filter?.connectionId) qb = qb.where({ connection_id: filter.connectionId });
      if (filter?.status) qb = qb.where({ status: filter.status });
      const rows = await maybeLock(qb);
      return rows as AlgapayMerchantMappingRow[];
    },
    async findMappingById(tenant, mappingId) {
      const row = await maybeLock(
        algapayTables(conn, tenant).merchantMappings().where({ mapping_id: mappingId }),
      ).first();
      return (row as AlgapayMerchantMappingRow | undefined) ?? null;
    },
    async findMappingByMerchant(tenant, connectionId, merchantRef, provider) {
      const row = await maybeLock(
        algapayTables(conn, tenant).merchantMappings().where({
          connection_id: connectionId,
          merchant_ref: merchantRef,
          provider,
        }),
      ).first();
      return (row as AlgapayMerchantMappingRow | undefined) ?? null;
    },
    async findDefaultMapping(tenant) {
      const row = await maybeLock(
        algapayTables(conn, tenant).merchantMappings().where({ is_default: true, status: 'active' }),
      ).first();
      return (row as AlgapayMerchantMappingRow | undefined) ?? null;
    },
    async findDelegationById(tenant, delegationId) {
      const row = await maybeLock(
        algapayTables(conn, tenant).invoiceDelegations().where({ delegation_id: delegationId }),
      ).first();
      return (row as AlgapayInvoiceDelegationRow | undefined) ?? null;
    },
    async findDelegationByInvoiceId(tenant, invoiceId) {
      const row = await maybeLock(
        algapayTables(conn, tenant).invoiceDelegations().where({ invoice_id: invoiceId }),
      ).first();
      return (row as AlgapayInvoiceDelegationRow | undefined) ?? null;
    },
    async listDelegationsByConnection(tenant, connectionId) {
      const rows = await maybeLock(
        algapayTables(conn, tenant)
          .invoiceDelegations()
          .where({ connection_id: connectionId })
          .orderBy('created_at', 'asc')
          .orderBy('delegation_id', 'asc'),
      );
      return rows as AlgapayInvoiceDelegationRow[];
    },
    async findEventCursor(tenant, connectionId) {
      const row = await maybeLock(
        algapayTables(conn, tenant).eventCursors().where({ connection_id: connectionId }),
      ).first();
      return (row as AlgapayEventCursorRow | undefined) ?? null;
    },
  };
}

function txFor(trx: Knex.Transaction, now: () => Date): AlgaPayConnectionTx {
  const reads = readsFor(trx, true);
  return {
    findLatest: reads.latest,
    findById: reads.findById,
    listConnections: reads.listConnections,
    listMappings: reads.listMappings,
    findMappingById: reads.findMappingById,
    findMappingByMerchant: reads.findMappingByMerchant,
    findDefaultMapping: reads.findDefaultMapping,
    findDelegationById: reads.findDelegationById,
    findDelegationByInvoiceId: reads.findDelegationByInvoiceId,
    listDelegationsByConnection: reads.listDelegationsByConnection,
    findEventCursor: reads.findEventCursor,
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
    async insertMapping(tenant, values) {
      const [row] = await algapayTables(trx, tenant)
        .merchantMappings()
        .insert({ ...values, tenant } as never)
        .returning('*');
      return row as AlgapayMerchantMappingRow;
    },
    async updateMapping(tenant, connectionId, mappingId, patch) {
      const [row] = await algapayTables(trx, tenant)
        .merchantMappings()
        .where({ connection_id: connectionId, mapping_id: mappingId })
        .update({ ...patch, updated_at: now() } as never)
        .returning('*');
      return row as AlgapayMerchantMappingRow;
    },
    async clearDefaultMappings(tenant, exceptMappingId) {
      let qb = algapayTables(trx, tenant).merchantMappings().where({ is_default: true });
      if (exceptMappingId) qb = qb.whereNot('mapping_id', exceptMappingId);
      await qb.update({ is_default: false, updated_at: now() } as never);
    },
    async updateMappingsByConnection(tenant, connectionId, patch) {
      const rows = await algapayTables(trx, tenant)
        .merchantMappings()
        .where({ connection_id: connectionId })
        .update({ ...patch, updated_at: now() } as never)
        .returning('*');
      return rows as AlgapayMerchantMappingRow[];
    },
    async insertDelegation(tenant, values) {
      const insertValues: Record<string, unknown> = { ...values, tenant };
      if ('coordination_state' in values) {
        insertValues.coordination_state =
          values.coordination_state == null ? null : JSON.stringify(values.coordination_state);
      }
      const [row] = await algapayTables(trx, tenant)
        .invoiceDelegations()
        .insert(insertValues as never)
        .returning('*');
      return row as AlgapayInvoiceDelegationRow;
    },
    async updateDelegationReconciliation(tenant, connectionId, delegationId, patch) {
      const safePatch: Record<string, unknown> = {};
      if ('remote_request_id' in patch) safePatch.remote_request_id = patch.remote_request_id;
      if ('hosted_url' in patch) safePatch.hosted_url = patch.hosted_url;
      if ('revision' in patch) safePatch.revision = patch.revision;
      if ('state' in patch) safePatch.state = patch.state;
      if ('authority_expires_at' in patch) safePatch.authority_expires_at = patch.authority_expires_at;
      if ('writer_generation' in patch) safePatch.writer_generation = patch.writer_generation;
      if ('effective_amount_minor' in patch) safePatch.effective_amount_minor = patch.effective_amount_minor;
      if ('pending_amount_minor' in patch) safePatch.pending_amount_minor = patch.pending_amount_minor;
      if ('coordination_state' in patch) {
        safePatch.coordination_state =
          patch.coordination_state == null ? null : JSON.stringify(patch.coordination_state);
      }
      const [row] = await algapayTables(trx, tenant)
        .invoiceDelegations()
        .where({ connection_id: connectionId, delegation_id: delegationId })
        .update({ ...safePatch, updated_at: now() } as never)
        .returning('*');
      return row as AlgapayInvoiceDelegationRow;
    },
    async upsertEventCursor(tenant, connectionId, values) {
      const timestamp = now();
      const [row] = await algapayTables(trx, tenant)
        .eventCursors()
        .insert({
          tenant,
          connection_id: connectionId,
          cursor: values.cursor,
          last_sequence: values.last_sequence,
          last_polled_at: values.last_polled_at ?? timestamp,
          updated_at: timestamp,
        } as never)
        .onConflict(['tenant', 'connection_id'])
        .merge({
          cursor: values.cursor,
          last_sequence: values.last_sequence,
          last_polled_at: values.last_polled_at ?? timestamp,
          updated_at: timestamp,
        } as never)
        .returning('*');
      return row as AlgapayEventCursorRow;
    },
  };
}

export function createKnexAlgaPayConnectionStore(
  knex: Knex | Knex.Transaction,
  now: () => Date = () => new Date(),
): AlgaPayConnectionStore {
  const reads = readsFor(knex, false);
  return {
    ...reads,
    async transaction(tenant, fn) {
      return knex.transaction(async (trx) => {
        // Serializes start/poll/revoke/default/transfer for one tenant, including the first insert.
        await trx.raw('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`algapay:connection:${tenant}`]);
        return fn(txFor(trx, now));
      });
    },
  };
}
