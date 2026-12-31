import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { algapayTables } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * AlgaPay local persistence (plan pl-9b55ce36, S2): proves the schema itself rejects cross-tenant and
 * cross-connection references and duplicate owners/events/keys, each by SQLSTATE.
 *
 * Run: npx vitest run --root server src/test/integration/algapayPersistence.integration.test.ts
 * (needs a reachable Postgres; bootstraps a throwaway database with every migration).
 */

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_persistence_test_${randomUUID().replaceAll('-', '')}`;
const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';
let db: Knex;

interface Fixture {
  tenant: string;
  invoiceId: string;
  connectionX: string;
  connectionY: string;
  mappingX: string;
  delegationX: string;
}

async function createInvoice(tenant: string): Promise<string> {
  const clientId = await createClient(db, tenant, `AlgaPay client ${randomUUID().slice(0, 6)}`);
  const invoiceId = randomUUID();
  await db('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    invoice_number: `ALGAPAY-${invoiceId.slice(0, 8)}`,
    invoice_date: new Date(),
    due_date: new Date(),
    total_amount: 345000,
    status: 'sent',
    client_id: clientId,
    currency_code: 'USD',
  });
  return invoiceId;
}

async function createConnection(tenant: string): Promise<string> {
  const connectionId = randomUUID();
  await db('algapay_connections').insert({
    tenant,
    connection_id: connectionId,
    installation_ref: `inst-${connectionId.slice(0, 8)}`,
    tenant_ref: `opaque-${connectionId.slice(0, 8)}`,
  });
  return connectionId;
}

async function createMapping(tenant: string, connectionId: string): Promise<string> {
  const mappingId = randomUUID();
  await db('algapay_merchant_mappings').insert({
    tenant, connection_id: connectionId, mapping_id: mappingId,
    merchant_ref: `merchant-${mappingId.slice(0, 8)}`, provider: 'sandbox',
  });
  return mappingId;
}

async function createDelegation(
  tenant: string, connectionId: string, mappingId: string, invoiceId: string,
): Promise<string> {
  const delegationId = randomUUID();
  await db('algapay_invoice_delegations').insert({
    tenant, connection_id: connectionId, delegation_id: delegationId, invoice_id: invoiceId,
    mapping_id: mappingId, merchant_ref: 'merchant', provider: 'sandbox',
  });
  return delegationId;
}

async function fixture(): Promise<Fixture> {
  const tenant = await createTenant(db, `AlgaPay tenant ${randomUUID().slice(0, 6)}`);
  const invoiceId = await createInvoice(tenant);
  const connectionX = await createConnection(tenant);
  const connectionY = await createConnection(tenant);
  const mappingX = await createMapping(tenant, connectionX);
  const delegationX = await createDelegation(tenant, connectionX, mappingX, invoiceId);
  return { tenant, invoiceId, connectionX, connectionY, mappingX, delegationX };
}

const sqlstate = (code: string) => ({ code });

describeDb('AlgaPay local persistence (database)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
  }, 180_000);

  afterAll(async () => {
    await db?.destroy();
    const admin = knex({ client: 'pg', connection: {
      host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
    }, pool: { min: 0, max: 1 } });
    try { await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]); }
    finally { await admin.destroy(); }
  });

  it('accepts a valid connection graph through the tenant-scoped accessors', async () => {
    const f = await fixture();
    const t = algapayTables(db, f.tenant);

    await t.deliveryRecords().insert({
      tenant: f.tenant, connection_id: f.connectionX, delegation_id: f.delegationX, communication_key: 'original',
      communication_kind: 'original', owner: 'psa', send_reference: `send-${randomUUID()}`, status: 'pending',
    } as never);
    await t.eventInbox().insert({
      tenant: f.tenant, connection_id: f.connectionX, event_id: 'evt-1', sequence: 1, schema_version: 1,
      event_type: 'payment.succeeded', occurred_at: new Date(), payload: {},
    } as never);
    await t.eventCursors().insert({ tenant: f.tenant, connection_id: f.connectionX, cursor: 'c1', last_sequence: 1 } as never);
    await t.commandOutbox().insert({
      tenant: f.tenant, connection_id: f.connectionX, delegation_id: f.delegationX, operation: 'publish',
      idempotency_key: 'publish:1', payload: {},
    } as never);
    await t.attemptReservations().insert({
      tenant: f.tenant, connection_id: f.connectionX, delegation_id: f.delegationX, attempt_ref: 'att-1', revision: 1,
      amount_minor: 345000, currency_code: 'USD', expires_at: new Date(Date.now() + 60_000),
    } as never);
    await db('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: f.connectionX, transaction_id: 'txn-1', delegation_id: f.delegationX,
      transaction_kind: 'payment', amount_minor: 345000, currency_code: 'USD', first_event_id: 'evt-1',
    });
    await db('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: f.connectionX, transaction_id: 'txn-1-correction',
      original_transaction_id: 'txn-1', transaction_kind: 'correction', amount_minor: -1000, currency_code: 'USD',
    });
    await db('algapay_allocation_identities').insert({
      tenant: f.tenant, connection_id: f.connectionX, allocation_id: 'alloc-1', transaction_id: 'txn-1',
      invoice_id: f.invoiceId, amount_minor: 345000, currency_code: 'USD',
    });

    expect(await t.connections().where({ connection_id: f.connectionX }).first()).toMatchObject({ status: 'pending_authorization' });
    expect(await t.merchantMappings().where({ mapping_id: f.mappingX }).first()).toMatchObject({ writer_generation: 1 });
    expect(await t.invoiceDelegations().where({ invoice_id: f.invoiceId }).first()).toMatchObject({ revision: 1 });
    expect(await t.deliveryRecords().count('* as n').first()).toMatchObject({ n: '1' });
  });

  it("rejects a tenant B row that references tenant A's connection, invoice or mapping (23503)", async () => {
    const a = await fixture();
    const b = await fixture();

    await expect(createMapping(b.tenant, a.connectionX)).rejects.toMatchObject(sqlstate(FK_VIOLATION));
    await expect(db('algapay_event_cursors').insert({ tenant: b.tenant, connection_id: a.connectionX }))
      .rejects.toMatchObject(sqlstate(FK_VIOLATION));
    // tenant B delegating tenant A's invoice
    await expect(createDelegation(b.tenant, b.connectionX, b.mappingX, a.invoiceId))
      .rejects.toMatchObject(sqlstate(FK_VIOLATION));
    // tenant B delegation pinned to tenant A's mapping (own connection, foreign mapping)
    const secondInvoice = await createInvoice(b.tenant);
    await expect(createDelegation(b.tenant, b.connectionX, a.mappingX, secondInvoice))
      .rejects.toMatchObject(sqlstate(FK_VIOLATION));
    // tenant B child of tenant A's delegation
    await expect(db('algapay_command_outbox').insert({
      tenant: b.tenant, connection_id: a.connectionX, delegation_id: a.delegationX, operation: 'publish', idempotency_key: 'k',
    })).rejects.toMatchObject(sqlstate(FK_VIOLATION));
    // tenant B allocation against tenant A's invoice
    await db('algapay_transaction_identities').insert({
      tenant: b.tenant, connection_id: b.connectionX, transaction_id: 'txn-b', transaction_kind: 'payment',
      amount_minor: 1, currency_code: 'USD',
    });
    await expect(db('algapay_allocation_identities').insert({
      tenant: b.tenant, connection_id: b.connectionX, allocation_id: 'alloc-b', transaction_id: 'txn-b',
      invoice_id: a.invoiceId, amount_minor: 1, currency_code: 'USD',
    })).rejects.toMatchObject(sqlstate(FK_VIOLATION));
  });

  it('rejects a child that references connection X in a parent keyed under connection Y, same tenant (23503)', async () => {
    const f = await fixture();
    const mappingY = await createMapping(f.tenant, f.connectionY);
    const otherInvoice = await createInvoice(f.tenant);

    // delegation under X pinned to a mapping under Y
    await expect(createDelegation(f.tenant, f.connectionX, mappingY, otherInvoice))
      .rejects.toMatchObject(sqlstate(FK_VIOLATION));
    // outbox / delivery / reservation under Y pointing at X's delegation
    await expect(db('algapay_command_outbox').insert({
      tenant: f.tenant, connection_id: f.connectionY, delegation_id: f.delegationX, operation: 'publish', idempotency_key: 'k',
    })).rejects.toMatchObject(sqlstate(FK_VIOLATION));
    await expect(db('algapay_delivery_records').insert({
      tenant: f.tenant, connection_id: f.connectionY, delegation_id: f.delegationX, communication_key: 'original',
      communication_kind: 'original', owner: 'psa', send_reference: 's',
    })).rejects.toMatchObject(sqlstate(FK_VIOLATION));
    await expect(db('algapay_attempt_reservations').insert({
      tenant: f.tenant, connection_id: f.connectionY, delegation_id: f.delegationX, attempt_ref: 'a', revision: 1,
      amount_minor: 1, currency_code: 'USD', expires_at: new Date(Date.now() + 60_000),
    })).rejects.toMatchObject(sqlstate(FK_VIOLATION));

    // transaction under Y naming X's event, and allocation under Y naming X's transaction
    await db('algapay_event_inbox').insert({
      tenant: f.tenant, connection_id: f.connectionX, event_id: 'evt-x', sequence: 1, schema_version: 1,
      event_type: 'payment.succeeded', occurred_at: new Date(),
    });
    await db('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: f.connectionX, transaction_id: 'txn-x', transaction_kind: 'payment',
      amount_minor: 1, currency_code: 'USD',
    });
    await expect(db('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: f.connectionY, transaction_id: 'txn-y', transaction_kind: 'payment',
      amount_minor: 1, currency_code: 'USD', first_event_id: 'evt-x',
    })).rejects.toMatchObject(sqlstate(FK_VIOLATION));
    await expect(db('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: f.connectionY, transaction_id: 'txn-y2', original_transaction_id: 'txn-x',
      transaction_kind: 'correction', amount_minor: -1, currency_code: 'USD',
    })).rejects.toMatchObject(sqlstate(FK_VIOLATION));
    await expect(db('algapay_allocation_identities').insert({
      tenant: f.tenant, connection_id: f.connectionY, allocation_id: 'alloc-y', transaction_id: 'txn-x',
      invoice_id: f.invoiceId, amount_minor: 1, currency_code: 'USD',
    })).rejects.toMatchObject(sqlstate(FK_VIOLATION));
  });

  it('rejects a duplicate delivery owner, inbox event and outbox key (23505)', async () => {
    const f = await fixture();
    const delivery = (overrides: Record<string, unknown> = {}) => db('algapay_delivery_records').insert({
      tenant: f.tenant, connection_id: f.connectionX, delegation_id: f.delegationX, communication_key: 'reminder:1',
      communication_kind: 'reminder', owner: 'algapay', send_reference: `send-${randomUUID()}`, ...overrides,
    });
    await delivery();
    // same communication claimed by the other owner
    await expect(delivery({ owner: 'psa' })).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));
    // same send reference reused for another communication
    const reused = `send-${randomUUID()}`;
    await delivery({ communication_key: 'reminder:2', send_reference: reused });
    await expect(delivery({ communication_key: 'reminder:3', send_reference: reused }))
      .rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    const event = (overrides: Record<string, unknown> = {}) => db('algapay_event_inbox').insert({
      tenant: f.tenant, connection_id: f.connectionX, event_id: 'evt-dup', sequence: 10, schema_version: 1,
      event_type: 'request.updated', occurred_at: new Date(), ...overrides,
    });
    await event();
    await expect(event({ sequence: 11 })).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));
    // the same event id is legitimately independent on another connection
    await expect(db('algapay_event_inbox').insert({
      tenant: f.tenant, connection_id: f.connectionY, event_id: 'evt-dup', sequence: 10, schema_version: 1,
      event_type: 'request.updated', occurred_at: new Date(),
    })).resolves.toBeDefined();

    const command = () => db('algapay_command_outbox').insert({
      tenant: f.tenant, connection_id: f.connectionX, delegation_id: f.delegationX, operation: 'publish',
      idempotency_key: 'publish:dup',
    });
    await command();
    await expect(command()).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));
  });

  it('allows one delegation per invoice, one active attempt per request, and one cursor per connection', async () => {
    const f = await fixture();
    await expect(createDelegation(f.tenant, f.connectionX, f.mappingX, f.invoiceId))
      .rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    const reserve = (attemptRef: string) => db('algapay_attempt_reservations').insert({
      tenant: f.tenant, connection_id: f.connectionX, delegation_id: f.delegationX, attempt_ref: attemptRef,
      revision: 1, amount_minor: 100, currency_code: 'USD', expires_at: new Date(Date.now() + 60_000),
    });
    await reserve('att-a');
    await expect(reserve('att-b')).rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));

    await db('algapay_event_cursors').insert({ tenant: f.tenant, connection_id: f.connectionX });
    await expect(db('algapay_event_cursors').insert({ tenant: f.tenant, connection_id: f.connectionX }))
      .rejects.toMatchObject(sqlstate(UNIQUE_VIOLATION));
  });
});
