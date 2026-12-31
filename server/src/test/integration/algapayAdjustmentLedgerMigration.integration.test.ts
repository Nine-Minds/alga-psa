import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import knex, { type Knex } from 'knex';
import { describe, expect, it } from 'vitest';
import { ALGAPAY_ADJUSTMENT_TABLES, algapayAdjustmentTables } from '@alga-psa/db';
import { ensureTestAppRole, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { isDbReachable } from '../../../test-utils/requireDb';
import { createTenant } from '../../../test-utils/testDataFactory';

const requireMigration = createRequire(import.meta.url);
const migrations = fileURLToPath(new URL('../../../migrations/', import.meta.url));
const sourceIndexMigration = '20261220125900_index_algapay_adjustment_sources.cjs';
const validateOriginMigration = '20261220130100_validate_algapay_refund_origins.cjs';
const ledgerMigration = '20261220130000_create_algapay_adjustment_ledger.cjs';
const currency = 'USD';
const date = '2026-12-20T12:00:00Z';
const useCitus = process.env.TEST_DB_BACKEND === 'citus';

wireLocalTestDbEnv();
const host = process.env.DB_HOST || '127.0.0.1';
const port = Number(process.env.DB_PORT || 5432);
const reachable = await isDbReachable(host, port);
if (!reachable && (process.env.REQUIRE_DB === '1' || useCitus)) {
  throw new Error('T001 requires a reachable PostgreSQL administrator connection');
}

function dbConnection(database: string) {
  return knex({
    client: 'pg',
    connection: {
      host, port, database,
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: process.env.DB_PASSWORD_ADMIN,
    },
    pool: { min: 0, max: 2 },
  });
}

function billingTables(db: Knex, tenant: string, client: string, profile: string) {
  return {
    async invoice(amount: number, provenance: string | null = null) {
      const invoice_id = randomUUID();
      await db('invoices').insert({
        tenant, invoice_id, client_id: client, billing_profile_id: profile,
        invoice_number: invoice_id, invoice_date: date, due_date: date, finalized_at: date,
        total_amount: amount, status: 'paid', currency_code: currency,
        invoice_type: amount < 0 ? 'credit' : 'standard',
        ...(provenance ? { refund_origin_leg_id: provenance } : {}),
      });
      return invoice_id;
    },
    async payment(invoice_id: string, amount: number) {
      const payment_id = randomUUID();
      await db('invoice_payments').insert({ tenant, payment_id, invoice_id, amount, status: 'completed' });
      return payment_id;
    },
    async transaction(
      invoice_id: string, type: string, amount: number, provenance: string | null = null,
      transaction_id: string = randomUUID(),
    ) {
      await db('transactions').insert({
        tenant, transaction_id, invoice_id, type, amount, status: 'completed',
        client_id: client, billing_profile_id: profile, currency_code: currency,
        ...(provenance ? { refund_origin_leg_id: provenance } : {}),
      });
      return transaction_id;
    },
    async track(transaction_id: string, amount: number, provenance: string | null = null) {
      const credit_id = randomUUID();
      await db('credit_tracking').insert({
        tenant, credit_id, transaction_id, amount, remaining_amount: amount,
        client_id: client, billing_profile_id: profile, currency_code: currency,
        ...(provenance ? { refund_origin_leg_id: provenance } : {}),
      });
      return credit_id;
    },
    async allocate(invoice_id: string, transaction_id: string, amount: number) {
      const allocation_id = randomUUID();
      await db('credit_allocations').insert({
        tenant, allocation_id, invoice_id, transaction_id, amount, billing_profile_id: profile,
      });
      return allocation_id;
    },
  };
}

async function legacyFixture(db: Knex, name: string) {
  const tenant = await createTenant(db, name);
  const client = randomUUID();
  await db('clients').insert({ tenant, client_id: client, client_name: name, billing_cycle: 'monthly' });

  const [profileRow] = await db('client_billing_profiles').insert({
    tenant, client_id: client, name: 'Refund billing profile', is_default: true,
  }).returning('billing_profile_id');
  const profile: string = profileRow.billing_profile_id;
  const actor = randomUUID();
  await db('users').insert({
    tenant, user_id: actor, email: `${actor}@example.test`, username: actor,
    hashed_password: 'synthetic-disabled-account', user_type: 'internal',
  });

  const billing = billingTables(db, tenant, client, profile);
  const invoice = await billing.invoice(50000);
  const payment = await billing.payment(invoice, 50000);
  const item = randomUUID();
  await db('invoice_charges').insert({
    tenant, invoice_id: invoice, item_id: item, description: 'Settled service', quantity: 5,
    unit_price: 10000, total_price: 50000,
  });

  const connection = randomUUID();
  const command = randomUUID();
  await db('algapay_connections').insert({
    tenant, connection_id: connection, installation_ref: name, tenant_ref: name,
  });
  await db('algapay_command_outbox').insert({
    tenant, connection_id: connection, command_id: command, operation: 'refund_payment',
    idempotency_key: 'existing-refund', payload: { refund_amount_minor: 900 },
    status: 'succeeded', attempt_count: 2, completed_at: date,
  });
  await db('algapay_transaction_identities').insert({
    tenant, connection_id: connection, transaction_id: 'settled-transaction',
    transaction_kind: 'settlement', amount_minor: 50000, currency_code: currency,
  });
  await db('algapay_allocation_identities').insert({
    tenant, connection_id: connection, allocation_id: 'settled-allocation',
    transaction_id: 'settled-transaction', invoice_id: invoice, alga_payment_id: payment,
    amount_minor: 50000, currency_code: currency,
  });

  const note = await billing.invoice(-1200);
  const issuance = await billing.transaction(note, 'credit_issuance_from_negative_invoice', 1200);
  const credit = await billing.track(issuance, 1200);
  const application = await billing.transaction(invoice, 'credit_application', -200);
  const allocation = await billing.allocate(invoice, application, 200);
  await db('credit_tracking').where({ tenant, credit_id: credit }).update({ remaining_amount: 1000 });

  return { tenant, client, profile, actor, connection, command, invoice, payment, item, note, issuance, credit, allocation, billing };
}

type Fixture = Awaited<ReturnType<typeof legacyFixture>>;

function readLegacy(db: Knex, f: Fixture) {
  return Promise.all([
    db('algapay_command_outbox').where({ tenant: f.tenant, command_id: f.command }).first(),
    db('invoices').where({ tenant: f.tenant, invoice_id: f.note }).first(),
    db('transactions').where({ tenant: f.tenant, transaction_id: f.issuance }).first(),
    db('credit_tracking').where({ tenant: f.tenant, credit_id: f.credit }).first(),
    db('credit_allocations').where({ tenant: f.tenant, allocation_id: f.allocation }).first(),
    db('invoices').where({ tenant: f.tenant, invoice_id: f.invoice }).first(),
    db('invoice_payments').where({ tenant: f.tenant, payment_id: f.payment }).first(),
  ]);
}

function adjustment(f: Fixture) {
  return {
    tenant: f.tenant,
    adjustment_id: randomUUID(),
    connection_id: f.connection,
    source_invoice_id: f.invoice,
    source_payment_id: f.payment,
    source_allocation_id: 'settled-allocation',
    source_transaction_id: 'settled-transaction',
    client_id: f.client,
    billing_profile_id: f.profile,
    currency_code: currency,
    mode: 'split' as const,
    reason: 'Service correction',
    actor_user_id: f.actor,
    gross_minor: 15000,
    cash_minor: 10000,
    credit_minor: 5000,
    discounted_base_minor: 13500,
    discount_minor: 1200,
    tax_minor: 1500,
    quote_version: 'v1',
    submission_key: 'split-submission',
    payload_fingerprint: 'canonical-fixture-fingerprint',
  };
}

async function split(
  db: Knex,
  f: Fixture,
  { cashLeg = randomUUID(), creditLeg = randomUUID() } = {},
) {
  const intent = adjustment(f);
  const adjustment_id = intent.adjustment_id;
  const firstAttempt = randomUUID();
  const cashAttempt = randomUUID();
  const creditAttempt = randomUUID();
  const component_id = randomUUID();
  const dimensions = { account: 'service-revenue', department: 'managed-services' };
  const taxes = (amount_minor: number) => [{ code: 'sales-tax', amount_minor }];

  await db.transaction(async (trx) => {
    const t = algapayAdjustmentTables(trx, f.tenant);
    await t.adjustments().insert(intent);
    const leg = { tenant: t.tenant, adjustment_id, connection_id: f.connection, billing_profile_id: f.profile };
    await t.legs().insert([
      { ...leg, leg_id: cashLeg, kind: 'cash', reserved_minor: 10000, state: 'succeeded' },
      { ...leg, leg_id: creditLeg, kind: 'credit', reserved_minor: 5000, state: 'succeeded' },
    ]);
    await t.creditOrigins().insert({ credit_origin_id: creditLeg, billing_profile_id: f.profile });

    const component = { tenant: t.tenant, adjustment_id, component_id, accounting_dimensions: dimensions };
    await t.components().insert({
      ...component, source_item_id: f.item, source_invoice_id: f.invoice, quantity: '1.50',
      gross_minor: 15000, discounted_base_minor: 13500, discount_minor: 1200, tax_minor: 1500,
      tax_components: taxes(1500),
    });
    await t.componentAllocations().insert([
      { ...component, leg_id: cashLeg, gross_minor: 10000, discounted_base_minor: 9000,
        discount_minor: 800, tax_minor: 1000, tax_components: taxes(1000) },
      { ...component, leg_id: creditLeg, gross_minor: 5000, discounted_base_minor: 4500,
        discount_minor: 400, tax_minor: 500, tax_components: taxes(500) },
    ]);

    const attempt = { tenant: t.tenant, adjustment_id, connection_id: f.connection };
    const command_id = randomUUID();
    await trx('algapay_command_outbox').insert({
      tenant: f.tenant, connection_id: f.connection, command_id,
      idempotency_key: 'new-split-command', operation: 'refund_payment', status: 'succeeded',
    });
    await t.attempts().insert({
      ...attempt, leg_id: cashLeg, attempt_id: firstAttempt, attempt_number: 1, state: 'failed',
      failure_code: 'declined', outcome_evidence: { source: 'processor-snapshot' }, resolved_at: new Date(date),
    });
    await t.attempts().insert([
      { ...attempt, leg_id: cashLeg, attempt_id: cashAttempt, attempt_number: 2, supersedes_attempt_number: 1,
        state: 'succeeded', command_id, remote_ref: 'remote-reversal', outcome_evidence: { source: 'settlement-event' },
        resolved_at: new Date(date) },
      { ...attempt, leg_id: creditLeg, attempt_id: creditAttempt, attempt_number: 1, state: 'succeeded',
        resolved_at: new Date(date) },
    ]);
  });

  const reversalPayment = await f.billing.payment(f.invoice, -10000);
  const reversal = await f.billing.transaction(f.invoice, 'payment_reversal', -10000);
  const offset = await f.billing.transaction(f.invoice, 'invoice_adjustment', -10000);
  const consumed = await f.billing.allocate(f.invoice, offset, 10000);
  const creditNote = await f.billing.invoice(-5000, creditLeg);
  const issuance = await f.billing.transaction(creditNote, 'credit_issuance_from_negative_invoice', 5000, creditLeg);
  const tracking = await f.billing.track(issuance, 5000, creditLeg);
  const laterInvoice = await f.billing.invoice(50000);
  const application = await f.billing.transaction(laterInvoice, 'credit_application', -3000, creditLeg);
  const allocation = await f.billing.allocate(laterInvoice, application, 3000);
  const finalInvoice = await f.billing.invoice(50000);
  const finalApplication = await f.billing.transaction(finalInvoice, 'credit_application', -2000, creditLeg);
  const finalAllocation = await f.billing.allocate(finalInvoice, finalApplication, 2000);
  await db('credit_tracking').where({ tenant: f.tenant, credit_id: tracking }).update({ remaining_amount: 0 });
  const reversalEffect = {
    tenant: f.tenant, adjustment_id, leg_id: cashLeg, attempt_id: cashAttempt, effect_kind: 'cash_reversal' as const,
    source_effect_key: 'remote-reversal', transaction_id: reversal, reversal_payment_id: reversalPayment,
    amount_minor: 10000,
  };
  const effects = [
    reversalEffect,
    { tenant: f.tenant, adjustment_id, leg_id: cashLeg, attempt_id: cashAttempt, effect_kind: 'consumed_adjustment' as const,
      source_effect_key: 'remote-reversal', transaction_id: offset, credit_allocation_id: consumed,
      amount_minor: 10000 },
    { tenant: f.tenant, adjustment_id, leg_id: creditLeg, attempt_id: creditAttempt, effect_kind: 'credit_issuance' as const,
      source_effect_key: 'future-credit', transaction_id: issuance, credit_note_invoice_id: creditNote,
      credit_tracking_id: tracking, amount_minor: 5000 },
    { tenant: f.tenant, adjustment_id, leg_id: creditLeg, attempt_id: creditAttempt, effect_kind: 'credit_application' as const,
      source_effect_key: 'future-application', transaction_id: application, credit_allocation_id: allocation,
      amount_minor: 3000 },
    { tenant: f.tenant, adjustment_id, leg_id: creditLeg, attempt_id: creditAttempt, effect_kind: 'credit_application' as const,
      source_effect_key: 'final-application', transaction_id: finalApplication, credit_allocation_id: finalAllocation,
      amount_minor: 2000 },
  ];

  await algapayAdjustmentTables(db, f.tenant).effects().insert(effects);
  return { intent, effects, reversalEffect, cashLeg, creditLeg, firstAttempt, cashAttempt, creditAttempt };
}

async function verifyTaxComponentArrays(db: Knex, f: Fixture, adjustment_id: string, leg_id: string) {
  const tables = algapayAdjustmentTables(db, f.tenant);
  const components = tables.components();
  const allocations = tables.componentAllocations();
  const populated = [
    { code: 'state', amount_minor: 13, inclusive: true, jurisdiction: { state: 'NY' } },
    { code: 'local', amount_minor: 7, inclusive: false, jurisdiction: { city: 'New York' } },
  ];
  const empty: typeof populated = [];
  const inputs = [empty, populated, empty, populated].map((tax_components) => ({
    adjustment_id,
    component_id: randomUUID(),
    accounting_dimensions: { account: 'service-revenue' },
    gross_minor: 100,
    discounted_base_minor: tax_components.length ? 80 : 100,
    discount_minor: 0,
    tax_minor: tax_components.length ? 20 : 0,
    tax_components,
  }));

  const snapshots = inputs.map((input) => ({
    ...input, source_item_id: f.item, source_invoice_id: f.invoice, quantity: 1,
  }));
  await components.insert(snapshots[0]);
  await components.insert(snapshots[1]);
  await components.insert(snapshots.slice(2));

  const legs = inputs.map((input) => ({ ...input, leg_id }));
  await allocations.insert(legs[0]);
  await allocations.insert(legs[1]);
  await allocations.insert(legs.slice(2));

  for (const { component_id, tax_components } of inputs) {
    expect((await components.findOne({ adjustment_id, component_id }))?.tax_components).toEqual(tax_components);
    expect((await allocations.findOne({ adjustment_id, component_id, leg_id }))?.tax_components)
      .toEqual(tax_components);
  }
}

async function verifyEffectAllocations(db: Knex, a: Fixture, b: Fixture, adjustment_id: string) {
  const tables = algapayAdjustmentTables(db, a.tenant);
  const unrelatedTransaction = await a.billing.transaction(a.invoice, 'credit_application', -100);
  const unrelatedAllocation = await a.billing.allocate(a.invoice, unrelatedTransaction, 100);
  const missingAllocation = randomUUID();

  for (const effect_kind of ['consumed_adjustment', 'credit_application'] as const) {
    const kind = effect_kind === 'consumed_adjustment' ? 'cash' : 'credit';
    const type = effect_kind === 'consumed_adjustment' ? 'invoice_adjustment' : 'credit_application';
    const [first, second] = await tables.legs().insert([1, 2].map(() => ({
      adjustment_id, kind, connection_id: a.connection, billing_profile_id: a.profile,
      reserved_minor: 100, state: 'succeeded',
    })));
    const [firstAttempt, secondAttempt] = await tables.attempts().insert([first, second].map(({ leg_id }) => ({
      adjustment_id, leg_id, connection_id: a.connection, attempt_number: 1, state: 'succeeded',
    })));

    async function effect({ leg_id, attempt_id }: typeof firstAttempt) {
      const transaction_id = await a.billing.transaction(a.invoice, type, -100);
      return {
        adjustment_id, leg_id, attempt_id, transaction_id, effect_kind,
        effect_id: randomUUID(), source_effect_key: randomUUID(), amount_minor: 100,
        credit_allocation_id: await a.billing.allocate(a.invoice, transaction_id, 100),
      };
    }

    const valid = await effect(firstAttempt);
    const candidate = await effect(secondAttempt);
    let foreignAllocation = b.allocation;
    if (useCitus) {
      // Citus permits the same transaction UUID across tenants. Only tenant binding rejects this link.
      await b.billing.transaction(b.invoice, type, -100, null, candidate.transaction_id);
      foreignAllocation = await b.billing.allocate(b.invoice, candidate.transaction_id, 100);
    }
    const effects = tables.effects();
    // Valid transactions, fresh posting identities and existing attempts isolate allocation validation.
    const invalidLink = 'AlgaPay ledger effect allocation must belong to the bound tenant and transaction';
    for (const credit_allocation_id of [foreignAllocation, missingAllocation, unrelatedAllocation]) {
      await expect(effects.insert({ ...candidate, credit_allocation_id })).rejects.toThrow(invalidLink);
    }
    const invalid = { ...candidate, credit_allocation_id: missingAllocation };
    await expect(effects.insert([valid, invalid])).rejects.toThrow(invalidLink);

    // A caller-owned transaction can catch validation errors and still commit safely.
    await db.transaction(async (trx) => {
      const transactionEffects = algapayAdjustmentTables(trx, a.tenant).effects();
      await expect(transactionEffects.insert([valid, invalid])).rejects.toThrow(invalidLink);
    });
    for (const { effect_id } of [valid, candidate]) {
      expect(await effects.findOne({ effect_id })).toBeUndefined();
    }

    for (const input of [valid, candidate]) {
      await effects.insert(input);
      expect(await effects.findOne({ effect_id: input.effect_id })).toMatchObject({
        tenant: a.tenant, transaction_id: input.transaction_id, credit_allocation_id: input.credit_allocation_id,
      });
    }
    if (effect_kind === 'credit_application') {
      const credit_allocation_id = await a.billing.allocate(a.invoice, candidate.transaction_id, 100);
      await effects.insert({
        ...candidate, effect_id: randomUUID(), source_effect_key: randomUUID(), credit_allocation_id,
      });
      expect(await effects.findMany({ leg_id: candidate.leg_id, transaction_id: candidate.transaction_id }))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ credit_allocation_id: candidate.credit_allocation_id }),
          expect.objectContaining({ credit_allocation_id }),
        ]));
    }
  }
}

