/** The delivery activity is where a license order succeeds. Runs against a migrated database. */
import { afterAll, expect, it, vi } from 'vitest';
import { MockActivityEnvironment } from '@temporalio/testing';
import { randomUUID } from 'node:crypto';
import { destroyAdminConnection, getAdminConnection } from '@alga-psa/db/admin';
import { tenantDb } from '@alga-psa/db';
import { createTestTenant } from '../../db/__tests__/upgrade-test-fixtures';
import { rollbackTenantInDB } from '../../db/tenant-operations';
import { deliverLicenseEmail } from '../appliance-license-activities';

const published = vi.hoisted(() => ({ search: [] as string[], submitted: [] as string[] }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async (event: any) => {
    published.search.push(event.payload.executionStatus);
  }),
  publishWorkflowEvent: vi.fn(async (event: any) => {
    published.submitted.push(event.payload.executionStatus);
  }),
}));
vi.mock('../../services/email-service', () => ({ emailService: {} }));

afterAll(destroyAdminConnection);

it('marks a failed order succeeded once, and repeats harmlessly', async () => {
  const knex = await getAdminConnection();
  const { tenantId, clientId } = await createTestTenant(knex, { name: `License ${randomUUID()}`, productCode: 'psa' });
  const db = tenantDb(knex, tenantId);
  const userId = randomUUID();
  const definitionId = randomUUID();
  const versionId = randomUUID();
  const submissionId = randomUUID();
  const providers = {
    execution_provider: 'license-order-stripe',
    execution_config: {},
    form_behavior_provider: 'basic',
    form_behavior_config: {},
    visibility_provider: 'all-authenticated-client-users',
    visibility_config: {},
  };
  try {
    await db.table('users').insert({
      tenant: tenantId, user_id: userId, username: `license-${userId}`, hashed_password: 'not-used',
      email: `license-${userId}@example.test`, user_type: 'client',
    });
    await db.table('service_request_definitions').insert({
      tenant: tenantId, definition_id: definitionId, name: 'License', form_schema: { fields: [] },
      lifecycle_state: 'published', ...providers,
    });
    await db.table('service_request_definition_versions').insert({
      tenant: tenantId, version_id: versionId, definition_id: definitionId, version_number: 1, name: 'License',
      form_schema_snapshot: { fields: [] }, ...providers,
    });
    await db.table('service_request_submissions').insert({
      tenant: tenantId, submission_id: submissionId, definition_id: definitionId, definition_version_id: versionId,
      requester_user_id: userId, client_id: clientId, request_name: 'License', submitted_payload: {},
      execution_status: 'failed', execution_error_summary: 'Interrupted.',
      workflow_execution_id: 'stripe_session_cs_1',
    });
    const input = {
      tenant: tenantId, submissionId, transport: 'airgap-annual', jwt: 'jwt', tier: 'pro',
      exp: Math.floor(Date.UTC(2028, 0, 1) / 1000),
    };
    const activity = new MockActivityEnvironment();

    await activity.run(deliverLicenseEmail, input);
    await activity.run(deliverLicenseEmail, input);

    expect(await db.table('service_request_submissions').where({ submission_id: submissionId }).first()).toMatchObject({
      execution_status: 'succeeded',
      execution_error_summary: null,
      workflow_execution_id: 'license-issued-airgap:2028-01-01',
    });
    const history = await db.table('audit_logs')
      .where({ record_id: submissionId, operation: 'service_request_submission_execution_succeeded' });
    expect(history).toHaveLength(1);
    expect(published.search).toEqual(['succeeded', 'succeeded']);
    // Published each time under one event id, which the consumer deduplicates.
    expect(published.submitted).toEqual(['succeeded', 'succeeded']);
  } finally {
    await db.table('service_request_submissions').where({ submission_id: submissionId }).delete();
    await db.table('service_request_definition_versions').where({ definition_id: definitionId }).delete();
    await db.table('service_request_definitions').where({ definition_id: definitionId }).delete();
    await db.table('users').where({ user_id: userId }).delete();
    await new MockActivityEnvironment().run(rollbackTenantInDB, tenantId);
  }
});
