'use server';

import { withAuth, type AuthContext } from '@alga-psa/auth';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { isClientUserType } from '@alga-psa/types';
import { getAuthenticatedClientId } from '@alga-psa/client-portal/lib/clientAuth';
import { redirect } from 'next/navigation';
import { StorageService } from '@alga-psa/storage/StorageService';
import {
  getVisiblePublishedServiceRequestDefinitionDetail,
  submitPortalServiceRequest,
  resolveSubmissionVisibility,
  collectSubmissionValidationIssues,
  resolveLookupOptionsForFields,
  type LookupOption,
  toPortalFormViewWithEquipment,
  applyEquipmentFlagToDetail,
  ServiceRequestSubmissionValidationError,
  type ServiceRequestPortalFormView,
} from '../../../../lib/service-requests';
import type { FormFieldIssue } from '../../../../lib/service-requests/formValidation';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getFieldElementKind } from '@alga-psa/ui/form-fields';
import { CLIENT_SUBMISSION_KEY_FIELD_NAME } from '../../../../components/service-requests/clientSubmissionKey';

export type RequestServicePortalFormWithLookups = ServiceRequestPortalFormView & {
  /** Server-resolved options for each lookup field, keyed by field key; `{}` when the form has none. */
  lookupOptions: Record<string, LookupOption[]>;
};

function buildRequestServiceDefinitionRedirectUrl(
  definitionId: string,
  params: Record<string, string | null | undefined>
): string {
  const search = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string' && value.length > 0) {
      search.set(key, value);
    }
  }

  const query = search.toString();
  return query.length > 0
    ? `/client-portal/request-services/${definitionId}?${query}`
    : `/client-portal/request-services/${definitionId}`;
}

/**
 * URL for the catalog/list page; used after a successful submission so the
 * user lands somewhere actionable (their request list + catalog) instead of
 * an empty form page.
 */
function buildRequestServiceCatalogRedirectUrl(
  params: Record<string, string | null | undefined>
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string' && value.length > 0) {
      search.set(key, value);
    }
  }
  const query = search.toString();
  return query.length > 0
    ? `/client-portal/request-services?${query}`
    : '/client-portal/request-services';
}

/**
 * The server's own validation failures, in the requester's language. The browser blocks these
 * first with the same wording; this path is what a bypassed or stale form falls back to, and it
 * must not answer a client user in English.
 */
// LEVERAGE: pattern service-request-issue-message — same rendering as lib/service-requests/submissionIssueMessages.ts (this 'use server' file cannot export it); import that one here.
async function describeSubmissionIssuesForRequester(
  issues: ReadonlyArray<FormFieldIssue>
): Promise<string> {
  const { t } = await getServerTranslation(undefined, 'client-portal/service-requests');
  const sentences = issues.map((entry) => {
    if (entry.issue.rule === 'required') {
      return `"${entry.label}": ${t('detail.requiredField')}`;
    }
    if (entry.issue.customMessage) {
      return `"${entry.label}": ${entry.issue.customMessage}`;
    }
    return `"${entry.label}": ${t(`detail.validation.${entry.issue.rule}`, {
      ...(entry.issue.params ?? {}),
    })}`;
  });
  return `${t('detail.unableToSubmit')}: ${sentences.join('; ')}`;
}

function requestServiceSubmitErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'Unable to submit request. Please review the form and try again.';
  }

  if (error.message === 'Service request is not visible or not published') {
    return 'This request form is no longer available.';
  }

  // Includes lookup refusals ("Invalid selection for "<field label>""), which name the field.
  if (error.message.startsWith('Submission validation failed:')) {
    return `Please fix the form: ${error.message.replace('Submission validation failed:', '').trim()}`;
  }

  if (error.message.startsWith('Submission attachments reference unknown files:')) {
    return 'One or more attachments could not be found. Please upload them again.';
  }

  if (error.message.includes('Permission denied') || error.message.includes('Unauthorized')) {
    return 'You do not have permission to submit this request.';
  }

  return 'Unable to submit request. Please review the form and try again.';
}

/**
 * The portal form for one definition the requester can see, plus the options for its lookup fields.
 * Lookup options ride on this action on purpose: there is no general "list contacts" action, scope is
 * derived from the session's client (never a parameter), and a definition that is not visible yields
 * nothing at all. Forms without lookup fields get an empty map and no extra query.
 */
