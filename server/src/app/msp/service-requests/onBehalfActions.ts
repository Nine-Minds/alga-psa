'use server';

import { withAuth } from '@alga-psa/auth';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { StorageService } from '@alga-psa/storage/StorageService';
import {
  getVisiblePublishedServiceRequestDefinitionDetail,
  resolveSubmissionVisibility,
  toPortalFormViewWithEquipment,
  applyEquipmentFlagToDetail,
  collectSubmissionValidationIssues,
  resolveLookupOptionsForFields,
  ServiceRequestSubmissionValidationError,
  type LookupOption,
  type ServiceRequestPaymentLink,
  type ServiceRequestPortalCatalogItem,
  type ServiceRequestSubmissionAttachmentInput,
  type ServiceRequestSubmissionExecutionStatus,
  type SubmitPortalServiceRequestResult,
  type ServiceRequestPortalFormView,
} from '../../../lib/service-requests';
import { getFieldElementKind } from '@alga-psa/ui/form-fields';
import { describeSubmissionIssues } from '../../../lib/service-requests/submissionIssueMessages';
import {
  completeMspSubmission,
  listDefinitionsForRequester,
  MspSubmissionError,
  resolveRequesterForMspSubmission,
  submitOnBehalfOfMsp,
} from '../../../lib/service-requests/mspSubmissions';
import {
  requireContactInReadScope,
  requireMspSubmitPermissions,
  ServiceRequestPermissionError,
} from '../../../lib/service-requests/servicePermission';
import { MSP_CATALOG_PERMISSIONS, MSP_SUBMIT_PERMISSIONS } from '../../../lib/service-requests/mspSubmitPermissions';
import { CLIENT_SUBMISSION_KEY_FIELD_NAME } from '../../../components/service-requests/clientSubmissionKey';

export interface OnBehalfFormView {
  form: ServiceRequestPortalFormView;
  /**
   * Server-resolved options for each lookup field, keyed by field key. Scoped to the chosen contact's
   * client (the requester built by `resolveRequesterForMspSubmission`), never to the technician's own
   * context; `{}` when the form has none. There is no list-all-contacts action.
   */
  lookupOptions: Record<string, LookupOption[]>;
  /** The contact's identity, for `context.*` visibility sources. Never the technician. */
  visibilityContext: { requesterUserId: string | null; clientId: string; contactId: string };
}

export type OnBehalfSubmitOutcome =
  | {
      status: 'success';
      submissionId: string;
      ticketId: string | null;
      replayed: boolean;
      /** How the request settled. `success` means it was saved; this says whether it was processed. */
      executionStatus: ServiceRequestSubmissionExecutionStatus;
      paymentLink: ServiceRequestPaymentLink | null;
    }
  | { status: 'error'; code: 'forbidden' | 'contact_not_found' | 'not_visible' | 'invalid' | 'failed'; message: string };

export const listOnBehalfCatalogAction = withAuth(async (
  user,
  { tenant },
  clientId: string,
  contactId: string
): Promise<ServiceRequestPortalCatalogItem[]> => {
  const { knex } = await createTenantKnex();
  await requireMspSubmitPermissions(user, MSP_CATALOG_PERMISSIONS, knex);
  await requireContactInReadScope(knex, tenant, user, contactId);
  const requester = await resolveRequesterForMspSubmission(knex, tenant, clientId, contactId, user.user_id);
  return listDefinitionsForRequester(knex, tenant, requester);
});

