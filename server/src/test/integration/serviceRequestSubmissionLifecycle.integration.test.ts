import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import {
  cancelServiceRequestSubmission,
  deleteServiceRequestSubmission,
  ServiceRequestSubmissionDeleteBlockedError,
} from '../../lib/service-requests/submissionService';
import { SERVICE_REQUEST_EXECUTION_MODES } from '../../lib/service-requests/domain';
import {
  registerServiceRequestProviders,
  resetServiceRequestProviderRegistry,
} from '../../lib/service-requests/providers/registry';
import {
  getClientServiceRequestSubmissionDetail,
  listClientServiceRequestSubmissions,
  listServiceRequestSubmissionsForDefinition,
  serviceRequestSubmissionBelongsToDefinition,
} from '../../lib/service-requests/submissionHistory';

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

/**
 * Cancel and delete for a stored submission. Cancel keeps the row and tells the requester;
 * delete removes it and every child row Citus will not cascade for us, and only then can the
 * form that owns it be removed (the definition FK is ON DELETE RESTRICT).
 */
describe('service request submission lifecycle (cancel + delete)', () => {
  let db: Knex;
  const createdTenants: string[] = [];

  function table(tenant: string, name: string) {
    return tenantDb(db, tenant).table(name);
  }

  function tenantRows() {
    return tenantDb(db, '__test_tenant_fixture__')
      .unscoped('tenants', 'test fixture creates and removes tenant rows');
  }

  async function createTenant(): Promise<string> {
    const tenant = uuidv4();
    await tenantRows().insert({
      tenant,
      client_name: `Tenant ${tenant.slice(0, 8)}`,
      email: `tenant-${tenant.slice(0, 8)}@example.com`,
    });
    createdTenants.push(tenant);
    return tenant;
  }

  async function createUser(tenant: string): Promise<string> {
    const userId = uuidv4();
    await table(tenant, 'users').insert({
      tenant,
      user_id: userId,
      username: `actor-${userId.slice(0, 8)}`,
      hashed_password: 'not-used',
      email: `actor-${userId.slice(0, 8)}@example.com`,
      first_name: 'Dorothy',
      last_name: 'Gale',
      user_type: 'internal',
    });
    return userId;
  }

  async function createClient(tenant: string): Promise<string> {
    const clientId = uuidv4();
    await table(tenant, 'clients').insert({
      tenant,
      client_id: clientId,
      client_name: 'Emerald City',
    });
    return clientId;
  }

  async function createDefinition(
    tenant: string,
    executionProvider: string = 'store-only'
  ): Promise<{ definitionId: string; versionId: string }> {
    const definitionId = uuidv4();
    const versionId = uuidv4();
    await table(tenant, 'service_request_definitions').insert({
      tenant,
      definition_id: definitionId,
      name: 'New Hire Onboarding',
      form_schema: { fields: [] },
      execution_provider: executionProvider,
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
      lifecycle_state: 'published',
    });
    await table(tenant, 'service_request_definition_versions').insert({
      tenant,
      version_id: versionId,
      definition_id: definitionId,
      version_number: 1,
      name: 'New Hire Onboarding',
      form_schema_snapshot: { fields: [{ key: 'employee_name', label: 'Employee Name', type: 'short-text' }] },
      execution_provider: executionProvider,
      execution_config: {},
      form_behavior_provider: 'basic',
      form_behavior_config: {},
      visibility_provider: 'all-authenticated-client-users',
      visibility_config: {},
    });
    return { definitionId, versionId };
  }

  async function createSubmission(params: {
    tenant: string;
    definitionId: string;
    versionId: string;
    clientId: string;
    requesterUserId: string;
    requestName?: string;
    executionStatus?: string;
  }): Promise<string> {
    const submissionId = uuidv4();
    await table(params.tenant, 'service_request_submissions').insert({
      tenant: params.tenant,
      submission_id: submissionId,
      definition_id: params.definitionId,
      definition_version_id: params.versionId,
      requester_user_id: params.requesterUserId,
      client_id: params.clientId,
      request_name: params.requestName ?? 'New Hire Onboarding',
      submitted_payload: { employee_name: 'Casey Parker' },
      execution_status: params.executionStatus ?? 'pending',
    });
    // Every submission carries the created event the writer records with it.
    await table(params.tenant, 'audit_logs').insert({
      tenant: params.tenant,
      audit_id: uuidv4(),
      user_id: params.requesterUserId,
      operation: 'service_request_submission_created',
      table_name: 'service_request_submissions',
      record_id: submissionId,
      changed_data: { execution_status: 'pending' },
      details: {},
    });
    return submissionId;
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
  }, 300_000);

  afterAll(async () => {
    if (!db) return;
    const cleanupOrder = [
      'service_request_submission_application_results',
      'service_request_submission_applications',
      'service_request_submission_attachments',
      'service_request_submissions',
      'service_request_definition_versions',
      'service_request_definitions',
      'audit_logs',
      'external_files',
      'clients',
      'users',
    ];
    for (const tenant of createdTenants) {
      for (const name of cleanupOrder) {
        await table(tenant, name).delete().catch(() => undefined);
      }
      await tenantRows().where({ tenant }).delete().catch(() => undefined);
    }
    await db.destroy().catch(() => undefined);
  });

  it('cancels a stored submission, records the client-visible event, and stays idempotent', async () => {
    const tenant = await createTenant();
    const actorUserId = await createUser(tenant);
    const clientId = await createClient(tenant);
    const { definitionId, versionId } = await createDefinition(tenant);
    const submissionId = await createSubmission({
      tenant,
      definitionId,
      versionId,
      clientId,
      requesterUserId: actorUserId,
    });

    await expect(
      cancelServiceRequestSubmission({ knex: db, tenant, submissionId, cancelledBy: actorUserId })
    ).resolves.toBe(true);

    const row = await table(tenant, 'service_request_submissions')
      .where({ submission_id: submissionId })
      .first('execution_status', 'created_at', 'updated_at');
    expect(row.execution_status).toBe('cancelled');
    expect(new Date(row.updated_at).getTime()).toBeGreaterThanOrEqual(new Date(row.created_at).getTime());

    const auditRows = await table(tenant, 'audit_logs')
      .where({ table_name: 'service_request_submissions', record_id: submissionId })
      .select('operation', 'user_id');
    const cancelEvents = auditRows.filter(
      (event: { operation: string }) => event.operation === 'service_request_submission_cancelled'
    );
    expect(cancelEvents).toHaveLength(1);
    expect(cancelEvents[0].user_id).toBe(actorUserId);

    // A second cancel changes nothing and writes no second event.
    await expect(
      cancelServiceRequestSubmission({ knex: db, tenant, submissionId, cancelledBy: actorUserId })
    ).resolves.toBe(true);
    const afterReplay = await table(tenant, 'audit_logs')
      .where({
        table_name: 'service_request_submissions',
        record_id: submissionId,
        operation: 'service_request_submission_cancelled',
      })
      .count<{ count: string }[]>('* as count');
    expect(Number(afterReplay[0].count)).toBe(1);

    // A submission that is not there cannot be cancelled.
    await expect(
      cancelServiceRequestSubmission({ knex: db, tenant, submissionId: uuidv4(), cancelledBy: actorUserId })
    ).resolves.toBe(false);
  });

  it('shows a cancelled submission in the portal list and detail history', async () => {
    const tenant = await createTenant();
    const actorUserId = await createUser(tenant);
    const clientId = await createClient(tenant);
    const { definitionId, versionId } = await createDefinition(tenant);
    const submissionId = await createSubmission({
      tenant,
      definitionId,
      versionId,
      clientId,
      requesterUserId: actorUserId,
    });

    await cancelServiceRequestSubmission({ knex: db, tenant, submissionId, cancelledBy: actorUserId });

    const portalRows = await listClientServiceRequestSubmissions(db, tenant, clientReadScope(tenant, clientId));
    expect(portalRows).toHaveLength(1);
    expect(portalRows[0]).toMatchObject({ submission_id: submissionId, execution_status: 'cancelled' });

    const detail = await getClientServiceRequestSubmissionDetail(db, tenant, clientReadScope(tenant, clientId), submissionId);
    expect(detail?.execution_status).toBe('cancelled');
    expect(detail?.audit_events?.map((event) => event.operation)).toContain(
      'service_request_submission_cancelled'
    );
  });

  it('deletes a submission with its attachments and mapping runs, and records the internal event', async () => {
    const tenant = await createTenant();
    const actorUserId = await createUser(tenant);
    const clientId = await createClient(tenant);
    const { definitionId, versionId } = await createDefinition(tenant);
    const submissionId = await createSubmission({
      tenant,
      definitionId,
      versionId,
      clientId,
      requesterUserId: actorUserId,
      executionStatus: 'succeeded',
    });
    const keptSubmissionId = await createSubmission({
      tenant,
      definitionId,
      versionId,
      clientId,
      requesterUserId: actorUserId,
      requestName: 'Kept Request',
    });

    async function createFile(name: string): Promise<string> {
      const fileId = uuidv4();
      await table(tenant, 'external_files').insert({
        tenant,
        file_id: fileId,
        file_name: name,
        original_name: name,
        mime_type: 'image/png',
        file_size: 2048,
        storage_path: `service-requests/${fileId}`,
        uploaded_by_id: actorUserId,
      });
      return fileId;
    }

    async function attachFile(attachedTo: string, fileId: string, fieldKey: string): Promise<void> {
      await table(tenant, 'service_request_submission_attachments').insert({
        tenant,
        submission_attachment_id: uuidv4(),
        submission_id: attachedTo,
        field_key: fieldKey,
        file_id: fileId,
        file_name: 'id-badge.png',
        mime_type: 'image/png',
        file_size: 2048,
      });
    }

    const fileId = await createFile('id-badge.png');
    await attachFile(submissionId, fileId, 'badge_photo');

    // The same upload is also attached to the submission that stays; it must survive.
    const sharedFileId = await createFile('handbook.png');
    await attachFile(submissionId, sharedFileId, 'handbook');
    await attachFile(keptSubmissionId, sharedFileId, 'handbook');

    // Stands in for StorageService.deleteFile: deletes the object (nothing to do here) and
    // soft-deletes the row.
    const removedFiles: Array<{ tenant: string; fileId: string; removedBy: string }> = [];
    const removeFile = async (fileTenant: string, removedFileId: string, removedBy: string) => {
      removedFiles.push({ tenant: fileTenant, fileId: removedFileId, removedBy });
      await table(fileTenant, 'external_files')
        .where({ file_id: removedFileId })
        .update({ is_deleted: true, deleted_at: new Date().toISOString(), deleted_by_id: removedBy });
    };

    const mappingId = uuidv4();
    const mappingVersionId = uuidv4();
    await table(tenant, 'service_request_answer_mappings').insert({
      tenant,
      mapping_id: mappingId,
      definition_id: definitionId,
    });
    await table(tenant, 'service_request_answer_mapping_versions').insert({
      tenant,
      version_id: mappingVersionId,
      mapping_id: mappingId,
      definition_id: definitionId,
      version_number: 1,
    });
    const applicationId = uuidv4();
    await table(tenant, 'service_request_submission_applications').insert({
      tenant,
      application_id: applicationId,
      submission_id: submissionId,
      mapping_version_id: mappingVersionId,
      applied_by: actorUserId,
      status: 'applied',
    });
    await table(tenant, 'service_request_submission_application_results').insert({
      tenant,
      result_id: uuidv4(),
      application_id: applicationId,
      question_key: 'employee_name',
      destination_kind: 'account',
      target_field_key: 'client_name',
      status: 'applied',
    });

    await expect(
      deleteServiceRequestSubmission({ knex: db, tenant, submissionId, deletedBy: actorUserId, removeFile })
    ).resolves.toBe(true);

    expect(
      await table(tenant, 'service_request_submissions').where({ submission_id: submissionId }).first()
    ).toBeUndefined();
    expect(
      await table(tenant, 'service_request_submission_attachments').where({ submission_id: submissionId }).first()
    ).toBeUndefined();
    expect(
      await table(tenant, 'service_request_submission_applications').where({ submission_id: submissionId }).first()
    ).toBeUndefined();
    expect(
      await table(tenant, 'service_request_submission_application_results').where({ application_id: applicationId }).first()
    ).toBeUndefined();

    // The upload only this submission carried is reclaimed; the one the kept submission also
    // carries is not, because a file_id is not structurally unique to one submission.
    expect(removedFiles).toEqual([{ tenant, fileId, removedBy: actorUserId }]);
    expect(
      (await table(tenant, 'external_files').where({ file_id: fileId }).first('is_deleted')).is_deleted
    ).toBe(true);
    expect(
      (await table(tenant, 'external_files').where({ file_id: sharedFileId }).first('is_deleted')).is_deleted
    ).toBe(false);
    expect(
      await table(tenant, 'service_request_submission_attachments').where({ file_id: sharedFileId }).first()
    ).toBeDefined();

    // audit_logs is append-only: the created event survives and the delete is recorded beside it.
    const auditOps = await table(tenant, 'audit_logs')
      .where({ table_name: 'service_request_submissions', record_id: submissionId })
      .pluck('operation');
    expect(auditOps).toContain('service_request_submission_created');
    expect(auditOps).toContain('service_request_submission_deleted');

    // The requester stops seeing it, and the submission beside it is untouched.
    const portalRows = await listClientServiceRequestSubmissions(db, tenant, clientReadScope(tenant, clientId));
    expect(portalRows.map((row) => row.submission_id)).toEqual([keptSubmissionId]);
    expect(await deleteServiceRequestSubmission({ knex: db, tenant, submissionId })).toBe(false);

    // With its last submission gone, nothing restricts removing the form itself.
    await table(tenant, 'service_request_submissions').where({ submission_id: keptSubmissionId }).delete();
    await table(tenant, 'service_request_answer_mapping_versions').where({ version_id: mappingVersionId }).delete();
    await table(tenant, 'service_request_answer_mappings').where({ mapping_id: mappingId }).delete();
    await table(tenant, 'service_request_definition_versions').where({ definition_id: definitionId }).delete();
    await expect(
      table(tenant, 'service_request_definitions').where({ definition_id: definitionId }).delete()
    ).resolves.toBe(1);
  });

  it('keeps a submission its execution provider refuses to lose, and still cancels it', async () => {
    const tenant = await createTenant();
    const actorUserId = await createUser(tenant);
    const clientId = await createClient(tenant);
    const providerKey = `protective-${uuidv4()}`;

    // Stands in for the enterprise license-order provider: a submission that carries a
    // payment stamp is the only in-app record of that payment, so it must not be destroyed.
    registerServiceRequestProviders({
      executionProviders: [
        {
          key: providerKey,
          displayName: 'Protective execution',
          executionMode: SERVICE_REQUEST_EXECUTION_MODES.WORKFLOW_ONLY,
          validateConfig: () => ({ isValid: true }),
          execute: async () => ({ status: 'succeeded' }),
          getSubmissionDeleteBlocker: ({ workflowExecutionId }) =>
            workflowExecutionId
              ? {
                  reasonCode: 'LICENSE_ORDER_CHECKOUT_IN_FLIGHT',
                  reason: `Checkout ${workflowExecutionId} is still in flight.`,
                }
              : null,
        },
      ],
      formBehaviorProviders: [],
      visibilityProviders: [],
      templateProviders: [],
      adminExtensionProviders: [],
    });

    try {
      const { definitionId, versionId } = await createDefinition(tenant, providerKey);
      const stampedSubmissionId = await createSubmission({
        tenant,
        definitionId,
        versionId,
        clientId,
        requesterUserId: actorUserId,
        executionStatus: 'succeeded',
      });
      await table(tenant, 'service_request_submissions')
        .where({ submission_id: stampedSubmissionId })
        .update({ workflow_execution_id: 'stripe_session_cs_test_1' });

      await expect(
        deleteServiceRequestSubmission({ knex: db, tenant, submissionId: stampedSubmissionId })
      ).rejects.toThrow(ServiceRequestSubmissionDeleteBlockedError);

      // Nothing was removed, and the retiring control is still available.
      expect(
        await table(tenant, 'service_request_submissions').where({ submission_id: stampedSubmissionId }).first()
      ).toBeDefined();
      await expect(
        cancelServiceRequestSubmission({
          knex: db,
          tenant,
          submissionId: stampedSubmissionId,
          cancelledBy: actorUserId,
        })
      ).resolves.toBe(true);

      // A submission of the same provider that never got a stamp is removable.
      const unstampedSubmissionId = await createSubmission({
        tenant,
        definitionId,
        versionId,
        clientId,
        requesterUserId: actorUserId,
        executionStatus: 'failed',
      });
      await expect(
        deleteServiceRequestSubmission({ knex: db, tenant, submissionId: unstampedSubmissionId })
      ).resolves.toBe(true);
    } finally {
      resetServiceRequestProviderRegistry();
    }
  });

  it('refuses a submission id that belongs to another definition or another tenant', async () => {
    const tenant = await createTenant();
    const otherTenant = await createTenant();
    const actorUserId = await createUser(tenant);
    const clientId = await createClient(tenant);
    const owning = await createDefinition(tenant);
    const other = await createDefinition(tenant);
    const submissionId = await createSubmission({
      tenant,
      definitionId: owning.definitionId,
      versionId: owning.versionId,
      clientId,
      requesterUserId: actorUserId,
    });

    expect(
      await serviceRequestSubmissionBelongsToDefinition(db, tenant, owning.definitionId, submissionId)
    ).toBe(true);
    expect(
      await serviceRequestSubmissionBelongsToDefinition(db, tenant, other.definitionId, submissionId)
    ).toBe(false);
    expect(
      await serviceRequestSubmissionBelongsToDefinition(db, otherTenant, owning.definitionId, submissionId)
    ).toBe(false);

    // The definition-scoped list is what the editor reads, so it never offers the other form's row.
    const otherDefinitionRows = await listServiceRequestSubmissionsForDefinition(db, tenant, other.definitionId);
    expect(otherDefinitionRows).toHaveLength(0);
  });
});
