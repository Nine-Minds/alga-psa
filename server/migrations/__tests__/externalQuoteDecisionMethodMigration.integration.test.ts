import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// Widening quote_decisions.method to admit 'external' (20261217130000 step 1, 20261217130100
// steps 2 and 3): ends with one validated constraint under the original name, re-runs after an
// interrupted run, and the down migration refuses while external decisions exist.

const require = createRequire(import.meta.url);
type Migration = { up: (knex: Knex) => Promise<void>; down: (knex: Knex) => Promise<void> };
const step1: Migration = require(path.resolve(__dirname, '../20261217130000_add_external_quote_decision_method.cjs'));
const step23: Migration = require(path.resolve(__dirname, '../20261217130100_validate_external_quote_decision_method.cjs'));

const TABLE = 'quote_decisions';
const NAME = 'quote_decisions_method_check';
const REPLACEMENT = `${NAME}_v2`;
const THREE = "CHECK (method IN ('portal', 'email_link', 'msp_marked'))";
const FOUR = "CHECK (method IN ('portal', 'email_link', 'msp_marked', 'external'))";

let db: Knex;
let tenant: string;
let quoteId: string;

async function methodChecks(): Promise<Array<{ name: string; validated: boolean; def: string }>> {
  const { rows } = await db.raw(
    `SELECT conname AS name, convalidated AS validated, pg_get_constraintdef(oid) AS def
       FROM pg_constraint WHERE conrelid = '${TABLE}'::regclass AND conname LIKE '${NAME}%' ORDER BY conname`,
  );
  return rows;
}

async function resetConstraints(...statements: string[]): Promise<void> {
  await db.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${REPLACEMENT}`);
  await db.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${NAME}`);
  for (const sql of statements) await db.raw(sql);
}

function insertDecision(method: string) {
  return db(TABLE).insert({ tenant, quote_id: quoteId, decision: 'accepted', method });
}

async function expectWidened(): Promise<void> {
  const checks = await methodChecks();
  expect(checks).toHaveLength(1);
  expect(checks[0]).toMatchObject({ name: NAME, validated: true });
  expect(checks[0].def).toContain("'external'");
  await insertDecision('external');
  await expect(insertDecision('fax')).rejects.toThrow(/method_check/);
  await db(TABLE).where({ tenant }).del();
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  tenant = randomUUID();
  quoteId = randomUUID();
  await db('tenants').insert({ tenant, client_name: 'External Method Check', email: `ext-${tenant.slice(0, 8)}@example.com` });
  await db('quotes').insert({ tenant, quote_id: quoteId, title: 'External method', status: 'accepted', currency_code: 'USD' });
}, 300_000);

afterAll(async () => {
  if (!db) return;
  await db(TABLE).where({ tenant }).del().catch(() => undefined);
  await db('quote_activities').where({ tenant }).del().catch(() => undefined);
  await db('quotes').where({ tenant }).del().catch(() => undefined);
  await db('tenants').where({ tenant }).del().catch(() => undefined);
  await resetConstraints(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${NAME} ${FOUR}`).catch(() => undefined);
  await db.destroy().catch(() => undefined);
});

describe('quote_decisions.method external widening (DB-backed)', () => {
  it('widens the three-value check under its original name', async () => {
    await resetConstraints(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${NAME} ${THREE}`);

    await step1.up(db);
    expect((await methodChecks()).map((check) => check.name)).toEqual([NAME, REPLACEMENT]);
    // The old check still guards writes until step 2 promotes the wider one.
    await expect(insertDecision('external')).rejects.toThrow(/method_check/);

    await step23.up(db);
    await expectWidened();
  });

  it('re-runs cleanly after a run interrupted between the steps, and twice', async () => {
    await resetConstraints(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${NAME} ${THREE}`);
    await step1.up(db);
    // Interrupted: the replacement exists, validated, but the original was never promoted.
    await db.raw(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${REPLACEMENT}`);
    await step1.up(db);
    await step23.up(db);
    await step1.up(db);
    await step23.up(db);
    await expectWidened();
  });

  it('down narrows back to three values and refuses while external rows exist', async () => {
    await resetConstraints(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${NAME} ${FOUR}`);
    await insertDecision('external');
    await expect(step23.down(db)).rejects.toThrow(/method 'external'/);
    expect((await methodChecks())[0].def).toContain("'external'");

    await db(TABLE).where({ tenant }).del();
    await step23.down(db);
    await step1.down(db);
    const checks = await methodChecks();
    expect(checks).toHaveLength(1);
    expect(checks[0].validated).toBe(true);
    expect(checks[0].def).not.toContain("'external'");
    await expect(insertDecision('external')).rejects.toThrow(/method_check/);
    await insertDecision('portal');
    await db(TABLE).where({ tenant }).del();

    await step1.up(db);
    await step23.up(db);
    await expectWidened();
  });
});