export const getOnBehalfDefinitionFormAction = withAuth(async (
  user,
  { tenant },
  clientId: string,
  contactId: string,
  definitionId: string
): Promise<OnBehalfFormView | null> => {
  const { knex } = await createTenantKnex();
  await requireMspSubmitPermissions(user, MSP_CATALOG_PERMISSIONS, knex);
  await requireContactInReadScope(knex, tenant, user, contactId);
  const requester = await resolveRequesterForMspSubmission(knex, tenant, clientId, contactId, user.user_id);
  const detail = await getVisiblePublishedServiceRequestDefinitionDetail(
    knex,
    { tenant, requesterUserId: requester.requesterUserId, clientId, contactId },
    definitionId
  );
  if (!detail) return null;
  const lookupOptions = await resolveLookupOptionsForFields(
    knex,
    tenant,
    (detail.formSchema as { fields?: unknown } | null)?.fields,
    { clientId: requester.clientId, contactId: requester.contactId }
  );
  return {
    form: await toPortalFormViewWithEquipment(knex, tenant, clientId, detail),
    lookupOptions,
    visibilityContext: { requesterUserId: requester.requesterUserId, clientId, contactId },
  };
});

async function outcomeForError(error: unknown): Promise<OnBehalfSubmitOutcome> {
  if (error instanceof ServiceRequestPermissionError) {
    return { status: 'error', code: 'forbidden', message: error.message };
  }
  if (error instanceof MspSubmissionError) {
    return {
      status: 'error',
      code: error.code === 'contact_not_found' ? 'contact_not_found' : 'not_visible',
      message: error.message,
    };
  }
  if (error instanceof ServiceRequestSubmissionValidationError) {
    return { status: 'error', code: 'invalid', message: await describeSubmissionIssues(error.issues) };
  }
  if (error instanceof Error && error.message.startsWith('Submission validation failed:')) {
    return { status: 'error', code: 'invalid', message: error.message };
  }
  return { status: 'error', code: 'failed', message: 'Unable to submit request.' };
}

