import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  getClientServiceRequestSubmissionDetail,
  getClientServiceRequestSubmissionSuccessMessage,
  getServiceRequestSubmissionDetailForDefinition,
  listClientServiceRequestSubmissions,
} from '../../lib/service-requests/submissionHistory';
import { recordServiceRequestSubmissionAudit } from '../../lib/service-requests/submissionAudit';


function clientReadScope(tenant: string, clientId: string): any {
  return {
    tenant,
    subject: null,
    rules: [],
    requestCache: null,
    contactVisibility: {
      ticketScope: 'client',
      effectiveTicketScope: 'client',
      isClientAdmin: false,
      contactId: 'test-contact',
      clientId,
      visibilityGroupId: null,
      visibleBoardIds: null,
      grantedTicketProfileIds: [],
      defaultBillingProfileId: null,
      serviceRequestScope: 'client',
      effectiveServiceRequestScope: 'client',
    },
  };
}

describe('service request portal history', () => {
  let db: Knex;

  function tenantTable(tenant: string, table: string) {
    return tenantDb(db, tenant).table(table);
  }

  function tenantRows() {
    return tenantDb(db, '__test_tenant_fixture__')
      .unscoped('tenants', 'test fixture creates and removes tenant rows');
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
  });

  afterAll(async () => {
    if (db) {
      await db.destroy();
    }
  });

  it('T024: My Requests list/detail are client-scoped and include submitted answers via version snapshot fields', async () => {
    const tenant = uuidv4();
    const definitionId = uuidv4();
    const versionId = uuidv4();
    const clientA = uuidv4();
    const clientB = uuidv4();
    const submissionA = uuidv4();
    const submissionB = uuidv4();

    await tenantRows().insert({
      tenant,
      client_name: `Tenant ${tenant.slice(0, 8)}`,
      email: `tenant-${tenant.slice(0, 8)}@example.com`,
    });

    await tenantTable(tenant, 'service_request_definitions').insert({
      tenant,
      definition_id: definitionId,
      name: 'Account Access Request',
      form_schema: { fields: [] },
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
      lifecycle_state: 'published',
    });

    await tenantTable(tenant, 'service_request_definition_versions').insert({
      tenant,
      version_id: versionId,
      definition_id: definitionId,
      version_number: 1,
      name: 'Account Access Request',
      form_schema_snapshot: {
        fields: [
          { key: 'system_name', label: 'System Name', type: 'short-text', required: true },
          { key: 'access_level', label: 'Access Level', type: 'short-text', required: true },
        ],
      },
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
    });

    await tenantTable(tenant, 'service_request_submissions').insert([
      {
        tenant,
        submission_id: submissionA,
        definition_id: definitionId,
        definition_version_id: versionId,
        requester_user_id: uuidv4(),
        client_id: clientA,
        contact_id: uuidv4(),
        request_name: 'Account Access Request',
        submitted_payload: { system_name: 'CRM', access_level: 'Read' },
        execution_status: 'succeeded',
      },
      {
        tenant,
        submission_id: submissionB,
        definition_id: definitionId,
        definition_version_id: versionId,
        requester_user_id: uuidv4(),
        client_id: clientB,
        contact_id: uuidv4(),
        request_name: 'Account Access Request',
        submitted_payload: { system_name: 'Payroll', access_level: 'Admin' },
        execution_status: 'pending',
      },
    ]);

    const listForClientA = await listClientServiceRequestSubmissions(db, tenant, clientReadScope(tenant, clientA));
    expect(listForClientA).toHaveLength(1);
    expect(listForClientA[0]).toMatchObject({
      submission_id: submissionA,
      request_name: 'Account Access Request',
      execution_status: 'succeeded',
    });

    const detailForClientA = await getClientServiceRequestSubmissionDetail(db, tenant, clientReadScope(tenant, clientA), submissionA);
    expect(detailForClientA).toBeTruthy();
    expect(detailForClientA).toMatchObject({
      submission_id: submissionA,
      request_name: 'Account Access Request',
      submitted_payload: { system_name: 'CRM', access_level: 'Read' },
    });
    expect(Array.isArray((detailForClientA?.form_schema_snapshot as any)?.fields)).toBe(true);
    expect((detailForClientA?.form_schema_snapshot as any).fields[0]).toMatchObject({
      key: 'system_name',
      label: 'System Name',
    });

    const forbiddenDetail = await getClientServiceRequestSubmissionDetail(db, tenant, clientReadScope(tenant, clientA), submissionB);
    expect(forbiddenDetail).toBeNull();
  });

  // The confirmation banner after a submit is the author's one chance to say what happens
  // next, and it has to come from the version the client submitted, not the current draft.
  it('reads the submitted version`s success message, and only for the submitting client', async () => {
    const tenant = uuidv4();
    const definitionId = uuidv4();
    const versionWithMessage = uuidv4();
    const versionWithout = uuidv4();
    const clientA = uuidv4();
    const clientB = uuidv4();
    const submissionWithMessage = uuidv4();
    const submissionWithout = uuidv4();

    await tenantRows().insert({
      tenant,
      client_name: `Tenant ${tenant.slice(0, 8)}`,
      email: `tenant-${tenant.slice(0, 8)}@example.com`,
    });

    await tenantTable(tenant, 'service_request_definitions').insert({
      tenant,
      definition_id: definitionId,
      name: 'New Employee Setup',
      form_schema: { fields: [] },
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
      lifecycle_state: 'published',
    });

    const versionDefaults = {
      tenant,
      definition_id: definitionId,
      name: 'New Employee Setup',
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
    };

    await tenantTable(tenant, 'service_request_definition_versions').insert([
      {
        ...versionDefaults,
        version_id: versionWithMessage,
        version_number: 1,
        form_schema_snapshot: {
          fields: [{ key: 'employee_name', label: 'Employee name', type: 'short-text' }],
          settings: { successMessage: 'IT will reach out within one business day.' },
        },
      },
      {
        ...versionDefaults,
        version_id: versionWithout,
        version_number: 2,
        form_schema_snapshot: {
          fields: [{ key: 'employee_name', label: 'Employee name', type: 'short-text' }],
        },
      },
    ]);

    await tenantTable(tenant, 'service_request_submissions').insert([
      {
        tenant,
        submission_id: submissionWithMessage,
        definition_id: definitionId,
        definition_version_id: versionWithMessage,
        requester_user_id: uuidv4(),
        client_id: clientA,
        contact_id: uuidv4(),
        request_name: 'New Employee Setup',
        submitted_payload: { employee_name: 'Dorothy Gale' },
        execution_status: 'succeeded',
      },
      {
        tenant,
        submission_id: submissionWithout,
        definition_id: definitionId,
        definition_version_id: versionWithout,
        requester_user_id: uuidv4(),
        client_id: clientA,
        contact_id: uuidv4(),
        request_name: 'New Employee Setup',
        submitted_payload: { employee_name: 'Toto' },
        execution_status: 'pending',
      },
    ]);

    await expect(
      getClientServiceRequestSubmissionSuccessMessage(db, tenant, clientReadScope(tenant, clientA), submissionWithMessage)
    ).resolves.toBe('IT will reach out within one business day.');

    // A form whose author wrote no message still confirms; it just has nothing extra to say.
    await expect(
      getClientServiceRequestSubmissionSuccessMessage(db, tenant, clientReadScope(tenant, clientA), submissionWithout)
    ).resolves.toBeNull();

    // Another client's submission is not readable, message or not.
    await expect(
      getClientServiceRequestSubmissionSuccessMessage(db, tenant, clientReadScope(tenant, clientB), submissionWithMessage)
    ).resolves.toBeNull();
  });

  it('T001: ticket number is joined for list, summary and detail; store-only has none; summary is client-scoped', async () => {
    const tenant = uuidv4();
    const definitionId = uuidv4();
    const versionId = uuidv4();
    const clientA = uuidv4();
    const clientB = uuidv4();
    const ticketId = uuidv4();
    const ticketSubmission = uuidv4();
    const storeOnlySubmission = uuidv4();
    const foreignSubmission = uuidv4();

    await tenantRows().insert({
      tenant,
      client_name: `Tenant ${tenant.slice(0, 8)}`,
      email: `tenant-${tenant.slice(0, 8)}@example.com`,
    });

    await tenantTable(tenant, 'clients').insert({ tenant, client_id: clientA, client_name: 'Client A' });
    await tenantTable(tenant, 'clients').insert({ tenant, client_id: clientB, client_name: 'Client B' });

    await tenantTable(tenant, 'tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: '100150',
      title: 'Access request ticket',
      client_id: clientA,
    });

    await tenantTable(tenant, 'service_request_definitions').insert({
      tenant,
      definition_id: definitionId,
      name: 'Account Access Request',
      form_schema: { fields: [] },
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
      lifecycle_state: 'published',
    });

    await tenantTable(tenant, 'service_request_definition_versions').insert({
      tenant,
      version_id: versionId,
      definition_id: definitionId,
      version_number: 1,
      name: 'Account Access Request',
      form_schema_snapshot: { fields: [] },
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
    });

    const base = {
      tenant,
      definition_id: definitionId,
      definition_version_id: versionId,
      requester_user_id: uuidv4(),
      contact_id: uuidv4(),
      request_name: 'Account Access Request',
      submitted_payload: {},
      execution_status: 'succeeded',
    };
    await tenantTable(tenant, 'service_request_submissions').insert([
      { ...base, submission_id: ticketSubmission, client_id: clientA, created_ticket_id: ticketId },
      { ...base, submission_id: storeOnlySubmission, client_id: clientA },
      { ...base, submission_id: foreignSubmission, client_id: clientB },
    ]);

    const list = await listClientServiceRequestSubmissions(db, tenant, clientReadScope(tenant, clientA));
    expect(list).toHaveLength(2);
    expect(list.find((r) => r.submission_id === ticketSubmission)).toMatchObject({
      created_ticket_id: ticketId,
      ticket_number: '100150',
    });
    expect(list.find((r) => r.submission_id === storeOnlySubmission)).toMatchObject({
      created_ticket_id: null,
      ticket_number: null,
    });

    const detail = await getClientServiceRequestSubmissionDetail(db, tenant, clientReadScope(tenant, clientA), ticketSubmission);
    expect(detail).toMatchObject({ created_ticket_id: ticketId, ticket_number: '100150' });
    const storeOnlyDetail = await getClientServiceRequestSubmissionDetail(db, tenant, clientReadScope(tenant, clientA), storeOnlySubmission);
    expect(storeOnlyDetail).toMatchObject({ created_ticket_id: null, ticket_number: null });

    // Another client's submission never appears in client A's list.
    expect(list.map((r) => r.submission_id)).not.toContain(foreignSubmission);
  });

  it('T025: submission detail includes attachment references when uploaded files were linked', async () => {
    const tenant = uuidv4();
    const definitionId = uuidv4();
    const versionId = uuidv4();
    const submissionId = uuidv4();
    const clientId = uuidv4();
    const attachmentFileId = uuidv4();

    await tenantRows().insert({
      tenant,
      client_name: `Tenant ${tenant.slice(0, 8)}`,
      email: `tenant-${tenant.slice(0, 8)}@example.com`,
    });

    await tenantTable(tenant, 'service_request_definitions').insert({
      tenant,
      definition_id: definitionId,
      name: 'Hardware Request',
      form_schema: { fields: [] },
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
      lifecycle_state: 'published',
    });

    await tenantTable(tenant, 'service_request_definition_versions').insert({
      tenant,
      version_id: versionId,
      definition_id: definitionId,
      version_number: 1,
      name: 'Hardware Request',
      form_schema_snapshot: {
        fields: [{ key: 'purchase_quote', label: 'Purchase Quote', type: 'file-upload', required: true }],
      },
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
    });

    await tenantTable(tenant, 'service_request_submissions').insert({
      tenant,
      submission_id: submissionId,
      definition_id: definitionId,
      definition_version_id: versionId,
      requester_user_id: uuidv4(),
      client_id: clientId,
      contact_id: uuidv4(),
      request_name: 'Hardware Request',
      submitted_payload: {},
      execution_status: 'pending',
    });

    await tenantTable(tenant, 'service_request_submission_attachments').insert({
      tenant,
      submission_id: submissionId,
      file_id: attachmentFileId,
      file_name: 'quote.pdf',
      mime_type: 'application/pdf',
      file_size: 1024,
    });

    const detail = await getClientServiceRequestSubmissionDetail(db, tenant, clientReadScope(tenant, clientId), submissionId);
    expect(detail).toBeTruthy();
    expect(detail?.attachments).toEqual([
      {
        submission_attachment_id: expect.any(String),
        field_key: null,
        file_name: 'quote.pdf',
        mime_type: 'application/pdf',
      },
    ]);
    expect(detail?.attachments?.[0]).not.toHaveProperty('file_id');
    expect(JSON.stringify(detail)).not.toContain(attachmentFileId);
  });

  it('client detail allow-lists client audit events and carries no internal fields; admin detail keeps everything', async () => {
    const tenant = uuidv4();
    const definitionId = uuidv4();
    const versionId = uuidv4();
    const clientId = uuidv4();
    const submissionId = uuidv4();

    await tenantRows().insert({
      tenant,
      client_name: `Tenant ${tenant.slice(0, 8)}`,
      email: `tenant-${tenant.slice(0, 8)}@example.com`,
    });
    await tenantTable(tenant, 'service_request_definitions').insert({
      tenant,
      definition_id: definitionId,
      name: 'Hardware Request',
      form_schema: { fields: [] },
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
      lifecycle_state: 'published',
    });
    await tenantTable(tenant, 'service_request_definition_versions').insert({
      tenant,
      version_id: versionId,
      definition_id: definitionId,
      version_number: 1,
      name: 'Hardware Request',
      form_schema_snapshot: { fields: [{ key: 'purchase_quote', label: 'Purchase Quote', type: 'file-upload' }] },
      execution_provider: 'ticket-only',
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
    });
    await tenantTable(tenant, 'service_request_submissions').insert({
      tenant,
      submission_id: submissionId,
      definition_id: definitionId,
      definition_version_id: versionId,
      requester_user_id: uuidv4(),
      client_id: clientId,
      contact_id: uuidv4(),
      request_name: 'Hardware Request',
      submitted_payload: {},
      execution_status: 'failed',
      execution_error_summary: 'raw exception text',
      workflow_execution_id: 'wf_internal_123',
    });
    await tenantTable(tenant, 'service_request_submission_attachments').insert({
      tenant,
      submission_id: submissionId,
      file_id: uuidv4(),
      file_name: 'quote.pdf',
      mime_type: 'application/pdf',
      file_size: 1024,
    });

    const seeded = [
      ['service_request_submission_created', {}],
      ['service_request_submission_execution_failed', { error_summary: 'raw exception text' }],
      ['service_request_submission_mapping_applied', { mapping_version_id: 'm1' }],
      ['service_request_submission_mapping_field_applied', { resolved_target_ref: 'ticket-1' }],
      ['service_request_submission_mapping_field_failed', { error_code: 'x' }],
      ['legacy_unknown_operation', {}],
    ] as const;
    for (const [operation, details] of seeded) {
      await recordServiceRequestSubmissionAudit(db, tenant, operation as never, {
        submissionId,
        details: details as Record<string, unknown>,
      });
    }

    const detail = await getClientServiceRequestSubmissionDetail(db, tenant, clientReadScope(tenant, clientId), submissionId);
    expect(detail?.audit_events?.map((event) => event.operation).sort()).toEqual([
      'service_request_submission_created',
      'service_request_submission_execution_failed',
    ]);
    for (const event of detail?.audit_events ?? []) {
      expect(Object.keys(event).sort()).toEqual(['actor_name', 'audit_id', 'operation', 'timestamp']);
    }
    for (const key of [
      'workflow_execution_id',
      'execution_error_summary',
      'definition_id',
      'definition_version_id',
      'definition_version_number',
    ]) {
      expect(detail).not.toHaveProperty(key);
    }
    expect(detail?.form_schema_snapshot).toBeTruthy();
    expect(detail?.attachments?.[0]).not.toHaveProperty('file_id');
    expect(JSON.stringify(detail)).not.toContain('raw exception text');

    const adminDetail = await getServiceRequestSubmissionDetailForDefinition(
      db,
      tenant,
      definitionId,
      submissionId
    );
    expect(adminDetail?.audit_events).toHaveLength(6);
    expect(
      adminDetail?.audit_events.find((event) => event.operation === 'service_request_submission_execution_failed')
        ?.details
    ).toMatchObject({ error_summary: 'raw exception text' });
  });
});
