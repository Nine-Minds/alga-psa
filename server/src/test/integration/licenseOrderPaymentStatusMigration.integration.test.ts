/** The payment-status migrations against a table that already holds submissions. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createRequire } from 'node:module';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  cleanupServiceRequestTenants,
  createPublishedDefinition,
  createWorkflowFixture,
  initServiceRequestFixtures,
  tenantTable,
  type WorkflowFixture,
} from '../../../test-utils/serviceRequestWorkflowFixtures';

const require = createRequire(import.meta.url);
const widen = require('../../../migrations/20270101060000_add_service_request_payment_statuses.cjs');
const index = require('../../../migrations/20270101060100_add_service_request_awaiting_payment_index.cjs');

const TABLE = 'service_request_submissions';
const CHECK = 'service_request_submissions_execution_status_check';
const INDEX = 'service_request_submissions_awaiting_payment_idx';

let db: Knex;
let fixture: WorkflowFixture;
const definitionId = uuidv4();
const versionId = uuidv4();

async function insert(status: string) {
  await tenantTable(fixture.tenant, TABLE).insert({
    tenant: fixture.tenant,
    submission_id: uuidv4(),
    definition_id: definitionId,
    definition_version_id: versionId,
    requester_user_id: fixture.requesterUserId,
    client_id: fixture.clientId,
    request_name: 'License',
    submitted_payload: {},
    execution_status: status,
  });
}

const snapshot = () => tenantTable(fixture.tenant, TABLE).orderBy('submission_id').select('*');

beforeAll(async () => {
  db = await createTestDbConnection();
  await initServiceRequestFixtures(db);
  fixture = await createWorkflowFixture();
  await createPublishedDefinition({
    tenant: fixture.tenant,
    definitionId,
    versionId,
    executionProvider: 'license-order-stripe',
    executionConfig: {},
  });
  // Put the table back as it was before these migrations.
  await index.down(db);
  await db.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${CHECK}`);
  await db.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${CHECK}
    CHECK (execution_status IN ('pending', 'succeeded', 'failed', 'cancelled'))`);
}, 300_000);

afterAll(async () => {
  await cleanupServiceRequestTenants();
  await db?.destroy();
});

describe('S18: payment status migrations on a populated table', () => {
  it('accept the new values, leave existing rows alone and are safe to run twice', async () => {
    for (const status of ['pending', 'succeeded', 'failed', 'cancelled']) await insert(status);
    await expect(insert('awaiting_payment')).rejects.toThrow(CHECK);
    const before = await snapshot();

    for (let run = 0; run < 2; run += 1) {
      await widen.up(db);
      await index.up(db);
    }

    expect(await snapshot()).toEqual(before);
    await insert('awaiting_payment');
    await insert('unpaid');
    await expect(insert('something_else')).rejects.toThrow(CHECK);

    const { rows: constraints } = await db.raw(
      `SELECT conname, convalidated FROM pg_constraint WHERE conrelid = ?::regclass AND conname LIKE ?`,
      [TABLE, `${CHECK}%`]
    );
    expect(constraints).toEqual([{ conname: CHECK, convalidated: true }]);
    const { rows: [built] } = await db.raw('SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass(?)', [INDEX]);
    expect(built.indisvalid).toBe(true);
  });
});