export const submitOnBehalfServiceRequestAction = withAuth(async (
  user,
  { tenant },
  clientId: string,
  contactId: string,
  definitionId: string,
  formData: FormData
): Promise<OnBehalfSubmitOutcome> => {
  const rawKey = formData.get(CLIENT_SUBMISSION_KEY_FIELD_NAME);
  const clientSubmissionKey = typeof rawKey === 'string' && rawKey.trim().length > 0 ? rawKey.trim() : null;

  const { knex } = await createTenantKnex();
  try {
    await requireMspSubmitPermissions(user, MSP_SUBMIT_PERMISSIONS, knex);
  } catch (error) {
    return await outcomeForError(error);
  }

  const recordedOutcome = await withTransaction(knex, async (trx): Promise<
    | { status: 'recorded'; recorded: SubmitPortalServiceRequestResult }
    | OnBehalfSubmitOutcome
  > => {
    const uploadedFileIds: string[] = [];
    try {
      await requireContactInReadScope(trx, tenant, user, contactId);
      const requester = await resolveRequesterForMspSubmission(trx, tenant, clientId, contactId, user.user_id);
      const loadedDetail = await getVisiblePublishedServiceRequestDefinitionDetail(
        trx,
        { tenant, requesterUserId: requester.requesterUserId, clientId, contactId },
        definitionId
      );
      if (!loadedDetail) {
        throw new MspSubmissionError('definition_not_visible', 'Service request is not visible to this contact');
      }
      // With `asset-checkout` off a published Equipment field is not part of the form (S41).
      const detail = await applyEquipmentFlagToDetail(tenant, loadedDetail);

      // LEVERAGE: pattern service-request-formdata-payload — same FormData→payload/upload extraction as client-portal/request-services/[definitionId]/actions.ts; a shared parser would remove the copy.
      const fields = Array.isArray((detail.formSchema as any)?.fields) ? ((detail.formSchema as any).fields as any[]) : [];
      const payload: Record<string, unknown> = {};
      const pendingUploads: Array<{ fieldKey: string; file: File }> = [];
      for (const field of fields) {
        if (!field || typeof field.key !== 'string') continue;
        // A display block carries no answer and never appears in a payload.
        if (getFieldElementKind(field.type) === 'display') continue;
        if (field.type === 'multi-select') {
          payload[field.key] = formData.getAll(field.key).filter((entry): entry is string => typeof entry === 'string');
          continue;
        }
        const value = formData.get(field.key);
        if (field.type === 'file-upload') {
          if (typeof File !== 'undefined' && value instanceof File && value.size > 0) {
            pendingUploads.push({ fieldKey: field.key, file: value });
          }
          continue;
        }
        if (field.type === 'checkbox') {
          payload[field.key] = value === 'on' || value === 'true' || value === '1';
        } else if (typeof value === 'string') {
          payload[field.key] = value;
        }
      }

      const visibleKeys = new Set(
        resolveSubmissionVisibility(detail, payload, {
          requesterUserId: requester.requesterUserId,
          clientId,
          contactId,
        })
      );
      const visibleUploads = pendingUploads.filter((upload) => visibleKeys.has(upload.fieldKey));
      const validationIssues = collectSubmissionValidationIssues({
        formSchema: detail.formSchema,
        payload,
        attachments: visibleUploads.map((upload) => ({ fieldKey: upload.fieldKey, fileId: `pending:${upload.file.name}` })),
        visibleFieldKeys: [...visibleKeys],
      });
      if (validationIssues.length > 0) {
        return { status: 'error', code: 'invalid', message: await describeSubmissionIssues(validationIssues) };
      }

      const attachments: ServiceRequestSubmissionAttachmentInput[] = [];
      for (const upload of visibleUploads) {
        const mimeType = upload.file.type || 'application/octet-stream';
        await StorageService.validateFileUpload(tenant, mimeType, upload.file.size);
        const record = await StorageService.uploadFile(tenant, Buffer.from(await upload.file.arrayBuffer()), upload.file.name, {
          mime_type: mimeType,
          uploaded_by_id: user.user_id,
        });
        uploadedFileIds.push(record.file_id);
        attachments.push({
          fieldKey: upload.fieldKey,
          fileId: record.file_id,
          fileName: upload.file.name,
          mimeType,
          fileSize: upload.file.size,
        });
      }

      const result = await submitOnBehalfOfMsp({
        knex: trx,
        tenant,
        definitionId,
        requester,
        payload,
        attachments,
        clientSubmissionKey,
        // Execution may hand work to other connections (workflow launch), so it runs after
        // this transaction commits, on the plain tenant connection.
        deferExecution: true,
      });

      if (result.replayed && uploadedFileIds.length > 0) {
        await Promise.allSettled(uploadedFileIds.map((fileId) => StorageService.deleteFile(fileId, user.user_id)));
      }
      return { status: 'recorded', recorded: result };
    } catch (error) {
      await Promise.allSettled(uploadedFileIds.map((fileId) => StorageService.deleteFile(fileId, user.user_id)));
      return await outcomeForError(error);
    }
  });

  if (recordedOutcome.status !== 'recorded') return recordedOutcome;

  // The submission (and its uploaded files) is committed. Execute it on the plain connection so
  // the workflow engine can see the rows. A failed execution is stored on the submission and the
  // outcome stays a success, as before; an unexpected throw is reported as saved-but-pending so
  // the technician does not answer by submitting it again.
  try {
    const settled = await completeMspSubmission(knex, tenant, recordedOutcome.recorded);
    return {
      status: 'success',
      executionStatus: settled.executionStatus,
      submissionId: settled.submissionId,
      ticketId: settled.createdTicketId ?? null,
      replayed: settled.replayed === true,
      paymentLink: settled.paymentLink,
    };
  } catch {
    return {
      status: 'success',
      submissionId: recordedOutcome.recorded.submissionId,
      ticketId: recordedOutcome.recorded.replayed ? recordedOutcome.recorded.createdTicketId ?? null : null,
      replayed: recordedOutcome.recorded.replayed === true,
      executionStatus: recordedOutcome.recorded.replayed ? recordedOutcome.recorded.executionStatus : 'pending',
      paymentLink: null,
    };
  }
});
