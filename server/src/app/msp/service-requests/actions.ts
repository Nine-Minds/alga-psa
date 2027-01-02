'use server';

import { revalidatePath } from 'next/cache';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { getAllBoards, getAllPriorities, getTicketStatuses } from '@alga-psa/reference-data/actions';
import { getAllUsersBasic } from '@alga-psa/user-composition/actions';
import type { FieldLookupEntity } from '@alga-psa/ui/form-fields';
import { getTicketCategoriesByBoard } from '@alga-psa/tickets/actions/ticketCategoryActions';
import {
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  addBasicFormFieldToDefinitionDraft,
  archiveServiceRequestDefinitionFromManagement,
  createBlankServiceRequestDefinition,
  deleteServiceRequestDefinitionFromManagement,
  type ServiceRequestDefinitionDeleteResult,
  createServiceRequestDefinitionFromTemplate,
  duplicateServiceRequestDefinition,
  type BasicFormFieldType,

  listServiceRequestDefinitionsForManagement,
  listServiceRequestTemplateOptions,
  removeBasicFormFieldFromDefinitionDraft,
  reorderBasicFormFieldsInDefinitionDraft,
  replaceBasicFormSchemaForDefinitionDraft,
  type BasicFormField,
  type BasicFormSettings,
  unarchiveServiceRequestDefinitionFromManagement,
  getServiceRequestDefinitionEditorData,
  publishServiceRequestDefinitionWithValidation,
  saveServiceRequestDefinitionDraft,
  saveServiceRequestDefinitionAudience,
  searchServiceCatalogForLinking,
  setLinkedServiceForServiceRequestDefinitionDraft,
  updateBasicFormFieldInDefinitionDraft,
  listServiceRequestSubmissionsForDefinition,
  getServiceRequestSubmissionDetailForDefinition,
  getSubmissionPaymentLink,
  serviceRequestSubmissionBelongsToDefinition,
  cancelServiceRequestSubmission,
  deleteServiceRequestSubmission,
  ServiceRequestSubmissionDeleteBlockedError,
  type ServiceRequestPaymentLink,
  type ServiceRequestSubmissionDeleteBlockedReasonCode,
  validateServiceRequestDefinitionForPublish,
  type LinkableServiceOption,
  type ServiceRequestAdminDefinitionSubmissionDetail,
  type ServiceRequestAdminDefinitionSubmissionRow,
  type ServiceRequestDefinitionManagementRow,
  type ServiceRequestPublishValidationResult,
  type ServiceRequestTemplateOption,
  type ServiceRequestDefinitionEditorData,
  NoPublishedAnswerMappingError,
  ServiceRequestDefinitionBusinessError,
  type ServiceRequestDefinitionErrorCode,
  addAnswerMappingRule,
  applyAnswerMapping,
  getServiceRequestAnswerMappingEditorData,
  listApplicationsForSubmission,
  previewAnswerMapping,
  publishAnswerMapping,
  removeAnswerMappingRule,
  removeAnswerMappingRules,
  updateAnswerMappingRule,
  type AnswerMappingPreviewResult,
  type ApplyAnswerMappingResult,
  type MappingApplicationRecord,
  type ServiceRequestAnswerMappingEditorData,
  type ServiceRequestAnswerMappingRuleInput,
} from '../../../lib/service-requests';
import { getAudienceReach } from '../../../lib/service-requests/audienceReach';
import type { PredicateGroup } from '@alga-psa/predicates';
import type { IBoard, IPriority, ITicketCategory, ITicketStatus, IUser } from '@alga-psa/types';

type AuthUser = Parameters<Parameters<typeof withAuth>[0]>[0];

export type ServiceRequestDefinitionActionResult<T = void> =
  | { success: true; data: T }
  | { success: false; code: ServiceRequestDefinitionErrorCode; message: string };

function serviceRequestSuccess<T>(data: T): ServiceRequestDefinitionActionResult<T> {
  return { success: true, data };
}

function mapServiceRequestDefinitionError<T>(error: unknown): ServiceRequestDefinitionActionResult<T> {
  if (error instanceof ServiceRequestDefinitionBusinessError) {
    return { success: false, code: error.code, message: error.message };
  }

  throw error;
}