const constraint = (code: string, name: string) => ({
  code,
  constraint: expect.stringMatching(new RegExp(`^${name}(?:_\\d+)?$`)),
});

describe.skipIf(!reachable)('T001 AlgaPay adjustment ledger migration', () => {
  it('upgrades populated billing data and enforces split, lineage and posting identities', async () => {
    const database = `algapay_t001_${randomUUID().replaceAll('-', '')}`;
    const admin = dbConnection('postgres');
    let db: Knex | undefined;
    let created = false;
    try {
      await ensureTestAppRole(admin);
      await admin.raw('CREATE DATABASE ??', [database]);
      created = true;
      db = dbConnection(database);
      if (useCitus) {
        await db.raw('CREATE EXTENSION IF NOT EXISTS citus');
        await db.raw('ALTER DATABASE ?? SET citus.shard_count = 4', [database]);
        await db.raw('SET citus.shard_count = 4');
      } else {
        await db.raw('CREATE TABLE pg_dist_partition (logicalrelid regclass)');
      }

      const baselineDir = process.env.TEST_MIGRATIONS_DIR || migrations;
      await db.migrate.latest({ migrationSource: {
        getMigrations: async () => (await readdir(baselineDir))
          .filter((file) => file.endsWith('.cjs') && file < sourceIndexMigration).sort(),
        getMigrationName: (file: string) => file,
        getMigration: (file: string) => requireMigration(path.resolve(baselineDir, file)),
      } });

      const a = await legacyFixture(db, 'Ledger A');
      const b = await legacyFixture(db, 'Ledger B');
      const legacy = await readLegacy(db, a);
      const migration = requireMigration(path.join(migrations, ledgerMigration));
      const sourceIndexes = requireMigration(path.join(migrations, sourceIndexMigration));
      const validateOrigins = requireMigration(path.join(migrations, validateOriginMigration));
      await sourceIndexes.up(db);
      await db.transaction(migration.up);
      await validateOrigins.up(db);
      const allocationFk = await db('pg_constraint').where({
        conname: 'algapay_adj_effect_allocation_fk',
        conrelid: db.raw("'algapay_adjustment_effects'::regclass"),
      }).first();
      const migrated = await readLegacy(db, a);
      expect(migrated).toEqual(legacy.map((row, index) =>
        [1, 2, 3, 5].includes(index) ? { ...row, refund_origin_leg_id: null } : row));

      if (useCitus) {
        expect(allocationFk).toBeUndefined();
        expect(await db('pg_dist_partition').where({
          logicalrelid: db.raw("'credit_allocations'::regclass"),
        }).first()).toBeUndefined();
        const { rows } = await db.raw(`
          SELECT p.logicalrelid::text AS name
          FROM pg_dist_partition p
          WHERE p.logicalrelid::text = ANY(?::text[]) AND p.partmethod = 'h'
            AND p.colocationid = (SELECT colocationid FROM pg_dist_partition WHERE logicalrelid = 'invoices'::regclass)
        `, [Object.values(ALGAPAY_ADJUSTMENT_TABLES)]);
        expect(rows.map((row: { name: string }) => row.name).sort()).toEqual(Object.values(ALGAPAY_ADJUSTMENT_TABLES).sort());
      } else {
        expect(allocationFk).toMatchObject({ contype: 'f', convalidated: true });
      }

      const splitA = await split(db, a);
      const splitB = await split(db, b, { cashLeg: splitA.cashLeg, creditLeg: splitA.creditLeg });
      const tables = algapayAdjustmentTables(db, a.tenant);
      const adjustment_id = splitA.intent.adjustment_id;
      expect(await tables.adjustments().findOne({ adjustment_id })).toMatchObject({
        tenant: a.tenant, client_id: a.client, billing_profile_id: a.profile, currency_code: currency,
        source_invoice_id: a.invoice, source_payment_id: a.payment,
        source_allocation_id: 'settled-allocation', source_transaction_id: 'settled-transaction',
        gross_minor: '15000', cash_minor: '10000', credit_minor: '5000',
      });
      expect(await tables.adjustments().findOne({ adjustment_id: splitB.intent.adjustment_id })).toBeUndefined();
      expect(await tables.components().findMany({ adjustment_id })).toMatchObject([
        { source_item_id: a.item, quantity: '1.50', gross_minor: '15000', discounted_base_minor: '13500',
          discount_minor: '1200', tax_minor: '1500', tax_components: [{ amount_minor: 1500, code: 'sales-tax' }] },
      ]);
      expect(await tables.componentAllocations().findMany({ adjustment_id }, { column: 'gross_minor', order: 'desc' })).toMatchObject([
        { leg_id: splitA.cashLeg, gross_minor: '10000', discount_minor: '800', tax_minor: '1000' },
        { leg_id: splitA.creditLeg, gross_minor: '5000', discount_minor: '400', tax_minor: '500' },
      ]);
      expect(await tables.legs().findMany({ adjustment_id }, { column: 'kind' })).toMatchObject([
        { leg_id: splitA.cashLeg, kind: 'cash', reserved_minor: '10000', state: 'succeeded' },
        { leg_id: splitA.creditLeg, kind: 'credit', reserved_minor: '5000', state: 'succeeded' },
      ]);
      expect(await tables.attempts().findMany({ adjustment_id, leg_id: splitA.cashLeg }, { column: 'attempt_number' })).toMatchObject([
        { attempt_id: splitA.firstAttempt, state: 'failed', failure_code: 'declined', outcome_evidence: { source: 'processor-snapshot' } },
        { attempt_id: splitA.cashAttempt, state: 'succeeded', supersedes_attempt_number: 1, remote_ref: 'remote-reversal',
          command_id: expect.any(String), outcome_evidence: { source: 'settlement-event' } },
      ]);
      expect(await tables.effects().findMany({ adjustment_id })).toEqual(expect.arrayContaining(
        splitA.effects.map((effect) => expect.objectContaining({ ...effect, amount_minor: String(effect.amount_minor) })),
      ));
      expect(await tables.effects().findMany({ adjustment_id })).toHaveLength(5);
      const issuance = splitA.effects.find((effect) => effect.effect_kind === 'credit_issuance')!;
      expect(await db('credit_tracking').where({ tenant: a.tenant, credit_id: issuance.credit_tracking_id }).first())
        .toMatchObject({ refund_origin_leg_id: splitA.creditLeg, billing_profile_id: a.profile });
      expect(await db('transactions').where({ tenant: a.tenant, transaction_id: issuance.transaction_id }).first())
        .toMatchObject({ refund_origin_leg_id: splitA.creditLeg, billing_profile_id: a.profile });
      expect(await db('invoices').where({ tenant: a.tenant, invoice_id: issuance.credit_note_invoice_id }).first())
        .toMatchObject({ refund_origin_leg_id: splitA.creditLeg, billing_profile_id: a.profile });

      const failedIntent = { ...adjustment(a), submission_key: 'failed-cash' };
      await tables.adjustments().insert(failedIntent);
      const leg = { tenant: tables.tenant, adjustment_id: failedIntent.adjustment_id, connection_id: a.connection,
        billing_profile_id: a.profile, reserved_minor: 10000 };
      const originalLeg = randomUUID();
      await tables.legs().insert({ ...leg, leg_id: originalLeg, kind: 'cash', state: 'replaced' });
      await expect(tables.legs().insert({ ...leg, kind: 'credit', replaces_leg_id: splitA.cashLeg }))
        .rejects.toMatchObject(constraint('23503', 'algapay_adj_leg_replaces_fk'));
      const replacementLeg = randomUUID();
      const [replacement] = await tables.legs().insert({
        ...leg, leg_id: replacementLeg, kind: 'credit', replaces_leg_id: originalLeg, state: 'reserved',
      });
      expect(replacement).toMatchObject({ replaces_leg_id: originalLeg, reserved_minor: '10000', state: 'reserved' });

      const missingLeg = randomUUID();
      const [sibling] = await db('client_billing_profiles').insert({
        tenant: a.tenant, client_id: a.client, name: 'Sibling billing profile',
      }).returning('billing_profile_id');
      for (const [credit_origin_id, billing_profile_id] of [
        [missingLeg, a.profile], [splitA.cashLeg, a.profile], [replacementLeg, sibling.billing_profile_id],
      ]) {
        await expect(db('algapay_refund_credit_origins').insert({ tenant: a.tenant, credit_origin_id, billing_profile_id }))
          .rejects.toMatchObject(constraint('23503', 'algapay_credit_origin_leg_fk'));
      }
      await tables.creditOrigins().insert({ credit_origin_id: replacementLeg, billing_profile_id: a.profile });
      await expect(a.billing.invoice(-100, missingLeg))
        .rejects.toMatchObject(constraint('23503', 'invoices_refund_origin_fk'));

      const tenantBTables = algapayAdjustmentTables(db, b.tenant);
      const tenantBCreditLeg = randomUUID();
      await tenantBTables.legs().insert({
        adjustment_id: splitB.intent.adjustment_id, leg_id: tenantBCreditLeg,
        connection_id: b.connection, billing_profile_id: b.profile, kind: 'credit', reserved_minor: 500,
      });
      const rowFromTenantB = { tenant: b.tenant, credit_origin_id: tenantBCreditLeg, billing_profile_id: b.profile };
      await expect(tables.creditOrigins().insert(rowFromTenantB)).rejects.toThrow('does not match the bound tenant');
      await expect(tables.creditOrigins().insert([rowFromTenantB])).rejects.toThrow('does not match the bound tenant');
      expect(await tenantBTables.creditOrigins().findOne({ credit_origin_id: tenantBCreditLeg })).toBeUndefined();
      await tenantBTables.creditOrigins().insert(rowFromTenantB);

      const immutable = constraint('23514', 'algapay_adjustment_snapshot_immutable');
      const tenant = a.tenant;
      await expect(db('algapay_adjustments').where({ tenant, adjustment_id }).update({ reason: 'Changed after acceptance' }))
        .rejects.toMatchObject(immutable);
      await expect(db('algapay_adjustment_components').where({ tenant, adjustment_id }).update({ quantity: '2.00' }))
        .rejects.toMatchObject(immutable);
      await expect(db('algapay_adjustment_component_allocations').where({ tenant, adjustment_id, leg_id: splitA.cashLeg })
        .update({ accounting_dimensions: { account: 'changed' } })).rejects.toMatchObject(immutable);
      await tables.legs().update({ leg_id: replacementLeg }, { state: 'processing' });
      expect(await tables.legs().findOne({ leg_id: replacementLeg })).toMatchObject({ state: 'processing' });

      await expect(tables.adjustments().insert({ ...adjustment(a), source_transaction_id: 'another-settlement',
        submission_key: 'mismatched-source' }))
        .rejects.toMatchObject(constraint('23503', 'algapay_adj_allocation_fk'));
      await expect(tables.adjustments().insert(adjustment(a)))
        .rejects.toMatchObject(constraint('23505', 'algapay_adjustment_submission_ux'));
      await expect(tables.attempts().insert({
        tenant: tables.tenant, adjustment_id: splitB.intent.adjustment_id, leg_id: splitB.cashLeg,
        connection_id: b.connection, attempt_number: 3,
      })).rejects.toMatchObject(constraint('23503', 'algapay_adj_attempt_leg_fk'));
      const application = splitA.effects.find((effect) => effect.effect_kind === 'credit_application')!;
      const unrelatedAttemptTxn = await a.billing.transaction(a.invoice, 'credit_application', -3000);
      await expect(tables.effects().insert({
        ...application, attempt_id: splitA.cashAttempt, source_effect_key: 'unrelated-attempt',
        transaction_id: unrelatedAttemptTxn,
        credit_allocation_id: await a.billing.allocate(a.invoice, unrelatedAttemptTxn, 3000),
      })).rejects.toMatchObject(constraint('23503', 'algapay_adj_effect_attempt_fk'));
      await expect(db('invoices').where({ tenant: b.tenant, invoice_id: b.note })
        .update({ refund_origin_leg_id: replacementLeg }))
        .rejects.toMatchObject(constraint('23503', 'invoices_refund_origin_fk'));
      for (const attempt_id of [splitA.cashAttempt, splitA.firstAttempt]) {
        await expect(tables.effects().insert({
          ...splitA.reversalEffect, attempt_id, source_effect_key: 'different-reversal-key',
          transaction_id: await a.billing.transaction(a.invoice, 'payment_reversal', -10000),
        })).rejects.toMatchObject(constraint('23505', 'algapay_adj_(?:single_posting|reversal_payment)_ux'));
      }
      await expect(tables.effects().insert({
        ...splitA.reversalEffect, source_effect_key: 'new-payment-reversal-key',
        transaction_id: await a.billing.transaction(a.invoice, 'payment_reversal', -10000),
        reversal_payment_id: await a.billing.payment(a.invoice, -10000),
      })).rejects.toMatchObject(constraint('23505', 'algapay_adj_single_posting_ux'));

      const consumedTxn = await a.billing.transaction(a.invoice, 'invoice_adjustment', -10000);
      await expect(tables.effects().insert({
        ...splitA.effects.find((effect) => effect.effect_kind === 'consumed_adjustment')!,
        source_effect_key: 'different-offset-key', transaction_id: consumedTxn,
        credit_allocation_id: await a.billing.allocate(a.invoice, consumedTxn, 10000),
      })).rejects.toMatchObject(constraint('23505', 'algapay_adj_single_posting_ux'));

      const newNote = await a.billing.invoice(-5000, splitA.creditLeg);
      const newIssuance = await a.billing.transaction(newNote, 'credit_issuance_from_negative_invoice', 5000, splitA.creditLeg);
      await expect(tables.effects().insert({
        ...issuance, source_effect_key: 'different-issuance-key', transaction_id: newIssuance,
        credit_note_invoice_id: newNote, credit_tracking_id: await a.billing.track(newIssuance, 5000, splitA.creditLeg),
      })).rejects.toMatchObject(constraint('23505', 'algapay_adj_single_posting_ux'));

      const appTransaction = await a.billing.transaction(a.invoice, 'credit_application', -3000);
      await expect(tables.effects().insert({
        ...application, transaction_id: appTransaction,
        credit_allocation_id: await a.billing.allocate(a.invoice, appTransaction, 3000),
      })).rejects.toMatchObject(constraint('23505', 'algapay_adjustment_posting_ux'));
      expect(await algapayAdjustmentTables(db, b.tenant).effects()
        .findMany({ leg_id: splitA.cashLeg, source_effect_key: 'remote-reversal' })).toHaveLength(2);
      await verifyEffectAllocations(db, a, b, adjustment_id);
      await verifyTaxComponentArrays(db, a, adjustment_id, splitA.cashLeg);
      expect(await readLegacy(db, a)).toEqual(migrated);

      // Roll back the dark migration while retaining the old billing records.
      await validateOrigins.down(db);
      await db.transaction(migration.down);
      await sourceIndexes.down(db);
      expect(await db.schema.hasTable(ALGAPAY_ADJUSTMENT_TABLES.adjustments)).toBe(false);
      expect(await readLegacy(db, a)).toEqual(legacy);
    } finally {
      try {
        await db?.destroy();
        if (created) await admin.raw('DROP DATABASE ??', [database]);
      } finally {
        await admin.destroy();
      }
    }
  }, 600_000);
});