export const getRequestServiceDefinitionDetailAction = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext,
  definitionId: string
): Promise<RequestServicePortalFormWithLookups | null> => {
  if (!isClientUserType(currentUser.user_type)) {
    return null;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    const clientId = await getAuthenticatedClientId(trx, currentUser.user_id, tenant);
    const requester = { clientId, contactId: currentUser.contact_id ?? null };
    const detail = await getVisiblePublishedServiceRequestDefinitionDetail(
      trx,
      { tenant, requesterUserId: currentUser.user_id, ...requester },
      definitionId
    );
    if (!detail) {
      return null;
    }
    const lookupOptions = await resolveLookupOptionsForFields(
      trx,
      tenant,
      (detail.formSchema as { fields?: unknown } | null)?.fields,
      requester
    );
    // S41: carries the requester's client's requestable equipment when the form has an Equipment field.
    return { ...(await toPortalFormViewWithEquipment(trx, tenant, clientId, detail)), lookupOptions };
  });
});

/**
 * Session-derived values for `context.*` visibility sources. Deliberately excludes
 * tenant: only requester, client and contact identifiers may reach the browser.
 */
export const getRequestServiceVisibilityContextAction = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext
): Promise<{ requesterUserId: string; clientId: string; contactId: string | null } | null> => {
  if (!isClientUserType(currentUser.user_type)) {
    return null;
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => ({
    requesterUserId: currentUser.user_id,
    clientId: await getAuthenticatedClientId(trx, currentUser.user_id, tenant),
    contactId: currentUser.contact_id ?? null,
  }));
});