function getActorId(user: unknown): string | null {
  const candidate = user as { user_id?: string; id?: string } | undefined;
  return candidate?.user_id ?? candidate?.id ?? null;
}

function throwHttpError(status: number, message: string): never {
  const error = new Error(message) as Error & { status?: number };
  error.status = status;
  throw error;
}

async function requireServiceRequestPermission(
  user: AuthUser,
  action: 'create' | 'read' | 'update' | 'delete',
  knex?: Awaited<ReturnType<typeof createTenantKnex>>['knex']
): Promise<void> {
  if ((user as { user_type?: string }).user_type === 'client') {
    throwHttpError(403, 'MSP user required');
  }

  const allowed = await hasPermission(user, 'service', action, knex);
  if (!allowed) {
    throwHttpError(403, `Service permission "${action}" required`);
  }
}

export const listServiceRequestDefinitionsAction = withAuth(async (
  user,
  { tenant }
): Promise<ServiceRequestDefinitionManagementRow[]> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  return listServiceRequestDefinitionsForManagement(knex, tenant);
});

export const listServiceRequestTemplatesAction = withAuth(async (
  user,
  { tenant }
): Promise<
  ServiceRequestTemplateOption[]
> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  return listServiceRequestTemplateOptions(tenant);
});

export const getServiceRequestDefinitionEditorDataAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestDefinitionEditorData | null> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  return getServiceRequestDefinitionEditorData(knex, tenant, definitionId);
});

export interface ServiceRequestTicketRoutingReferenceData {
  boards: IBoard[];
  priorities: IPriority[];
  users: IUser[];
}

export interface ServiceRequestTicketRoutingBoardData {
  statuses: ITicketStatus[];
  categories: ITicketCategory[];
  boardConfig: {
    category_type: 'custom' | 'itil';
    priority_type: 'custom' | 'itil';
  } | null;
}

type ServiceRequestActionError = ActionMessageError | ActionPermissionError;

function isReturnedActionError(value: unknown): value is ServiceRequestActionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export const getServiceRequestTicketRoutingReferenceDataAction = withAuth(async (
  user
): Promise<ServiceRequestTicketRoutingReferenceData> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);

  const [boards, priorities, users] = await Promise.all([
    getAllBoards(true),
    getAllPriorities('ticket'),
    getAllUsersBasic(false, 'internal'),
  ]);

  return {
    boards,
    priorities,
    users,
  };
});

export const getServiceRequestTicketRoutingBoardDataAction = withAuth(async (
  user,
  _ctx,
  boardId: string
): Promise<ServiceRequestTicketRoutingBoardData | ServiceRequestActionError> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);

  if (!boardId || boardId.trim().length === 0) {
    return {
      statuses: [],
      categories: [],
      boardConfig: null,
    };
  }

  const [statuses, boardCategoryData] = await Promise.all([
    getTicketStatuses(boardId),
    getTicketCategoriesByBoard(boardId),
  ]);

  if (isReturnedActionError(boardCategoryData)) {
    return boardCategoryData;
  }

  return {
    statuses,
    categories: boardCategoryData.categories,
    boardConfig: boardCategoryData.boardConfig,
  };
});

export const createBlankServiceRequestDefinitionAction = withAuth(async (
  user,
  { tenant },
  name?: string
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'create', knex);
  return createBlankServiceRequestDefinition({
    knex,
    tenant,
    name,
    createdBy: getActorId(user),
  });
});

export const createServiceRequestDefinitionFromTemplateAction = withAuth(async (
  user,
  { tenant },
  templateProviderKey: string,
  templateId: string
): Promise<ServiceRequestDefinitionActionResult<ServiceRequestDefinitionManagementRow>> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'create', knex);
  try {
    const created = await createServiceRequestDefinitionFromTemplate({
      knex,
      tenant,
      templateProviderKey,
      templateId,
      createdBy: getActorId(user),
    });
    return serviceRequestSuccess(created);
  } catch (error) {
    return mapServiceRequestDefinitionError(error);
  }
});

export const duplicateServiceRequestDefinitionAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestDefinitionActionResult<ServiceRequestDefinitionManagementRow>> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'create', knex);
  try {
    const created = await duplicateServiceRequestDefinition({
      knex,
      tenant,
      sourceDefinitionId: definitionId,
      createdBy: getActorId(user),
    });
    return serviceRequestSuccess(created);
  } catch (error) {
    return mapServiceRequestDefinitionError(error);
  }
});

export const saveServiceRequestDefinitionDraftAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return saveServiceRequestDefinitionDraft({
    knex,
    tenant,
    definitionId,
    updates: {},
    updatedBy: getActorId(user),
  });
});

export const updateServiceRequestExecutionProviderAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  executionProvider: string
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);

  return saveServiceRequestDefinitionDraft({
    knex,
    tenant,
    definitionId,
    updates: {
      execution_provider: executionProvider,
    },
    updatedBy: getActorId(user),
  });
});

export const updateServiceRequestExecutionConfigAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  executionConfig: Record<string, unknown>
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return saveServiceRequestDefinitionDraft({
    knex,
    tenant,
    definitionId,
    updates: {
      execution_config: executionConfig,
    },
    updatedBy: getActorId(user),
  });
});

export const updateServiceRequestBasicsAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  basics: {
    name: string;
    description: string | null;
    icon: string | null;
    categoryId: string | null;
    sortOrder: number;
  }
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return saveServiceRequestDefinitionDraft({
    knex,
    tenant,
    definitionId,
    updates: {
      name: basics.name.trim(),
      description: basics.description,
      icon: basics.icon,
      category_id: basics.categoryId,
      sort_order: basics.sortOrder,
    },
    updatedBy: getActorId(user),
  });
});

export const addServiceRequestFormFieldAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  fieldType: BasicFormFieldType
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return addBasicFormFieldToDefinitionDraft({
    knex,
    tenant,
    definitionId,
    field: {
      type: fieldType,
      label: `New ${fieldType} field`,
      required: false,
      helpText: null,
    },
    updatedBy: getActorId(user),
  });
});

/**
 * The form builder's one save: the whole schema at once. Every edit on the canvas is local
 * until this runs, so arranging a form is no longer one server round trip per keystroke.
 */
export const replaceServiceRequestFormSchemaAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  fields: BasicFormField[],
  settings?: BasicFormSettings
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return replaceBasicFormSchemaForDefinitionDraft({
    knex,
    tenant,
    definitionId,
    fields,
    settings,
    updatedBy: getActorId(user),
  });
});

export const updateServiceRequestFormFieldAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  fieldKey: string,
  updates: {
    label?: string;
    helpText?: string | null;
    required?: boolean;
    defaultValue?: string | boolean | null;
    options?: Array<{ label: string; value: string }>;
    /** Entity only: the scope is derived server-side from the entity and cannot be set by the caller. */
    lookup?: { entity: FieldLookupEntity };
  }
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return updateBasicFormFieldInDefinitionDraft({
    knex,
    tenant,
    definitionId,
    fieldKey,
    updates,
    updatedBy: getActorId(user),
  });
});

export const removeServiceRequestFormFieldAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  fieldKey: string
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return removeBasicFormFieldFromDefinitionDraft({
    knex,
    tenant,
    definitionId,
    fieldKey,
    updatedBy: getActorId(user),
  });
});

export const reorderServiceRequestFormFieldsAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  orderedFieldKeys: string[]
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return reorderBasicFormFieldsInDefinitionDraft({
    knex,
    tenant,
    definitionId,
    orderedFieldKeys,
    updatedBy: getActorId(user),
  });
});

export const updateServiceRequestFormBehaviorProviderAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  formBehaviorProvider: string
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return saveServiceRequestDefinitionDraft({
    knex,
    tenant,
    definitionId,
    updates: {
      form_behavior_provider: formBehaviorProvider,
    },
    updatedBy: getActorId(user),
  });
});

