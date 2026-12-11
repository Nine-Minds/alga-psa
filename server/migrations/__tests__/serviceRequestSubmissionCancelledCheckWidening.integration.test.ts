import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// Behavioral DB test for widening service_request_submissions.execution_status to admit
// 'cancelled' (20261209120000 step 1, 20261209120100 steps 2 and 3). The sequence must end
// with one validated four-value constraint under the original name, without RENAME CONSTRAINT
// (Citus refuses it on a distributed table), and must be a no-op once already widened.
// Mirrors productCodeCheckWidening.integration.test.ts.

const require = createRequire(import.meta.url);
type Migration = { up: (knex: Knex) => Promise<void> };
const step1: Migration = require(
  path.resolve(__dirname, '../20261209120000_add_service_request_submission_cancelled_status.cjs')
);
const step23: Migration = require(
  path.resolve(__dirname, '../20261209120100_validate_service_request_submission_cancelled_status.cjs')
);

const TABLE = 'service_request_submissions';
const NAME = 'service_request_submissions_execution_status_check';
const REPLACEMENT = `${NAME}_v2`;
const THREE_VALUES = "CHECK (execution_status IN ('pending', 'succeeded', 'failed'))";
const FOUR_VALUES = "CHECK (execution_status IN ('pending', 'succeeded', 'failed', 'cancelled'))";

let db: Knex;
const tenantIds: string[] = [];

async function statusChecks(): Promise<Array<{ name: string; validated: boolean; def: string }>> {
  const { rows } = await db.raw(
    `SELECT conname AS name, convalidated AS validated, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid = '${TABLE}'::regclass AND conname LIKE '${NAME}%'
      ORDER BY conname`
  );
  return rows;
}

async function resetConstraints(...statements: string[]): Promise<void> {
  await db.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${REPLACEMENT}`);
  await db.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${NAME}`);
  for (const sql of statements) await db.raw(sql);
}

/** A submission needs a tenant, a definition and a published version before it can exist. */
async function insertSubmission(executionStatus: string): Promise<void> {
  const tenant = randomUUID();
  const definitionId = randomUUID();
  const versionId = randomUUID();
  await db('tenants').insert({
    tenant,
    client_name: `Cancel Check ${executionStatus}`,
    email: `cancel-check-${tenant.slice(0, 8)}@example.com`,
  });
  tenantIds.push(tenant);
  await db('service_request_definitions').insert({
    tenant,
    definition_id: definitionId,
    name: 'Cancel Check',
    form_schema: { fields: [] },
    execution_provider: 'store-only',
    execution_config: {},
    form_behavior_provider: 'basic',
    form_behavior_config: {},
    visibility_provider: 'all-authenticated-client-users',
    visibility_config: {},
    lifecycle_state: 'published',
  });
  await db('service_request_definition_versions').insert({
    tenant,
    version_id: versionId,
    definition_id: definitionId,
    version_number: 1,
    name: 'Cancel Check',
    form_schema_snapshot: { fields: [] },
    execution_provider: 'store-only',
    execution_config: {},
    form_behavior_provider: 'basic',
    form_behavior_config: {},
    visibility_provider: 'all-authenticated-client-users',
    visibility_config: {},
  });
  await db('service_request_submissions').insert({
    tenant,
    submission_id: randomUUID(),
    definition_id: definitionId,
    definition_version_id: versionId,
    client_id: randomUUID(),
    request_name: 'Cancel Check',
    submitted_payload: {},
    execution_status: executionStatus,
  });
}

async function expectWidenedOnce(): Promise<void> {
  const checks = await statusChecks();
  expect(checks).toHaveLength(1);
  expect(checks[0].name).toBe(NAME);
  expect(checks[0].validated).toBe(true);
  expect(checks[0].def).toContain("'cancelled'");
  await insertSubmission('cancelled');
  await expect(insertSubmission('not_a_status')).rejects.toThrow(/execution_status_check/);
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
}, 300_000);

afterAll(async () => {
  if (!db) return;
  for (const tenant of tenantIds) {
    await db('service_request_submissions').where({ tenant }).del().catch(() => undefined);
    await db('service_request_definition_versions').where({ tenant }).del().catch(() => undefined);
    await db('service_request_definitions').where({ tenant }).del().catch(() => undefined);
    await db('tenants').where({ tenant }).del().catch(() => undefined);
  }
  // Leave the table in the migrated state even if a test failed mid-way.
  await resetConstraints(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${NAME} ${FOUR_VALUES}`).catch(() => undefined);
  await db.destroy().catch(() => undefined);
});

describe('service_request_submissions.execution_status cancelled widening (DB-backed)', () => {
  it('replaces the three-value check under its original name', async () => {
    // NOT VALID only so any row this suite already cancelled doesn't block the setup; a
    // NOT VALID check still rejects new writes, which is what the assertion below reads.
    await resetConstraints(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${NAME} ${THREE_VALUES} NOT VALID`);

    await step1.up(db);
    // Between the files both checks guard writes and neither has been promoted yet.
    const between = await statusChecks();
    expect(between.map((check) => check.name)).toEqual([NAME, REPLACEMENT]);
    await expect(insertSubmission('not_a_status')).rejects.toThrow(/execution_status_check/);
    // The old three-value check is still the one under the original name.
    await expect(insertSubmission('cancelled')).rejects.toThrow(/execution_status_check/);

    await step23.up(db);
    await expectWidenedOnce();
  });

  it('is a no-op once widened', async () => {
    await resetConstraints(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${NAME} ${FOUR_VALUES}`);

    await step1.up(db);
    await step23.up(db);
    await expectWidenedOnce();
  });

  it('recovers when only the validated replacement is left behind', async () => {
    await resetConstraints(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${REPLACEMENT} ${FOUR_VALUES}`);

    await step1.up(db);
    await step23.up(db);
    await expectWidenedOnce();
  });
});