export const submitRequestServiceDefinitionAction = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: AuthContext,
  definitionId: string,
  formData: FormData
): Promise<void> => {
  if (!isClientUserType(currentUser.user_type)) {
    redirect(buildRequestServiceDefinitionRedirectUrl(definitionId, { error: 'forbidden' }));
  }

  const rawClientSubmissionKey = formData.get(CLIENT_SUBMISSION_KEY_FIELD_NAME);
  const clientSubmissionKey =
    typeof rawClientSubmissionKey === 'string' && rawClientSubmissionKey.trim().length > 0
      ? rawClientSubmissionKey.trim()
      : null;

  const { knex } = await createTenantKnex();
  const outcome = await withTransaction(knex, async (trx) => {
    const clientId = await getAuthenticatedClientId(trx, currentUser.user_id, tenant);
    const loadedDetail = await getVisiblePublishedServiceRequestDefinitionDetail(
      trx,
      {
        tenant,
        requesterUserId: currentUser.user_id,
        clientId,
        contactId: currentUser.contact_id ?? null,
      },
      definitionId
    );

    if (!loadedDetail) {
      return {
        status: 'error' as const,
        message: 'not_visible',
      };
    }
    // With `asset-checkout` off a published Equipment field is not part of the form (S41).
    const detail = await applyEquipmentFlagToDetail(tenant, loadedDetail);

    const fields = Array.isArray((detail.formSchema as any)?.fields)
      ? ((detail.formSchema as any).fields as any[])
      : [];
    const payload: Record<string, unknown> = {};
    const pendingUploads: Array<{
      fieldKey: string;
      file: File;
    }> = [];

    for (const field of fields) {
      if (!field || typeof field.key !== 'string') {
        continue;
      }

      // A display block carries no answer and never appears in a payload.
      if (getFieldElementKind(field.type) === 'display') {
        continue;
      }

      if (field.type === 'multi-select') {
        const selected = formData
          .getAll(field.key)
          .filter((entry): entry is string => typeof entry === 'string');
        payload[field.key] = selected;
        continue;
      }

      if (field.type === 'file-upload') {
        const fileValue = formData.get(field.key);
        if (typeof File !== 'undefined' && fileValue instanceof File && fileValue.size > 0) {
          pendingUploads.push({
            fieldKey: field.key,
            file: fileValue,
          });
        }
        continue;
      }

      const fieldValue = formData.get(field.key);
      if (field.type === 'checkbox') {
        payload[field.key] = fieldValue === 'on' || fieldValue === 'true' || fieldValue === '1';
        continue;
      }

      if (typeof fieldValue === 'string') {
        payload[field.key] = fieldValue;
      }
    }

    // Recompute visibility from the submitted payload (not the load-time
    // detail.visibleFieldKeys, which is stale once a controlling field changes).
    const visibleFieldKeys = resolveSubmissionVisibility(detail, payload, {
      requesterUserId: currentUser.user_id,
      clientId,
      contactId: currentUser.contact_id ?? null,
    });
    const visibleFieldKeySet = new Set(visibleFieldKeys);
    const visiblePendingUploads = pendingUploads.filter((upload) =>
      visibleFieldKeySet.has(upload.fieldKey)
    );
    const validationIssues = collectSubmissionValidationIssues({
      formSchema: detail.formSchema,
      payload,
      attachments: visiblePendingUploads.map((upload) => ({
        fieldKey: upload.fieldKey,
        fileId: `pending:${upload.file.name}`,
      })),
      visibleFieldKeys,
    });
    if (validationIssues.length > 0) {
      return {
        status: 'error' as const,
        message: await describeSubmissionIssuesForRequester(validationIssues),
      };
    }

    const uploadedFileIds: string[] = [];

    try {
      const attachments: {
        fieldKey: string;
        fileId: string;
        fileName: string;
        mimeType: string;
        fileSize: number;
      }[] = [];

      for (const upload of visiblePendingUploads) {
        const mimeType = upload.file.type || 'application/octet-stream';
        await StorageService.validateFileUpload(tenant, mimeType, upload.file.size);
        const buffer = Buffer.from(await upload.file.arrayBuffer());
        const fileRecord = await StorageService.uploadFile(tenant, buffer, upload.file.name, {
          mime_type: mimeType,
          uploaded_by_id: currentUser.user_id,
        });
        uploadedFileIds.push(fileRecord.file_id);
        attachments.push({
          fieldKey: upload.fieldKey,
          fileId: fileRecord.file_id,
          fileName: upload.file.name,
          mimeType,
          fileSize: upload.file.size,
        });
      }

      const result = await submitPortalServiceRequest({
        knex: trx,
        tenant,
        definitionId,
        requesterUserId: currentUser.user_id,
        // The requester filed this themselves: no separate submitter.
        submittedByUserId: null,
        clientId,
        contactId: currentUser.contact_id ?? null,
        payload,
        attachments,
        clientSubmissionKey,
        // Execution may hand work to other connections (workflow launch), so it runs after
        // this transaction commits, on the plain tenant connection.
        deferExecution: true,
      });

      // A replayed retry returns the original submission; the files uploaded
      // for this duplicate request were never attached, so remove them.
      if (result.replayed && uploadedFileIds.length > 0) {
        await Promise.allSettled(
          uploadedFileIds.map((fileId) =>
            StorageService.deleteFile(fileId, currentUser.user_id)
          )
        );
      }

      return {
        status: 'recorded' as const,
        recorded: result,
      };
    } catch (error) {
      await Promise.allSettled(
        uploadedFileIds.map((fileId) =>
          StorageService.deleteFile(fileId, currentUser.user_id)
        )
      );

      // The server validates once more against the published schema it just read; if that
      // second pass rejects the submission the requester hears it in their language too,
      // never the English the error message carries for the API and the logs.
      return {
        status: 'error' as const,
        message:
          error instanceof ServiceRequestSubmissionValidationError
            ? await describeSubmissionIssuesForRequester(error.issues)
            : requestServiceSubmitErrorMessage(error),
      };
    }
  });

  if (outcome.status === 'error') {
    redirect(
      buildRequestServiceDefinitionRedirectUrl(definitionId, {
        error: outcome.message,
      })
    );
    return;
  }

  // The submission (and its uploaded files) is committed. Execute it on the plain connection so
  // the workflow engine can see the rows. A failed execution is stored on the submission and the
  // requester still lands on the catalog as before. If execution throws even after the service
  // recorded a failure (it could not write that either), the submission still exists: send the
  // requester to the catalog banner for it, never back to the form, where a retry would
  // look like a fresh submission. The uploaded files stay because the committed submission
  // references them.
  let settled = outcome.recorded;
  let executionThrew = false;
  if (settled.runDeferredExecution) {
    try {
      settled = await settled.runDeferredExecution(knex);
    } catch {
      executionThrew = true;
    }
  }
  // redirect() throws to unwind; keep it outside the try/catch above so it is not swallowed.
  if (executionThrew) {
    redirect(
      buildRequestServiceCatalogRedirectUrl({
        submitted: outcome.recorded.submissionId,
      })
    );
  }
  const submitted = {
    submissionId: settled.submissionId,
    redirectUrl: settled.redirectUrl ?? null,
  };

  // Execution providers that need a post-submit redirect (e.g. license-order
  // → Stripe Checkout) surface an absolute URL; send the customer straight
  // there. Next's redirect() supports absolute/external URLs.
  if (submitted.redirectUrl) {
    redirect(submitted.redirectUrl);
  }

  redirect(
    buildRequestServiceCatalogRedirectUrl({
      submitted: submitted.submissionId,
    })
  );
});