export const updateServiceRequestFormBehaviorConfigAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  formBehaviorConfig: Record<string, unknown>
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return saveServiceRequestDefinitionDraft({
    knex,
    tenant,
    definitionId,
    updates: {
      form_behavior_config: formBehaviorConfig,
    },
    updatedBy: getActorId(user),
  });
});

export const updateServiceRequestVisibilityProviderAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  visibilityProvider: string
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return saveServiceRequestDefinitionDraft({
    knex,
    tenant,
    definitionId,
    updates: {
      visibility_provider: visibilityProvider,
    },
    updatedBy: getActorId(user),
  });
});

export const updateServiceRequestVisibilityConfigAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  visibilityConfig: Record<string, unknown>
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return saveServiceRequestDefinitionDraft({
    knex,
    tenant,
    definitionId,
    updates: {
      visibility_config: visibilityConfig,
    },
    updatedBy: getActorId(user),
  });
});

export const updateServiceRequestAudienceAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  audience: PredicateGroup
): Promise<ServiceRequestDefinitionActionResult> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  try {
    await saveServiceRequestDefinitionAudience({
      knex,
      tenant,
      definitionId,
      updatedBy: getActorId(user),
      audience,
    });
  } catch (error) {
    return mapServiceRequestDefinitionError(error);
  }
  // Audience is a live access policy; make the portal catalog/detail re-render with it.
  revalidatePath('/client-portal/request-services');
  return serviceRequestSuccess(undefined);
});

export const getServiceRequestAudienceOptionsAction = withAuth(async (user, { tenant }) => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  const db = tenantDb(knex, tenant);
  const [groups, tags] = await Promise.all([
    db.table('client_portal_visibility_groups').select('group_id', 'client_id', 'name'),
    db.table('tag_definitions').whereIn('tagged_type', ['client', 'contact']).select('tag_id', 'tagged_type', 'tag_text', 'background_color', 'text_color'),
  ]);
  return { groups: groups as Array<{group_id: string; client_id: string; name: string}>, tags: tags as Array<{tag_id: string; tagged_type: 'client' | 'contact'; tag_text: string; background_color: string | null; text_color: string | null}> };
});

export const getServiceRequestAudienceReachAction = withAuth(async (user, { tenant }, audience: PredicateGroup) => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  return getAudienceReach(knex, tenant, audience);
});

export const validateServiceRequestDefinitionForPublishAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestPublishValidationResult> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return validateServiceRequestDefinitionForPublish(knex, tenant, definitionId);
});

export const publishServiceRequestDefinitionAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
) => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return publishServiceRequestDefinitionWithValidation({
    knex,
    tenant,
    definitionId,
    publishedBy: getActorId(user),
  });
});

export const searchLinkedServicesForDefinitionAction = withAuth(async (
  user,
  { tenant },
  query: string
): Promise<LinkableServiceOption[]> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  return searchServiceCatalogForLinking(knex, tenant, query);
});

export const setLinkedServiceForDefinitionAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  linkedServiceId: string | null
): Promise<ServiceRequestDefinitionManagementRow> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  return setLinkedServiceForServiceRequestDefinitionDraft({
    knex,
    tenant,
    definitionId,
    linkedServiceId,
    updatedBy: getActorId(user),
  });
});

export const listServiceRequestDefinitionSubmissionsAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestAdminDefinitionSubmissionRow[]> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  return listServiceRequestSubmissionsForDefinition(knex, tenant, definitionId);
});

export const getServiceRequestDefinitionSubmissionDetailAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  submissionId: string
): Promise<ServiceRequestAdminDefinitionSubmissionDetail | null> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  return getServiceRequestSubmissionDetailForDefinition(knex, tenant, definitionId, submissionId);
});

export const getServiceRequestSubmissionPaymentLinkAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  submissionId: string
): Promise<ServiceRequestPaymentLink | null> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  await requireSubmissionOfDefinition(knex, tenant, definitionId, submissionId);
  return getSubmissionPaymentLink({ knex, tenant, submissionId });
});

/**
 * Both submission lifecycle actions take the definition the editor is showing as well as the
 * submission id, and resolve the pair: a submission id from another definition (or another
 * tenant) is "not found", never cancelled or deleted through the form it does not belong to.
 */
