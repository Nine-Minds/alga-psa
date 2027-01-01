import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '@main-test-utils/dbConfig';
import { createDateTriggerScanHandler } from '../../../../../packages/jobs/src/lib/handlers/dateTriggerScanHandler';
import { licenseExpirationSource } from '../../../../../packages/jobs/src/lib/dateTriggers/sources/licenseExpiration';
import { launchDateTriggeredWorkflows } from '../../../../packages/workflows/src/lib/dateTriggerLauncher';

const mocks = vi.hoisted(() => ({ publish: vi.fn(), temporalStart: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: mocks.publish, publishEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));
vi.mock('../../../../packages/workflows/src/lib/workflowRuntimeV2Temporal', async (importOriginal) => ({
  ...((await importOriginal()) as typeof import('../../../../packages/workflows/src/lib/workflowRuntimeV2Temporal')),
  startWorkflowRuntimeV2TemporalRun: mocks.temporalStart,
}));

// T024: license.expiration fires at the reminder lead time and at expiration.
describe('license.expiration date trigger integration', () => {
  let db: Knex;
  beforeAll(async () => {
    db = await createTestDbConnection();
    mocks.publish.mockResolvedValue(undefined);
    mocks.temporalStart.mockImplementation(async ({ runId }: { runId: string }) => ({ workflowId: `stub:${runId}`, firstExecutionRunId: null }));
  });
  afterAll(async () => { await db?.destroy(); });

  const EXPIRY = '2026-12-20';

  async function setup(trx: Knex.Transaction) {
    const tenant = String((await trx('tenants').first('tenant')).tenant);
    await trx('tenant_settings').where({ tenant }).update({ settings: trx.raw("COALESCE(settings, '{}'::jsonb) || '{\"timezone\":\"UTC\"}'::jsonb") });
    await trx('asset_checkout_settings').where({ tenant }).del();
    const workflowId = uuidv4();
    const ref = 'payload.LicenseExpiration.v1';
    const definition = { trigger: { type: 'date', source: 'license.expiration', offsetDays: 0, localTime: '08:00', timezone: 'UTC' }, payloadSchemaRef: ref, steps: [] };
    await trx('workflow_definitions').insert({ workflow_id: workflowId, tenant, name: 'License expiration scan', payload_schema_ref: ref, trigger: JSON.stringify(definition.trigger), draft_definition: JSON.stringify(definition), draft_version: 1, status: 'published' });
    await trx('workflow_definition_versions').insert({ workflow_id: workflowId, tenant, version: 1, definition_json: JSON.stringify(definition), published_at: '2026-01-01' });
    return { tenant, workflowId };
  }
  const insertLicense = (trx: Knex.Transaction, tenant: string, over: Record<string, unknown> = {}) => {
    const license_id = uuidv4();
    return trx('software_licenses').insert({ tenant, license_id, name: 'Fixture license', seats: 4, expiration_date: `${EXPIRY}T15:00:00Z`, ...over }).then(() => license_id);
  };
  const scan = async (trx: Knex.Transaction, tenantId: string, day: string) =>
    createDateTriggerScanHandler((p) => launchDateTriggeredWorkflows(p), () => new Date(`${day}T12:00:00.000Z`), async () => 'UTC', async () => ({ knex: trx }))({ tenantId });
  const runs = (trx: Knex.Transaction, workflowId: string) => trx('workflow_runs').where({ workflow_id: workflowId }).select('trigger_fire_key', 'input_json');
  const find = (trx: Knex.Transaction, tenant: string, from: string, to: string) => licenseExpirationSource.findOccurrences(trx, tenant, from, to, { today: to } as any);

  it('emits at the lead time and at expiration, launching one deduped run each', async () => {
    const trx = await db.transaction();
    try {
      const { tenant, workflowId } = await setup(trx);
      await trx('asset_checkout_settings').insert({ tenant, reminder_lead_days: 3 });
      const licenseId = await insertLicense(trx, tenant);

      expect((await find(trx, tenant, '2026-12-17', '2026-12-17')).map((o) => [o.entityId, o.occursOn, o.payload.trigger])).toEqual([[licenseId, '2026-12-17', 'reminder']]);
      await scan(trx, tenant, '2026-12-17');
      let rows = await runs(trx, workflowId);
      expect(rows).toHaveLength(1);
      expect(rows[0].input_json).toMatchObject({ licenseId, trigger: 'reminder', reminderLeadDays: 3, daysUntilExpiration: 3, expirationDate: EXPIRY, occursOn: '2026-12-17' });
      await scan(trx, tenant, '2026-12-17');
      expect(await runs(trx, workflowId)).toHaveLength(1);

      expect((await find(trx, tenant, EXPIRY, EXPIRY)).map((o) => o.payload.trigger)).toEqual(['expiration']);
      await scan(trx, tenant, EXPIRY);
      rows = await runs(trx, workflowId);
      // The launcher looks back a few days, so the expiration scan also holds the reminder: still one run per occurrence.
      expect(rows.filter((r: any) => r.input_json.trigger === 'expiration')).toHaveLength(1);
      expect(rows.filter((r: any) => r.input_json.trigger === 'reminder')).toHaveLength(1);
      await scan(trx, tenant, EXPIRY);
      expect(await runs(trx, workflowId)).toHaveLength(rows.length);
    } finally { await trx.rollback(); }
  });

  it('omits the reminder for a NULL lead time and applies the default of 3 with no settings row', async () => {
    const trx = await db.transaction();
    try {
      const { tenant } = await setup(trx);
      await insertLicense(trx, tenant);
      // No row: default lead 3.
      expect((await find(trx, tenant, '2026-12-17', '2026-12-17')).map((o) => o.payload.trigger)).toEqual(['reminder']);
      await trx('asset_checkout_settings').insert({ tenant, reminder_lead_days: null });
      expect(await find(trx, tenant, '2026-12-17', '2026-12-17')).toEqual([]);
      expect((await find(trx, tenant, '2026-12-01', '2026-12-31')).map((o) => [o.payload.trigger, o.payload.reminderLeadDays])).toEqual([['expiration', null]]);
      // A changed lead time moves the reminder to a new date.
      await trx('asset_checkout_settings').update({ reminder_lead_days: 5 }).where({ tenant });
      expect((await find(trx, tenant, '2026-12-15', '2026-12-15')).map((o) => o.payload.trigger)).toEqual(['reminder']);
    } finally { await trx.rollback(); }
  });

  it('emits nothing for terminated or no-expiration licenses and stays tenant scoped', async () => {
    const trx = await db.transaction();
    try {
      const { tenant } = await setup(trx);
      await trx('asset_checkout_settings').insert({ tenant, reminder_lead_days: 3 });
      await insertLicense(trx, tenant, { termination_date: '2026-12-10T00:00:00Z' });
      await insertLicense(trx, tenant, { expiration_date: null });
      expect(await find(trx, tenant, '2026-12-01', '2026-12-31')).toEqual([]);

      const other = uuidv4();
      await trx('tenants').insert({ tenant: other, client_name: 'Other tenant', email: `other-${other}@example.com` });
      const otherLicense = await insertLicense(trx, other);
      const mine = await insertLicense(trx, tenant);
      expect((await find(trx, tenant, '2026-12-01', '2026-12-31')).map((o) => o.entityId)).toEqual([mine, mine].sort());
      expect((await find(trx, other, '2026-12-01', '2026-12-31')).map((o) => o.entityId)).toEqual([otherLicense, otherLicense]);
    } finally { await trx.rollback(); }
  });
});