async function requireSubmissionOfDefinition(
  knex: Awaited<ReturnType<typeof createTenantKnex>>['knex'],
  tenant: string,
  definitionId: string,
  submissionId: string
): Promise<void> {
  const belongs = await serviceRequestSubmissionBelongsToDefinition(
    knex,
    tenant,
    definitionId,
    submissionId
  );
  if (!belongs) {
    throwHttpError(404, 'Service request submission not found');
  }
}

export const cancelServiceRequestDefinitionSubmissionAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  submissionId: string
): Promise<boolean> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  await requireSubmissionOfDefinition(knex, tenant, definitionId, submissionId);
  return cancelServiceRequestSubmission({
    knex,
    tenant,
    submissionId,
    cancelledBy: getActorId(user),
  });
});

export interface ServiceRequestSubmissionDeleteActionResult {
  deleted: boolean;
  /**
   * Why the submission stayed: the provider that executed it refuses to lose the row (a
   * payment still to be matched, an issued license). Absent when the row was simply gone.
   * `blockedReasonCode` is what the editor translates; `blockedReason` is the English
   * fallback it only falls back to for a code it has no message for.
   */
  blockedReasonCode?: ServiceRequestSubmissionDeleteBlockedReasonCode;
  blockedReason?: string;
}

export const deleteServiceRequestDefinitionSubmissionAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  submissionId: string
): Promise<ServiceRequestSubmissionDeleteActionResult> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'delete', knex);
  await requireSubmissionOfDefinition(knex, tenant, definitionId, submissionId);
  let deleted: boolean;
  try {
    deleted = await deleteServiceRequestSubmission({
      knex,
      tenant,
      submissionId,
      deletedBy: getActorId(user) ?? undefined,
    });
  } catch (error) {
    if (error instanceof ServiceRequestSubmissionDeleteBlockedError) {
      // An expected refusal, not a failure: the reason travels in the result so the editor
      // can tell the user why in their own language (a thrown message is redacted in
      // production, and the provider's prose is English only).
      return { deleted: false, blockedReasonCode: error.reasonCode, blockedReason: error.reason };
    }
    throw error;
  }
  if (deleted) {
    revalidatePath('/msp/service-requests');
  }
  return { deleted };
});

export const archiveServiceRequestDefinitionAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestDefinitionActionResult> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'delete', knex);
  try {
    await archiveServiceRequestDefinitionFromManagement(knex, tenant, definitionId, getActorId(user));
    return serviceRequestSuccess(undefined);
  } catch (error) {
    return mapServiceRequestDefinitionError(error);
  }
});

export const deleteServiceRequestDefinitionAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestDefinitionDeleteResult> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'delete', knex);
  const result = await deleteServiceRequestDefinitionFromManagement(knex, tenant, definitionId, getActorId(user));
  if (result.deleted) {
    revalidatePath('/msp/service-requests');
  }
  return result;
});

export const unarchiveServiceRequestDefinitionAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestDefinitionActionResult> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  try {
    await unarchiveServiceRequestDefinitionFromManagement(knex, tenant, definitionId, getActorId(user));
    return serviceRequestSuccess(undefined);
  } catch (error) {
    return mapServiceRequestDefinitionError(error);
  }
});

// ---------------------------------------------------------------------------
// Questionnaire answer → account/asset mapping
// (docs/plans/2026-09-20-questionnaire-answer-mapping-plan.md §6.1, §8)
//
// Configuring mappings is gated exactly like the definition editor (service
// resource). Applying additionally enforces the destination write permission
// per field inside the engine (client:update / asset:update).
// ---------------------------------------------------------------------------

export const getServiceRequestAnswerMappingEditorDataAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestAnswerMappingEditorData> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  return getServiceRequestAnswerMappingEditorData(knex, tenant, definitionId);
});

export const addServiceRequestAnswerMappingRuleAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  rule: ServiceRequestAnswerMappingRuleInput
): Promise<ServiceRequestAnswerMappingEditorData> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  await addAnswerMappingRule({ knex, tenant, definitionId, rule, updatedBy: getActorId(user) });
  return getServiceRequestAnswerMappingEditorData(knex, tenant, definitionId);
});

export const updateServiceRequestAnswerMappingRuleAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  ruleId: string,
  rule: ServiceRequestAnswerMappingRuleInput
): Promise<ServiceRequestAnswerMappingEditorData> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  await updateAnswerMappingRule({ knex, tenant, definitionId, ruleId, rule, updatedBy: getActorId(user) });
  return getServiceRequestAnswerMappingEditorData(knex, tenant, definitionId);
});

export const removeServiceRequestAnswerMappingRuleAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  ruleId: string
): Promise<ServiceRequestAnswerMappingEditorData> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  await removeAnswerMappingRule({ knex, tenant, definitionId, ruleId, updatedBy: getActorId(user) });
  return getServiceRequestAnswerMappingEditorData(knex, tenant, definitionId);
});

export const removeServiceRequestAnswerMappingRulesAction = withAuth(async (
  user,
  { tenant },
  definitionId: string,
  ruleIds: string[]
): Promise<ServiceRequestAnswerMappingEditorData> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  await removeAnswerMappingRules({ knex, tenant, definitionId, ruleIds, updatedBy: getActorId(user) });
  return getServiceRequestAnswerMappingEditorData(knex, tenant, definitionId);
});

export const publishServiceRequestAnswerMappingAction = withAuth(async (
  user,
  { tenant },
  definitionId: string
): Promise<ServiceRequestAnswerMappingEditorData> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  await publishAnswerMapping({ knex, tenant, definitionId, publishedBy: getActorId(user) });
  return getServiceRequestAnswerMappingEditorData(knex, tenant, definitionId);
});

function requireActorId(user: AuthUser): string {
  const actorId = getActorId(user);
  if (!actorId) {
    throwHttpError(401, 'Authenticated user required');
  }
  return actorId;
}

// Production builds redact thrown messages, so the expected "nothing published"
// state travels as a result code instead of an error.
export type ServiceRequestAnswerMappingRunResult<T> =
  | { success: true; data: T }
  | { success: false; code: 'NO_PUBLISHED_MAPPING' };

async function runAnswerMapping<T>(run: () => Promise<T>): Promise<ServiceRequestAnswerMappingRunResult<T>> {
  try {
    return { success: true, data: await run() };
  } catch (error) {
    if (error instanceof NoPublishedAnswerMappingError) {
      return { success: false, code: 'NO_PUBLISHED_MAPPING' };
    }
    throw error;
  }
}

/**
 * Dry run: resolves targets, coerces/validates, and computes before→after for
 * every rule without writing. Runs against the published mapping version by
 * default, or an explicit version id.
 */
export const previewServiceRequestAnswerMappingAction = withAuth(async (
  user,
  { tenant },
  submissionId: string,
  mappingVersionId?: string | null
): Promise<ServiceRequestAnswerMappingRunResult<AnswerMappingPreviewResult>> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  const actorUserId = requireActorId(user);
  return runAnswerMapping(() => previewAnswerMapping({
    knex,
    tenant,
    submissionId,
    mappingVersionId: mappingVersionId ?? null,
    actorUserId,
    actorUser: user as IUser,
  }));
});

export const applyServiceRequestAnswerMappingAction = withAuth(async (
  user,
  { tenant },
  submissionId: string,
  mappingVersionId?: string | null
): Promise<ServiceRequestAnswerMappingRunResult<ApplyAnswerMappingResult>> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'update', knex);
  const actorUserId = requireActorId(user);
  return runAnswerMapping(() => applyAnswerMapping({
    knex,
    tenant,
    submissionId,
    mappingVersionId: mappingVersionId ?? null,
    actorUserId,
    actorUser: user as IUser,
  }));
});

export const listServiceRequestSubmissionMappingApplicationsAction = withAuth(async (
  user,
  { tenant },
  submissionId: string
): Promise<MappingApplicationRecord[]> => {
  const { knex } = await createTenantKnex();
  await requireServiceRequestPermission(user, 'read', knex);
  return listApplicationsForSubmission(knex, tenant, submissionId);
});
