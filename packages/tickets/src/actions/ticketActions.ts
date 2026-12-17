'use server';

import { resolveMeetingDocumentBrowserActor } from '@alga-psa/auth/lib/meetingDocumentActor';
import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import { dropTicketTeamOnUnassignment, applyTicketTeamColumnChange } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { assertImplicitTeamAssignmentUnlocked } from '@alga-psa/shared/lib/tickets/assertImplicitTeamAssignmentUnlocked';
import { assertTicketCreateAllowed, assertTicketUpdateAllowed } from '../lib/ticketCreateAuthorization';
import { assertContactGroupBelongsToClient, getContactGroupMemberCounts } from '@alga-psa/shared/models/contactGroups';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { projectTicketWatchListForCaller } from '../lib/watchListProjection';
import { assertAssigneesInActorProjection } from '@alga-psa/authorization/recordCreateAuthorization';
import { assertHumanWorkAssignee } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import {
  assertActorMayAssign,
  resolveSeatAssigneeAudience,
  restrictToSeatAudience,
} from '@alga-psa/shared/lib/humanWork/seatAssigneeAudience';
import {
  isClientUserType,
  isMspPrincipalUserType,
  type AllowlistedUserField,
} from '@alga-psa/types';
import { buildTicketCommentAddedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { ticketUpdateStamp } from '@shared/lib/tickets/ticketUpdateStamp';
import { projectResponseUsers, sanitizeResponseUsers } from '../lib/responseUsers';
import type { ContactVisibilityContext } from '../lib/clientPortalVisibility';
import { type NativeCommentAudience } from '@alga-psa/shared/lib/commentAudience';
import { persistCommentPublication } from '@alga-psa/shared/lib/ticketCommentAttachments';

import { reconcileCommentAttachments } from '@shared/lib/ticketCommentAttachments';
import {
  prepareCommentEmailRecipients,
  type CommentEmailRecipientsInput,
} from '@shared/lib/tickets/commentEmailRecipients';
import type {
  ITicket,
  ITicketListItem,
  ITicketListFilters,
  IAgentSchedule,
  ITicketResource,
  IUser,
  IUserWithRoles,
  IContactGroup,
  IContactGroupMember,
  TicketResponseState,
  TicketTemplateDraftFromTicket,
} from '@alga-psa/types';
import { TICKET_ORIGINS } from '@alga-psa/types';
import { parseTicketCreateExtras } from '../lib/ticketCreateExtras';
import { mergeTicketWatchListRecipients, type TicketWatchListRecipientInput } from '@alga-psa/shared/lib/tickets/watchList';
import Ticket from '../models/ticket';
import { safeRevalidatePath as revalidatePath } from '../lib/safeRevalidate';
import { getTicketAttributes } from '@alga-psa/auth/actions/policyActions';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb, withTransaction, registerAfterCommit } from '@alga-psa/db';
import { recordTicketAssigneeChange, releaseSeatTicketOnMove } from '@alga-psa/db';
import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { deleteTicketChildRecords } from '../lib/deleteTicketChildRecords';
import { bulkApplyTagsToEntities } from '@alga-psa/tags/actions/tagActions';
import { createTagsForEntityWithTransaction, findTagsByEntityIds } from '@alga-psa/tags/actions/tagActions';
import TagMapping from '@alga-psa/tags/models/tagMapping';
import { assignTeamToTicket, removeTeamFromTicket } from './teamAssignmentActions';
import type { DeletionValidationResult } from '@alga-psa/types';
import {
  ticketSchema,
  ticketUpdateSchema,
  ticketAttributesQuerySchema,
  ticketListItemSchema,
  ticketListFiltersSchema
} from '../schemas/ticket.schema';
import { resolveTicketTagIdsByText, compileTicketTagIdsFilter } from '../lib/ticketTagFilter';
import { z } from 'zod';
import { validateData } from '@alga-psa/validation';
import { publishEvent, publishWorkflowEvent, publishStoredWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  TicketCreatedEvent,
  TicketUpdatedEvent,
  TicketClosedEvent,
  TicketResponseStateChangedEvent
} from '@alga-psa/event-bus/events';

import { ticketStatusClockPatch } from '@alga-psa/shared/lib/ticketStatusClock';
import {
  findPriorityBoardTypeProblem,
  PriorityBoardTypeError,
  resolveTicketPriorityFieldsOrThrow,
  prepareTicketFieldPatchOrThrow,
} from '../lib/ticketFieldReferences';
import { associateCreatedTicketDescriptionImages } from '@alga-psa/shared/lib/taskDescriptionUploadSession';
import { TicketModel, CreateTicketInput } from '@alga-psa/shared/models/ticketModel';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { resolveAssetBillingProfileIdForClient } from '@alga-psa/shared/models/assetBillingProfileModel';
import {
  assetIdForBillingProfileInheritance,
  dedupeTicketAssetIds,
} from '@alga-psa/shared/models/ticketAssetLinkModel';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import { TicketModelEventPublisher } from '@alga-psa/shared/services/tickets/ticketModelEventPublisher';
import { createTicketWithSideEffects } from '@alga-psa/shared/services/tickets/createTicketWithSideEffects';
import { TicketModelAnalyticsTracker } from '../lib/adapters/TicketModelAnalyticsTracker';
import { enforceTicketCloseRules, TicketCloseValidationError, type CloseRuleFailure } from '../lib/validateTicketClosure';
import { prepareTicketResourceReassignment } from '@alga-psa/db/reassignTicketResources';
import { applyMatchingChecklistTemplates } from '@alga-psa/shared/lib/ticketChecklists';
import { localizeActionError, withAuth } from '@alga-psa/auth';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  type AuthorizationRecord,
  type AuthorizationSubject,
} from '@alga-psa/authorization/kernel';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { createAssetReadContext, isAssetReadAllowed, type AssetAuthUser } from '@alga-psa/authorization/assetReadAuthorization';
import { publishTicketTransitionsAfterCommit } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import {
  buildTicketAssignedPayload,
  buildTicketClosedPayload,
  buildTicketResponseStateChangedPayload,
  buildTicketUpdatedPayload,
} from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { buildTicketCommunicationWorkflowEvents, publishTicketCommunicationWorkflowEvent } from '../lib/workflowTicketCommunicationEvents';
import { validateDuplicateTitle } from '../lib/duplicateTitle';
import { applyCreatedFromTemplateEffects } from '@alga-psa/shared/services/tickets/createTicketWithSideEffects';
import { getTicketOrigin, type ResolvedTicketOrigin } from '../lib/ticketOrigin';
import type { TicketWorkflowBlueprint } from '@alga-psa/shared/workflow/runtime/designer/draftFromTicket';
import {
  countDuplicableCustomFields,
  pickDuplicableAttributes,
  duplicateCreateInputPatch,
  recordDuplicateCopy,
  type TicketDuplicateSource,
} from '../lib/ticketDuplicate';
import {
  descriptionHasInlineImages,
  ticketToTemplateDraft,
} from '../lib/ticketTemplates';
import {
  loadTemplateForInstantiation,
  templateTicketProvenance,
  type TemplateForInstantiation,
} from '../lib/instantiateTicketTemplate';
import { asJsonColumn } from '../lib/recurring/jsonColumn';
import { getClientContactVisibilityContext } from '../lib/clientPortalVisibility.server';
import { extractActiveWatcherContactIds } from '@alga-psa/authorization/portal/visibility';
import {
  addTicketCommentInTransaction,
  updateTicketWithCache,
  updateTicketInTransaction,
  type UpdateTicketInTransactionOptions,
} from './optimizedTicketActions';
import { createTicketRichTextParagraph } from '../lib/ticketRichText';
import { assertAllowedTicketUpdateOptions } from '../lib/ticketUpdateAuthorization';
import { revertBundlePropagationForChild } from './ticketBundleUtils';
import {
  parseTicketStatusFilterValue,
  shouldApplyOpenOnlyStatusFilter,
} from '../lib/ticketStatusFilter';
import { ticketActionErrorFrom, type TicketActionError } from './ticketActionErrors';
import { authorizeTicketRecordAccess, authorizeTicketRecordAccessConcealed } from '../lib/ticketRecordAuthorization';
import { addTicketResourceCore, publishTicketResourceEvent } from '@alga-psa/shared/services/tickets/ticketResourceCore';
import { assertBoardAcceptsTickets } from './ticketBoardGuards';
import { getSlaCancellationHook, registerSlaCancellationHook } from '../lib/slaIntegrationHooks';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
// SLA cancellation is injected by the composition layer to avoid tickets→sla cross-package
// violation. The hook is held on `globalThis` (see `lib/slaIntegrationHooks`): this module is
// bundled separately for startup code and for server actions, so a module variable registered in
// one would be invisible in the other (F122).
export async function registerSlaCancellation(fn: (tenantId: string, ticketId: string) => Promise<void>): Promise<void> {
  registerSlaCancellationHook(fn);
}

// Reported as a bare string rather than returned as a payload, so withAuth's
// boundary never sees the messageKey. Localize before flattening.
async function ticketBulkFailureMessage(error: unknown, fallback: string): Promise<string> {
  // A bulk step can rethrow the field error an inner action already returned (a refused priority
  // or category), so an action-error shape is reported as itself rather than as the fallback.
  const expected = isTicketActionError(error) ? error : ticketActionErrorFrom(error);
  if (expected) {
    const candidate = (await localizeActionError(expected)) as unknown as {
      actionError?: unknown;
      permissionError?: unknown;
    };
    return typeof candidate.actionError === 'string'
      ? candidate.actionError
      : String(candidate.permissionError ?? fallback);
  }

  return fallback;
}

function isTicketActionError(value: unknown): value is TicketActionError {
  const candidate = value as Record<string, unknown>;
  return (
    typeof value === 'object' &&
    value !== null &&
    (
      typeof candidate.actionError === 'string' ||
      typeof candidate.permissionError === 'string'
    )
  );
}

function ticketBulkFailuresForAll(ticketIds: string[], message: string): Array<{ ticketId: string; message: string }> {
  return ticketIds.map((ticketId) => ({ ticketId, message }));
}

export type TicketNotificationSuppressionOptions = Pick<
  UpdateTicketInTransactionOptions,
  'suppressContactNotifications' | 'suppressInternalNotifications'
>;

export type TicketBulkStatusOptions = TicketNotificationSuppressionOptions & {
  /**
   * Sync-mode bundle master boundary changes require an explicit choice:
   * true propagates to affected children, false changes masters only.
   */
  propagateToChildren?: boolean;
  /**
   * Plain-text resolution recorded on every ticket the bulk change closes.
   * Ignored when the target status does not close.
   */
  resolutionComment?: {
    text: string;
    isInternal?: boolean;
  };
};

const TICKET_NOTIFICATION_OPTION_KEYS = ['suppressContactNotifications', 'suppressInternalNotifications'] as const;
const TICKET_BULK_STATUS_OPTION_KEYS = [
  ...TICKET_NOTIFICATION_OPTION_KEYS,
  'propagateToChildren',
  'resolutionComment',
] as const;

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table) as Knex.QueryBuilder;
}

function captureAnalytics(_event: string, _properties?: Record<string, any>, _userId?: string): void {
  // Intentionally no-op: avoid pulling analytics (and its tenancy/client-portal deps) into tickets.
}

function toTicketAuthorizationRecord(
  ticket: Partial<ITicket>
): AuthorizationRecord {
  // Only the primary assignee grants ticket read authorization. Do not trust
  // `ticket_resources.additional_user_id` as an authorization assignment because
  // time-entry workflows can create those rows without ticket row-level access.
  const assignees = new Set<string>();
  if (ticket.assigned_to) assignees.add(ticket.assigned_to);
  return {
    id: ticket.ticket_id ?? null,
    ownerUserId: ticket.entered_by ?? null,
    assignedUserIds: Array.from(assignees),
    clientId: ticket.client_id ?? null,
    boardId: ticket.board_id ?? null,
    contactId: ticket.contact_name_id ?? null,
    // `undefined` (column not selected) can never satisfy a profile grant.
    billingProfileId: ticket.billing_profile_id,
    watcherContactIds: extractActiveWatcherContactIds(ticket.attributes),
    teamIds: ticket.assigned_team_id ? [ticket.assigned_team_id] : [],
  };
}

async function resolveClientVisibility(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles
): Promise<ContactVisibilityContext | null | undefined> {
  if (isMspPrincipalUserType(user.user_type)) return undefined;
  if (!user.contact_id) return null;
  try {
    return await getClientContactVisibilityContext(trx, tenant, user.contact_id);
  } catch {
    // A failed resolution is distinct from an internal user: deny all.
    return null;
  }
}

/**
 * Row-level read authorization for one ticket row: client-user ownership check
 * plus the authorization kernel (builtin + bundle narrowing, contact visibility).
 * Returns false when the caller may not read the ticket; the caller decides the
 * error. Used by getTicketById and the duplicate-ticket paths.
 */
// LEVERAGE: pattern ticket-read-authorization — kernel construction duplicated with optimizedTicketActions.ts createTicketAuthorizationContext; extraction blocked by source-text contract tests pinning helpers in optimizedTicketActions.ts
async function authorizeTicketRead(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  ticket: Partial<ITicket>
): Promise<boolean> {
  return (await decideTicketRead(trx, tenant, user, ticket)).allowed;
}

/** The read decision with the fields it redacts, for reads that return the ticket itself. */
async function decideTicketRead(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  ticket: Partial<ITicket>
): Promise<{ allowed: boolean; redactedFields: string[] }> {
  const requestCache = new RequestLocalAuthorizationCache();
  const authorizationSubject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
  const contactVisibility = await resolveClientVisibility(trx, tenant, user);
  const selectedBoardIds = contactVisibility === null ? [] : contactVisibility?.visibleBoardIds ?? undefined;
  const relationshipRules =
    contactVisibility === undefined ? [] : [{ template: 'contact_visibility' as const }];
  const authorizationKernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      relationshipRules,
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: async (input) => {
        try {
          return await resolveBundleNarrowingRulesForEvaluation(trx, input);
        } catch {
          return [];
        }
      },
    }),
    rbacEvaluator: async () => true,
  });

  if (user.user_type === 'client' && user.clientId) {
    if (ticket.client_id !== user.clientId) {
      return { allowed: false, redactedFields: [] };
    }
  }

  const authorizationDecision = await authorizationKernel.authorizeResource({
    subject: authorizationSubject,
    resource: {
      type: 'ticket',
      action: 'read',
      id: ticket.ticket_id,
    },
    record: toTicketAuthorizationRecord(ticket),
    selectedBoardIds,
    contactVisibility,
    requestCache,
    knex: trx,
  });

  return { allowed: authorizationDecision.allowed, redactedFields: authorizationDecision.redactedFields ?? [] };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Loads the ticket row a duplicate is cloned from and enforces row-level read
 * authorization: a user who cannot read a ticket cannot clone it. A missing,
 * malformed or other-tenant id all surface as "Source ticket not found".
 */
async function loadAuthorizedDuplicateSourceRow(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  sourceTicketId: string
): Promise<ITicket & { ticket_id: string }> {
  const source = UUID_PATTERN.test(sourceTicketId)
    ? await tenantScopedTable(trx, 'tickets', tenant).where({ ticket_id: sourceTicketId }).first()
    : undefined;
  if (!source) {
    throw new Error('Source ticket not found');
  }
  if (!await authorizeTicketRead(trx, tenant, user, source)) {
    throw new Error('Permission denied: Cannot view ticket');
  }
  return source as ITicket & { ticket_id: string };
}

/**
 * The tag and checklist loads shared by the "copy from a ticket" readers
 * (`loadTicketCloneSource` and `getTicketTemplateDraftFromTicket`). Callers have already
 * authorized the source row.
 */
async function loadTicketCopySources(trx: Knex.Transaction, tenant: string, ticketId: string) {
  const [tagRows, checklistRows] = await Promise.all([
    TagMapping.getByEntity(trx, tenant, ticketId, 'ticket'),
    tenantScopedTable(trx, 'ticket_checklist_items', tenant)
      .where({ ticket_id: ticketId })
      .orderBy('order_number', 'asc')
      .orderBy('created_at', 'asc')
      .select('item_name', 'description', 'is_required', 'template_id'),
  ]);
  return { tagRows, checklistRows };
}

// Helper function to safely convert dates
function convertDates<T extends { entered_at?: Date | string | null, updated_at?: Date | string | null, closed_at?: Date | string | null, due_date?: Date | string | null }>(record: T): T {
  return {
    ...record,
    entered_at: record.entered_at instanceof Date ? record.entered_at.toISOString() : record.entered_at,
    updated_at: record.updated_at instanceof Date ? record.updated_at.toISOString() : record.updated_at,
    closed_at: record.closed_at instanceof Date ? record.closed_at.toISOString() : record.closed_at,
    due_date: record.due_date instanceof Date ? record.due_date.toISOString() : record.due_date,
  };
}

// Helper function to publish response state change events
async function publishResponseStateChangedEvent(
  tenantId: string,
  ticketId: string,
  userId: string | null,
  previousState: TicketResponseState,
  newState: TicketResponseState,
  trigger: 'comment' | 'manual' | 'close'
) {
  // Only publish if there's an actual change
  if (previousState === newState) {
    return;
  }

  try {
    await publishWorkflowEvent({
      eventType: 'TICKET_RESPONSE_STATE_CHANGED',
      payload: buildTicketResponseStateChangedPayload({
        ticketId,
        userId,
        previousState,
        newState,
        trigger,
      }),
      ctx: {
        tenantId,
        occurredAt: new Date().toISOString(),
        actor: userId ? { actorType: 'USER', actorUserId: userId } : { actorType: 'SYSTEM' },
      },
    });
    console.log(`[publishResponseStateChangedEvent] Published event: ${previousState} -> ${newState} (trigger: ${trigger})`);
  } catch (error) {
    console.error(`[publishResponseStateChangedEvent] Failed to publish event:`, error);
    // Don't throw - allow the operation to succeed even if event publishing fails
  }
}
/**
 * Links assets to a freshly created ticket, one `asset_associations` row each, inside the caller's
 * transaction. Ids are deduplicated; every asset must exist in the tenant (and, when `clientId` is
 * given, belong to that client), otherwise this throws and the caller's create rolls back.
 * LEVERAGE: pattern ticket-asset-association-insert — assetActions.createAssetAssociation inserts the same row for an existing ticket
 */
async function linkAssetsToNewTicket(
  trx: Knex.Transaction,
  tenant: string,
  params: { ticketId: string; assetIds: string[]; userId: string; clientId?: string }
): Promise<void> {
  const assetIds = Array.from(new Set(params.assetIds.filter(Boolean)));
  if (assetIds.length === 0) return;

  const rows = await tenantScopedTable(trx, 'assets', tenant)
    .whereIn('asset_id', assetIds)
    .select('asset_id', 'client_id');
  const byId = new Map<string, { client_id: string | null }>(rows.map((row: any) => [row.asset_id, row]));
  for (const assetId of assetIds) {
    const row = byId.get(assetId);
    if (!row) {
      throw new Error(`Invalid asset: ${assetId} was not found`);
    }
    if (params.clientId && row.client_id !== params.clientId) {
      throw new Error(`Invalid asset: ${assetId} does not belong to the selected client`);
    }
  }

  const createdAt = new Date().toISOString();
  await tenantScopedTable(trx, 'asset_associations', tenant).insert(
    assetIds.map((assetId) => ({
      tenant,
      asset_id: assetId,
      entity_id: params.ticketId,
      entity_type: 'ticket',
      relationship_type: 'affected',
      created_by: params.userId,
      created_at: createdAt,
    }))
  );
}

interface CreateTicketFromAssetData {
    title: string;
    description: string;
    priority_id: string;
    status_id: string;
    board_id: string;
    asset_id: string;
    client_id: string;
}

export const createTicketFromAsset = withAuth(async (user, { tenant }, data: CreateTicketFromAssetData): Promise<ITicket | TicketActionError> => {
    try {
        const {knex: db} = await createTenantKnex();

        const result = await withTransaction(db, async (trx) => {
            // Server-specific: Check permissions
            if (!await hasPermission(user, 'ticket', 'create', trx)) {
                throw new Error('Permission denied: Cannot create ticket');
            }

            const assetPriorityProblem = await findPriorityBoardTypeProblem(trx, tenant, data.board_id, data.priority_id);
            if (assetPriorityProblem) throw new PriorityBoardTypeError(assetPriorityProblem);

            // Server-specific: Create adapters for dependency injection.
            // Passing trx defers event publishing until the commit.
            const eventPublisher = new TicketModelEventPublisher(trx);
            const analyticsTracker = new TicketModelAnalyticsTracker();

            await assertTicketCreateAllowed(trx, tenant, user, {
              client_id: data.client_id,
              board_id: data.board_id,
              entered_by: user.user_id,
            });

            // The asset the ticket is created from must be one the creator may read: for a seat technician that is
            // their own client's, and anything else answers as missing. Without a restricting rule this allows.
            const sourceAsset = await tenantScopedTable(trx, 'assets', tenant)
              .where({ asset_id: data.asset_id })
              .first('asset_id', 'client_id');
            if (!sourceAsset || !await isAssetReadAllowed(
              trx, tenant, await createAssetReadContext(trx, tenant, user as AssetAuthUser), sourceAsset,
            )) {
              throw new Error(`Invalid asset: ${data.asset_id} was not found`);
            }

            // Use shared TicketModel for asset ticket creation
            const ticketResult = await TicketModel.createTicketFromAsset(
                data,
                user.user_id,
                tenant,
                trx,
                eventPublisher,
                analyticsTracker
            );

            // Server-specific: Create the asset association
            await linkAssetsToNewTicket(trx, tenant, {
              ticketId: ticketResult.ticket_id,
              assetIds: [data.asset_id],
              userId: user.user_id,
            });

            // Server-specific: Get full ticket data for return
            const fullTicket = await tenantScopedTable(trx, 'tickets', tenant)
                .where({ ticket_id: ticketResult.ticket_id })
                .first();

            if (!fullTicket) {
                throw new Error('Created ticket could not be reloaded after insert.');
            }

            // TICKET_SLA_STAGE_ENTERED belongs to the moment the SLA starts: the ticket has no
            // policy and no due time yet here, and the TICKET_CREATED subscriber publishes it
            // with the ones it stamps (F129).

            return convertDates(fullTicket);
        });

        // Server-specific: Revalidate cache paths
        revalidatePath('/msp/tickets');
        revalidatePath('/msp/assets');

        return result;
    } catch (error) {
        const expected = ticketActionErrorFrom(error);
        if (expected) {
            return expected;
        }
        console.error('Error creating ticket from asset:', error);
        throw error;
    }
});


export const addTicket = withAuth(async (user, { tenant }, data: FormData): Promise<ITicket | TicketActionError | undefined> => {
  try {
    const {knex: db} = await createTenantKnex();

    return await withTransaction(db, async (trx) => {
      // Server-specific: Check permissions
      if (!await hasPermission(user, 'ticket', 'create', trx)) {
        throw new Error('Permission denied: Cannot create ticket');
      }

      // Server-specific: Parse FormData
      const contact_name_id = data.get('contact_name_id');
      const contact_group_id = data.get('contact_group_id');
      const category_id = data.get('category_id');
      const subcategory_id = data.get('subcategory_id');
      const description = data.get('description');
      const location_id = data.get('location_id');
      const billing_profile_id = data.get('billing_profile_id');
      const asset_id = data.get('asset_id');
      const due_date = data.get('due_date');

      // Optional create extras (linked assets, watchers). Parsed and validated before anything is
      // written; both are optional so callers that send none behave as before.
      const extras = parseTicketCreateExtras(data);
      const hasCreateExtras = extras.assetIds.length > 0 || extras.watcherIds.length > 0 || extras.additionalAgentIds.length > 0;
      if (hasCreateExtras) {
        if (user.user_type !== 'internal') {
          throw new Error('Permission denied: operation not available in client portal');
        }
        if (extras.assetIds.length > 0 && !await hasPermission(user, 'asset', 'update', trx)) {
          throw new Error('Permission denied: Cannot link assets to tickets');
        }
      }
      // The asset the dialog was opened from leads the picked ones, so it is
      // also the one whose billing profile the ticket inherits below.
      const linkedAssetIds = dedupeTicketAssetIds([
        typeof asset_id === 'string' ? asset_id : '',
        ...extras.assetIds,
      ]);

      // Duplicate-ticket fields. The client only names the source; the hidden
      // carry-over (custom fields, checklist) is copied below from the source
      // row inside this transaction, never round-tripped through the client.
      const duplicateOfTicketId = (data.get('duplicate_of_ticket_id') as string | null) || null;
      const copyChecklistFromDuplicate = data.get('duplicate_copy_checklist') !== 'false';

      // Create-from-template fields. Same shape as duplicate: the client names the template (and
      // whether to copy its checklist); the checklist and custom fields are copied from the
      // template row below, inside this transaction. The client never supplies `attributes`.
      const ticketTemplateId = (data.get('ticket_template_id') as string | null) || null;
      const copyChecklistFromTemplate = data.get('template_copy_checklist') !== 'false';
      if (duplicateOfTicketId && ticketTemplateId) {
        throw new Error('A ticket cannot be created from a template and a duplicate at once');
      }

      // ITIL-specific fields
      const itil_impact = data.get('itil_impact');
      const itil_urgency = data.get('itil_urgency');

      // R3/R4: one rule decides the priority, Impact and Urgency. Impact × Urgency picks the
      // priority only on a board that uses ITIL priorities, and is found by `itil_priority_level`
      // (D8) rather than by a `P{n} -` name; on a board with the tenant's own priorities neither
      // value is stored. MSP create is interactive, so a value that does not fit is refused (R6).
      const addBoardId = data.get('board_id') as string;
      const resolvedPriority = await resolveTicketPriorityFieldsOrThrow(trx, tenant, {
        boardId: addBoardId || null,
        priorityId: (data.get('priority_id') as string) || null,
        itilImpact: itil_impact === null || itil_impact === '' ? null : parseInt(itil_impact as string, 10),
        itilUrgency: itil_urgency === null || itil_urgency === '' ? null : parseInt(itil_urgency as string, 10),
        policy: 'refuse',
      });
      const finalPriorityId = resolvedPriority.priority_id as string;

      // Convert FormData to CreateTicketInput format
      const createTicketInput: CreateTicketInput = {
        title: data.get('title') as string,
        board_id: data.get('board_id') as string,
        client_id: data.get('client_id') as string,
        // Three states, deliberately: the field absent (or '') means nobody said, so the model
        // fills it from the contact; the literal 'none' is the operator choosing None and stays
        // null; anything else is the id they picked.
        location_id: location_id === null || location_id === ''
          ? undefined
          : location_id === 'none'
            ? null
            : (location_id as string),
        billing_profile_id: billing_profile_id === '' || billing_profile_id === null
          ? undefined
          : (billing_profile_id as string),
        contact_id: contact_name_id === '' ? undefined : (contact_name_id as string), // Note: maps to contact_name_id
        contact_group_id: contact_group_id === '' ? undefined : (contact_group_id as string),
        status_id: data.get('status_id') as string,
        // Missing means omitted (board defaults may apply); an empty submitted
        // value means the caller explicitly cleared assignment.
        assigned_to: data.has('assigned_to')
          ? ((data.get('assigned_to') as string) || null)
          : undefined,
        assigned_team_id: data.has('assigned_team_id')
          ? ((data.get('assigned_team_id') as string) || null)
          : undefined,
        description: description as string,
        category_id: category_id === '' ? undefined : (category_id as string),
        subcategory_id: subcategory_id === '' ? undefined : (subcategory_id as string),
        priority_id: finalPriorityId, // Always use priority_id (mapped from ITIL if needed)
        // ITIL-specific fields (kept for UI display), as the one rule resolved them.
        itil_impact: resolvedPriority.itil_impact ?? undefined,
        itil_urgency: resolvedPriority.itil_urgency ?? undefined,
        due_date: due_date === '' ? undefined : (due_date as string),
        entered_by: user.user_id,
        source: 'web_app',
        ticket_origin: TICKET_ORIGINS.INTERNAL,
      };

      // FR-F3: a ticket raised against an asset inherits the asset's billing
      // profile (or its location's default) when the caller picked none. This
      // is the QuickAddTicket path used by the asset header, the asset list,
      // service history and maintenance — `createTicketFromAsset` and the REST
      // create read the same rule from ticketAssetLinkModel.
      // Remember what the caller sent before the inherited value fills it: only a supplied profile needs billing authority.
      const suppliedBillingProfileId = createTicketInput.billing_profile_id;
      const billingProfileSourceAssetId = assetIdForBillingProfileInheritance(linkedAssetIds);
      if (billingProfileSourceAssetId && createTicketInput.client_id && !createTicketInput.billing_profile_id) {
        createTicketInput.billing_profile_id =
          (await resolveAssetBillingProfileIdForClient(
            trx,
            tenant,
            billingProfileSourceAssetId,
            createTicketInput.client_id
          )) ?? undefined;
      }

      // Duplicate path: authorize and load the source before creating anything,
      // so a refused duplicate rolls back with nothing written.
      let duplicateSourceTicket: (ITicket & { ticket_id: string }) | null = null;
      if (duplicateOfTicketId) {
        // Duplicate is an MSP surface; the copied checklist is internal-only data.
        if (user.user_type !== 'internal') {
          throw new Error('Permission denied: operation not available in client portal');
        }
        duplicateSourceTicket = await loadAuthorizedDuplicateSourceRow(
          trx,
          tenant,
          user as IUserWithRoles,
          duplicateOfTicketId
        );
        Object.assign(createTicketInput, duplicateCreateInputPatch(duplicateSourceTicket));
      }

      // Template path: authorize and load the template before creating anything, so a refused
      // request rolls back with nothing written.
      let sourceTemplate: TemplateForInstantiation | null = null;
      if (ticketTemplateId) {
        if (user.user_type !== 'internal') {
          throw new Error('Permission denied: operation not available in client portal');
        }
        if (!await hasPermission(user, 'ticket_template', 'read', trx)) {
          throw new Error('Permission denied: Cannot use ticket templates');
        }
        // Manual use needs an active template that is offered for it (R4/R5); schedules ignore both.
        // A client-bound template is only offered for its own client.
        const offered = UUID_PATTERN.test(ticketTemplateId)
          ? await tenantScopedTable(trx, 'ticket_templates', tenant)
              .where({ template_id: ticketTemplateId, is_active: true, offer_for_manual_use: true })
              .where((builder) => builder.whereNull('client_id').orWhere('client_id', createTicketInput.client_id ?? null))
              .first('template_id')
          : undefined;
        sourceTemplate = offered ? await loadTemplateForInstantiation(trx, tenant, ticketTemplateId) : null;
        if (!sourceTemplate) {
          throw new Error('Ticket template not found');
        }
        const provenance = templateTicketProvenance(sourceTemplate);
        createTicketInput.created_from_template_id = provenance.created_from_template_id;
        createTicketInput.attributes = provenance.attributes;
      }

      // Watchers go into `attributes.watch_list`, so they are written by the same insert as the ticket.
      if (extras.watcherIds.length > 0) {
        // A selected watcher must be someone the caller may name for this ticket: for a seat technician, the people
        // its projection lists (the same set the picker offers), never any internal user whose id it supplies.
        await assertAssigneesInActorProjection(trx, {
          tenant, user, assigneeIds: extras.watcherIds, kinds: ['msp_staff', 'client_technician'],
        }, 'watchers');
        const attributes: Record<string, unknown> = { ...(createTicketInput.attributes ?? {}) };
        const watcherRows = await tenantScopedTable(trx, 'users', tenant)
          .whereIn('user_id', extras.watcherIds)
          .where({ user_type: 'internal' })
          .select('user_id', 'email', 'first_name', 'last_name');
        const watchersById = new Map<string, any>(watcherRows.map((row: any) => [row.user_id, row]));
        const recipients: TicketWatchListRecipientInput[] = [];
        for (const watcherId of extras.watcherIds) {
          const watcher = watchersById.get(watcherId);
          if (!watcher) {
            throw new Error(`Invalid watcher: user ${watcherId} was not found`);
          }
          if (!watcher.email) {
            throw new Error(`Invalid watcher: user ${watcherId} has no email address`);
          }
          recipients.push({
            email: watcher.email,
            source: 'manual',
            name: `${watcher.first_name || ''} ${watcher.last_name || ''}`.trim() || undefined,
            entity_type: 'user',
            entity_id: watcher.user_id,
          });
        }
        const watchList = mergeTicketWatchListRecipients(attributes.watch_list, recipients);
        if (watchList.length > 0) attributes.watch_list = watchList;
        createTicketInput.attributes = Object.keys(attributes).length > 0 ? attributes : undefined;
      }

      // Server-specific: Create adapters for dependency injection.
      // Passing trx defers event publishing until the commit.
      const eventPublisher = new TicketModelEventPublisher(trx);
      const analyticsTracker = new TicketModelAnalyticsTracker();

      await assertTicketCreateAllowed(trx, tenant, user, {
        client_id: createTicketInput.client_id,
        board_id: createTicketInput.board_id,
        contact_name_id: createTicketInput.contact_id,
        contact_group_id: createTicketInput.contact_group_id,
        assigned_to: createTicketInput.assigned_to,
        assigned_team_id: createTicketInput.assigned_team_id,
        entered_by: user.user_id,
        billing_profile_id: suppliedBillingProfileId,
      });

      await assertActorMayAssign(trx, tenant, user, [createTicketInput.assigned_to]);

      // Use shared TicketModel with retry logic
      // LEVERAGE: friction ticket-create-composition — template provenance and owned checklist items already go through the shared applyCreatedFromTemplateEffects; what still diverges from createTicketWithSideEffects is the form-driven create: single asset, ITIL priority mapping from form values, the analytics tracker and the UI-specific activity/event wiring
      const ticketResult = await TicketModel.createTicketWithRetry(
        createTicketInput,
        tenant,
        trx,
        {}, // validation options
        eventPublisher,
        analyticsTracker,
        user.user_id,
        3 // max retries
      );

      await associateCreatedTicketDescriptionImages(trx, tenant, user, ticketResult.ticket_id, createTicketInput.description, () => resolveMeetingDocumentBrowserActor(user, tenant));

      // Asset associations, in the same transaction as the insert: the single `asset_id` ("opened from
      // an asset") merged with the optional `asset_ids` list. Any failure rolls the whole create back.
      if (linkedAssetIds.length > 0) {
        await linkAssetsToNewTicket(trx, tenant, {
          ticketId: ticketResult.ticket_id,
          assetIds: linkedAssetIds,
          userId: user.user_id,
          // The picker is client-scoped, so a supplied list must match the ticket's client. The legacy
          // single `asset_id` on its own keeps its old behaviour (existence only).
          clientId: extras.assetIds.length > 0 ? createTicketInput.client_id : undefined,
        });
      }

      // Server-specific: Get full ticket data for return
      const fullTicket = await tenantScopedTable(trx, 'tickets', tenant)
        .where({ ticket_id: ticketResult.ticket_id })
        .first();

      if (!fullTicket) {
        throw new Error('Created ticket could not be reloaded after insert.');
      }

      // Shared creation may apply a board user or team lead. Publish the final
      // assignment once, after commit, for explicit and default routing alike.
      const assignedTo = fullTicket.assigned_to;

      // Additional agents are part of the authorized create operation. Validate and persist
      // them before commit so a caller lacking later ticket-update access cannot lose staffing.
      const creationAuthorization = { kind: 'creation' as const, ticketId: ticketResult.ticket_id };
      const teamResourceIds = fullTicket.assigned_team_id
        ? new Set(await tenantScopedTable(trx, 'ticket_resources', tenant)
          .where({ ticket_id: ticketResult.ticket_id }).pluck('additional_user_id'))
        : new Set<string>();
      for (const additionalAgentId of extras.additionalAgentIds) {
        if (fullTicket.assigned_team_id && additionalAgentId === assignedTo) continue;
        if (teamResourceIds.has(additionalAgentId)) {
          // Replace this creation's implicit resource through the resource core
          // so explicit selections retain support roles, activity and the
          // additional-agent event. Both writes stay inside this transaction.
          await tenantScopedTable(trx, 'ticket_resources', tenant)
            .where({ ticket_id: ticketResult.ticket_id, additional_user_id: additionalAgentId, role: 'team_member' })
            .delete();
        }
        const { event } = await addTicketResourceCore(
          trx, tenant, user.user_id, ticketResult.ticket_id, additionalAgentId, 'support', creationAuthorization,
        );
        registerAfterCommit(trx, () => publishTicketResourceEvent(event), `${event.eventType} ticket=${ticketResult.ticket_id}`);
      }

      // Server-specific: Handle the final assignment, including a board default.
      if (assignedTo) {
        registerAfterCommit(trx, () =>
          publishWorkflowEvent({
            eventType: 'TICKET_ASSIGNED',
            payload: buildTicketAssignedPayload({
              ticketId: ticketResult.ticket_id,
              userId: assignedTo,  // The user being assigned to the ticket
              // Only explicit teams replace the former post-create team action.
              // Board defaults retain the individual creation-time notification policy.
              assignedTeamId: createTicketInput.assigned_team_id ? fullTicket.assigned_team_id : undefined,
              assignedByUserId: user.user_id  // The user who created and assigned the ticket
            }),
            ctx: {
              tenantId: tenant,
              actor: { actorType: 'USER', actorUserId: user.user_id },
            },
          }),
          `TICKET_ASSIGNED ticket=${ticketResult.ticket_id}`
        );
      }

      // Write activity-timeline entry for ticket creation. The details
      // capture a small snapshot of the create payload so the UI can show
      // "Alex created the ticket on board X with status Y" without needing
      // a separate join.
      await writeTicketActivity(trx, {
        tenant,
        ticketId: ticketResult.ticket_id,
        eventType: TICKET_ACTIVITY_EVENT.CREATED,
        entityType: TICKET_ACTIVITY_ENTITY.TICKET,
        entityId: ticketResult.ticket_id,
        actor: {
          actorType: TICKET_ACTIVITY_ACTOR.USER,
          userId: user.user_id,
        },
        source: TICKET_ACTIVITY_SOURCE.UI,
        occurredAt:
          typeof fullTicket.entered_at === 'string'
            ? fullTicket.entered_at
            : fullTicket.entered_at instanceof Date
              ? fullTicket.entered_at.toISOString()
              : new Date().toISOString(),
        details: {
          title: fullTicket.title,
          board_id: fullTicket.board_id,
          status_id: fullTicket.status_id,
          priority_id: fullTicket.priority_id,
          assigned_to: fullTicket.assigned_to,
          client_id: fullTicket.client_id,
          ticket_origin: fullTicket.ticket_origin ?? TICKET_ORIGINS.INTERNAL,
        },
      });

      if (duplicateSourceTicket) {
        await recordDuplicateCopy(trx, tenant, {
          source: duplicateSourceTicket,
          targetTicketId: ticketResult.ticket_id,
          targetTicketNumber: fullTicket.ticket_number,
          actorUserId: user.user_id,
          copyChecklist: copyChecklistFromDuplicate,
        });
      }

      if (sourceTemplate) {
        await applyCreatedFromTemplateEffects(trx, tenant, {
          ticketId: ticketResult.ticket_id,
          actor: { type: 'user', userId: user.user_id },
          checklistItems: copyChecklistFromTemplate
            ? sourceTemplate.checklist.map((item) => ({
                item_name: item.item_name,
                description: item.description,
                is_required: item.is_required,
                checklist_template_id: item.checklist_template_id,
              }))
            : [],
          // Links are always copied (no form toggle): a technician who does not want a citation removes it.
          links: sourceTemplate.links,
          fromTemplate: {
            template_id: sourceTemplate.template_id,
            template_name: sourceTemplate.name,
            custom_fields_copied: countDuplicableCustomFields(createTicketInput.attributes),
          },
        });
      }

      // TICKET_SLA_STAGE_ENTERED is published by the TICKET_CREATED subscriber, where the SLA is
      // started and its due times are known (F129).

      // Server-specific: Revalidate cache paths
      revalidatePath('/msp/tickets');

      // The stored watch list (board defaults included) keeps every recipient's email for notification delivery.
      // What leaves this action is the row as the caller may read it.
      return convertDates(await projectTicketWatchListForCaller(trx, tenant, user, fullTicket));
    });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error in addTicket:', error);
    throw error;
  }
});

interface CloneSourceChecklistRow {
  item_name: string;
  description: string | null;
  is_required: boolean;
  template_id: string | null;
}

/**
 * The one query block both "Duplicate ticket" and "Create workflow from ticket" read a source
 * ticket with. Callers must already have authorized the row (loadAuthorizedDuplicateSourceRow).
 * Returns the duplicate-form shape plus the raw checklist rows (with description and
 * template_id) for the workflow blueprint.
 */
async function loadTicketCloneSource(
  trx: Knex.Transaction,
  tenant: string,
  source: ITicket & { ticket_id: string }
): Promise<{ duplicate: TicketDuplicateSource; checklistRows: CloneSourceChecklistRow[] }> {
  const nameOf = async (
    table: string,
    idColumn: string,
    nameColumn: string,
    id: string | null | undefined
  ): Promise<string | null> => {
    if (!id) return null;
    const row = await tenantScopedTable(trx, table, tenant).where({ [idColumn]: id }).select(nameColumn).first();
    return (row?.[nameColumn] as string | undefined) ?? null;
  };

  const [
    client,
    contact,
    additionalAgentRows,
    { tagRows, checklistRows },
    boardName,
    categoryName,
    subcategoryName,
    priorityName,
    assignee,
    teamName,
    contactGroupName,
  ] = await Promise.all([
    tenantScopedTable(trx, 'clients', tenant)
      .where({ client_id: source.client_id })
      .select('client_id', 'client_name', 'client_type')
      .first(),
    source.contact_name_id
      ? tenantScopedTable(trx, 'contacts', tenant)
          .where({ contact_name_id: source.contact_name_id })
          .select('contact_name_id', 'full_name')
          .first()
      : Promise.resolve(undefined),
    (() => {
      const query = tenantScopedTable(trx, 'ticket_resources as tr', tenant);
      tenantDb(trx, tenant).tenantJoin(query, 'users as u', 'tr.additional_user_id', 'u.user_id', { type: 'left' });
      return query
        .where('tr.ticket_id', source.ticket_id)
        .orderBy('tr.assigned_at', 'asc')
        .select('tr.additional_user_id as user_id', 'u.first_name', 'u.last_name');
    })(),
    loadTicketCopySources(trx, tenant, source.ticket_id),
    nameOf('boards', 'board_id', 'board_name', source.board_id),
    nameOf('categories', 'category_id', 'category_name', source.category_id),
    nameOf('categories', 'category_id', 'category_name', source.subcategory_id),
    nameOf('priorities', 'priority_id', 'priority_name', source.priority_id),
    source.assigned_to
      ? tenantScopedTable(trx, 'users', tenant)
          .where({ user_id: source.assigned_to })
          .select('first_name', 'last_name')
          .first()
      : Promise.resolve(undefined),
    nameOf('teams', 'team_id', 'team_name', source.assigned_team_id),
    nameOf('contact_groups', 'group_id', 'name', source.contact_group_id),
  ]);
  const assigneeName = assignee
    ? `${assignee.first_name ?? ''} ${assignee.last_name ?? ''}`.trim() || null
    : null;

  const attributes = (source.attributes ?? {}) as Record<string, unknown>;

  const duplicate = {
    ticket_id: source.ticket_id,
    ticket_number: source.ticket_number,
    title: source.title,
    description: typeof attributes.description === 'string' ? attributes.description : '',
    client: {
      id: source.client_id as string,
      name: client?.client_name ?? '',
      type: client?.client_type ?? null,
    },
    contact: source.contact_name_id
      ? { id: source.contact_name_id, name: contact?.full_name ?? '' }
      : null,
    location_id: source.location_id ?? null,
    contact_group_id: source.contact_group_id ?? null,
    contact_group_name: contactGroupName,
    board_id: source.board_id ?? null,
    category_id: source.category_id ?? null,
    subcategory_id: source.subcategory_id ?? null,
    priority_id: source.priority_id ?? null,
    itil_impact: source.itil_impact ?? null,
    itil_urgency: source.itil_urgency ?? null,
    assigned_to: source.assigned_to ?? null,
    assigned_team_id: source.assigned_team_id ?? null,
    board_name: boardName,
    category_name: categoryName,
    subcategory_name: subcategoryName,
    priority_name: priorityName,
    assignee_name: assigneeName,
    assigned_team_name: teamName,
    additional_agents: additionalAgentRows.map((row: { user_id: string; first_name: string | null; last_name: string | null }) => ({
      user_id: row.user_id,
      first_name: row.first_name ?? null,
      last_name: row.last_name ?? null,
    })),
    tags: tagRows.map((tag) => ({
      tag_id: tag.tag_id,
      tag_text: tag.tag_text,
      background_color: tag.background_color ?? null,
      text_color: tag.text_color ?? null,
    })),
    checklist: checklistRows.map((row: CloneSourceChecklistRow) => ({
      item_name: row.item_name,
      is_required: row.is_required,
    })),
    custom_field_count: countDuplicableCustomFields(source.attributes),
  } satisfies TicketDuplicateSource;

  return { duplicate, checklistRows };
}

export const getTicketContactGroupsByClient = withAuth(async (
  user,
  { tenant },
  clientId: string,
  includeInactive = false,
  includeMembers = false,
): Promise<IContactGroup[]> => {
  if (!clientId || user.user_type !== 'internal') return [];

  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx: Knex.Transaction) => {
    if (!await hasPermission(user, 'contact', 'read', trx)) return [];

    const scope = await createClientScopeContext(trx, tenant, user as any);
    const dbx = tenantDb(trx, tenant);
    const query = dbx.table('contact_groups as g')
      .where('g.client_id', clientId);
    dbx.tenantJoin(query, 'clients as c', 'c.client_id', 'g.client_id');
    (await scope.narrowing('client', 'c')).apply(query);
    if (!includeInactive) query.where('g.is_inactive', false);
    const rows = await query.select(
      'g.tenant',
      'g.group_id',
      'g.client_id',
      'g.name',
      'g.description',
      'g.notes_document_id',
      'g.created_by',
      'g.is_inactive',
      'g.created_at',
      'g.updated_at',
    ).orderBy('g.name', 'asc') as IContactGroup[];

    const groupIds = rows.map((group) => group.group_id);
    const counts = await getContactGroupMemberCounts(trx, tenant, groupIds);
    const membersByGroup = new Map<string, IContactGroupMember[]>();
    if (includeMembers && groupIds.length > 0) {
      const memberQuery = dbx.table('contact_group_members as m')
        .whereIn('m.group_id', groupIds)
        .orderBy('m.group_id', 'asc')
        .orderBy('m.position', 'asc')
        .orderBy('m.added_at', 'asc');
      dbx.tenantJoin(memberQuery, 'contacts as c', 'c.contact_name_id', 'm.contact_name_id');
      (await scope.narrowing('contact', 'c')).apply(memberQuery);
      const memberRows = await memberQuery.select(
        'm.group_id',
        'm.contact_name_id',
        'm.added_at',
        'c.full_name',
        'c.email',
        'c.is_inactive',
      ) as Array<{
        group_id: string;
        contact_name_id: string;
        added_at: string;
        full_name: string;
        email: string | null;
        is_inactive: boolean | null;
      }>;
      const phoneNumbers = await ContactModel.getPhoneNumbersForContacts(
        [...new Set(memberRows.map((member) => String(member.contact_name_id)))],
        tenant,
        trx,
      );
      for (const member of memberRows) {
        const members = membersByGroup.get(String(member.group_id)) ?? [];
        members.push({
          contact_name_id: String(member.contact_name_id),
          full_name: member.full_name,
          email: member.email,
          phone_numbers: phoneNumbers.get(String(member.contact_name_id)) ?? [],
          is_inactive: Boolean(member.is_inactive),
          added_at: String(member.added_at),
        });
        membersByGroup.set(String(member.group_id), members);
      }
    }

    return rows.map((group) => ({
      ...group,
      member_count: counts.get(group.group_id) ?? 0,
      ...(includeMembers ? { members: membersByGroup.get(String(group.group_id)) ?? [] } : {}),
    }));
  });
});

/**
 * Everything the create-ticket form needs to prefill a duplicate of an existing
 * ticket. MSP (internal) users only, and the caller must be able both to read the
 * source (permission plus row-level authorization) and to create tickets, so the
 * modal fails fast rather than after the technician has edited the draft.
 */
export const getTicketDuplicateSource = withAuth(async (
  user,
  { tenant },
  ticketId: string
): Promise<TicketDuplicateSource | TicketActionError> => {
  try {
    if (user.user_type !== 'internal') {
      return permissionError('Permission denied: operation not available in client portal');
    }

    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view ticket');
      }
      if (!await hasPermission(user, 'ticket', 'create', trx)) {
        throw new Error('Permission denied: Cannot create ticket');
      }

      const source = await loadAuthorizedDuplicateSourceRow(trx, tenant, user as IUserWithRoles, ticketId);

      return (await loadTicketCloneSource(trx, tenant, source)).duplicate;
    });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error in getTicketDuplicateSource:', error);
    throw error;
  }
});

export interface TicketDuplicateBatchCopy {
  /** Client-assigned row key; echoed back so the UI can match results to rows. */
  key: string;
  contactId: string | null;
  /** Final, already-rendered title. */
  title: string;
}

export interface TicketDuplicateBatchResult {
  batchId: string;
  created: Array<{ key: string; ticketId: string; ticketNumber: string; title: string }>;
  failed: Array<{ key: string; message: string }>;
}

const MAX_DUPLICATE_BATCH_COPIES = 50;

function duplicateBatchValidationError(message: string): TicketActionError {
  return actionError(message);
}

/**
 * Creates one copy of the source ticket per requested row (contact + title), each in its
 * own transaction so one failing copy never rolls back the others. A preflight
 * transaction refuses the whole request (nothing created) when the caller may not
 * duplicate the source. Copies come from the same shared helpers as single Duplicate.
 */
export const duplicateTicketBatch = withAuth(async (
  user,
  { tenant },
  sourceTicketId: string,
  copies: TicketDuplicateBatchCopy[],
  options: { copyChecklist: boolean }
): Promise<TicketDuplicateBatchResult | TicketActionError> => {
  try {
    if (user.user_type !== 'internal') {
      return permissionError('Permission denied: operation not available in client portal');
    }

    if (!Array.isArray(copies) || copies.length < 1) {
      return duplicateBatchValidationError('Select at least one copy to create.');
    }
    if (copies.length > MAX_DUPLICATE_BATCH_COPIES) {
      return duplicateBatchValidationError(`You can create at most ${MAX_DUPLICATE_BATCH_COPIES} copies at a time.`);
    }
    const seenKeys = new Set<string>();
    for (const copy of copies) {
      if (!copy || typeof copy.key !== 'string' || copy.key.length === 0 || seenKeys.has(copy.key)) {
        return duplicateBatchValidationError('Each copy needs a unique key.');
      }
      seenKeys.add(copy.key);
      if (copy.contactId !== null && (typeof copy.contactId !== 'string' || !UUID_PATTERN.test(copy.contactId))) {
        return duplicateBatchValidationError('Invalid contact.');
      }
      if (typeof copy.title !== 'string') {
        return duplicateBatchValidationError('Invalid title.');
      }
    }

    const { knex: db } = await createTenantKnex();
    const batchId = uuidv4();

    // Preflight: nothing is created unless the caller may read the source and create tickets.
    const { draft, allowedContactIds } = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view ticket');
      }
      if (!await hasPermission(user, 'ticket', 'create', trx)) {
        throw new Error('Permission denied: Cannot create ticket');
      }
      const source = await loadAuthorizedDuplicateSourceRow(trx, tenant, user as IUserWithRoles, sourceTicketId);
      const sourceDraft = (await loadTicketCloneSource(trx, tenant, source)).duplicate;

      const requestedContactIds = Array.from(
        new Set(copies.map((copy) => copy.contactId).filter((id): id is string => id !== null))
      );
      const allowed = requestedContactIds.length
        ? await tenantScopedTable(trx, 'contacts', tenant)
            .where({ client_id: source.client_id })
            .whereIn('contact_name_id', requestedContactIds)
            .select('contact_name_id')
        : [];
      return {
        draft: sourceDraft,
        allowedContactIds: new Set<string>(allowed.map((row: { contact_name_id: string }) => row.contact_name_id)),
      };
    });

    const created: TicketDuplicateBatchResult['created'] = [];
    const failed: TicketDuplicateBatchResult['failed'] = [];

    for (const copy of copies) {
      try {
        if (validateDuplicateTitle(copy.title) !== null) {
          throw new Error('Title is empty or contains an unresolved {{token}}');
        }
        if (copy.contactId !== null && !allowedContactIds.has(copy.contactId)) {
          throw new Error(`Contact does not belong to ${draft.client.name || 'the source client'}`);
        }

        const result = await withTransaction(db, async (trx: Knex.Transaction) => {
          // Re-authorize inside this copy's transaction: a source deleted mid-batch fails the rest cleanly.
          const source = await loadAuthorizedDuplicateSourceRow(trx, tenant, user as IUserWithRoles, sourceTicketId);

          await assertTicketCreateAllowed(trx, tenant, user, {
            client_id: source.client_id,
            board_id: source.board_id,
            contact_name_id: copy.contactId,
            contact_group_id: source.contact_group_id,
            assigned_to: source.assigned_to,
            entered_by: user.user_id,
          });

          // A copy carries the source's priority, Impact and Urgency, so the three have to agree on
          // the copy's board: Impact × Urgency decides the priority on an ITIL board and neither is
          // stored elsewhere (R4). Duplicate is interactive, so a source that cannot be copied
          // coherently is refused rather than silently re-prioritised (R6).
          const copyPriority = await resolveTicketPriorityFieldsOrThrow(trx, tenant, {
            boardId: source.board_id ?? null,
            priorityId: source.priority_id ?? null,
            itilImpact: source.itil_impact ?? null,
            itilUrgency: source.itil_urgency ?? null,
            policy: 'refuse',
          });

          // LEVERAGE: pattern ticket-create-composition — single Duplicate still composes creation by hand in addTicket; moving it onto createTicketWithSideEffects removes this second composition (batch-duplicate plan, R1)
          const createdTicket = await createTicketWithSideEffects(trx, tenant, {
            actor: { type: 'user', userId: user.user_id },
            ticket: {
              title: copy.title,
              client_id: source.client_id as string,
              contact_id: copy.contactId ?? undefined,
              contact_group_id: source.contact_group_id ?? undefined,
              board_id: source.board_id ?? undefined,
              location_id: source.location_id ?? undefined,
              category_id: source.category_id ?? undefined,
              subcategory_id: source.subcategory_id ?? undefined,
              priority_id: copyPriority.priority_id ?? undefined,
              itil_impact: copyPriority.itil_impact ?? undefined,
              itil_urgency: copyPriority.itil_urgency ?? undefined,
              assigned_to: source.assigned_to ?? undefined,
              description: draft.description,
              source: 'web_app',
              ticket_origin: TICKET_ORIGINS.INTERNAL,
              ...duplicateCreateInputPatch(source),
            },
            teamId: draft.assigned_team_id,
            additionalAgentIds: draft.additional_agents.map((agent) => agent.user_id),
            tags: draft.tags.map((tag) => tag.tag_text),
            analyticsTracker: new TicketModelAnalyticsTracker(),
          });

          await associateCreatedTicketDescriptionImages(trx, tenant, user, createdTicket.ticketId, draft.description, () => resolveMeetingDocumentBrowserActor(user, tenant));

          await recordDuplicateCopy(trx, tenant, {
            source,
            targetTicketId: createdTicket.ticketId,
            targetTicketNumber: createdTicket.ticketNumber,
            actorUserId: user.user_id,
            copyChecklist: options.copyChecklist,
            batchId,
          });
          return createdTicket;
        });

        created.push({
          key: copy.key,
          ticketId: result.ticketId,
          ticketNumber: result.ticketNumber,
          title: copy.title,
        });
      } catch (error: unknown) {
        console.error('Error creating batch duplicate copy:', error);
        failed.push({
          key: copy.key,
          message: await ticketBulkFailureMessage(error, 'Failed to create copy'),
        });
      }
    }

    if (created.length > 0) {
      revalidatePath('/msp/tickets');
    }

    return { batchId, created, failed };
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error in duplicateTicketBatch:', error);
    throw error;
  }
});

/**
 * Everything the ticket template editor needs to start from an existing ticket ("Create template
 * from ticket"). MSP users only; the caller needs `ticket_template:create` and `ticket:read`, plus
 * row-level read of the source. Nothing is saved: the admin edits the draft and presses Save.
 *
 * Lives in this module (not ticketTemplateActions.ts) because it reuses the private row-level
 * authorization helper, and a 'use server' module may not export that helper.
 */
export const getTicketTemplateDraftFromTicket = withAuth(async (
  user,
  { tenant },
  ticketId: string
): Promise<TicketTemplateDraftFromTicket | TicketActionError> => {
  try {
    if (user.user_type !== 'internal') {
      return permissionError('Permission denied: operation not available in client portal');
    }

    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket_template', 'create', trx)) {
        throw new Error('Permission denied: Cannot create ticket templates');
      }
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view ticket');
      }

      const source = await loadAuthorizedDuplicateSourceRow(trx, tenant, user as IUserWithRoles, ticketId);
      const { tagRows, checklistRows } = await loadTicketCopySources(trx, tenant, source.ticket_id);

      const draft = ticketToTemplateDraft(source, {
        tags: tagRows.map((tag) => tag.tag_text),
        checklist: checklistRows,
      });

      return {
        draft,
        source_ticket_id: source.ticket_id,
        source_ticket_number: source.ticket_number,
        has_inline_images: descriptionHasInlineImages(draft.description),
      } satisfies TicketTemplateDraftFromTicket;
    });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error in getTicketTemplateDraftFromTicket:', error);
    throw error;
  }
});

/**
 * Everything "Create workflow from ticket" needs about a source ticket (alga-2026-0002502):
 * the duplicate-source fields plus allowlisted custom-field values and checklist provenance
 * (description, template id/name/active). MSP users only; ticket:read plus row-level read
 * authorization. ticket:create is deliberately not required: the draft is authored here and
 * the created workflow checks it at run time. Whether the caller may author workflows is
 * enforced by the composing EE action, not by this package.
 */
export const getTicketWorkflowBlueprint = withAuth(async (
  user,
  { tenant },
  ticketId: string
): Promise<TicketWorkflowBlueprint | TicketActionError> => {
  try {
    if (user.user_type !== 'internal') {
      return permissionError('Permission denied: operation not available in client portal');
    }

    const { knex: db } = await createTenantKnex();
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view ticket');
      }

      const source = await loadAuthorizedDuplicateSourceRow(trx, tenant, user as IUserWithRoles, ticketId);
      const { duplicate, checklistRows } = await loadTicketCloneSource(trx, tenant, source);

      const templateIds = Array.from(
        new Set(checklistRows.map((row) => row.template_id).filter((id): id is string => Boolean(id)))
      );
      const templateRows: { template_id: string; name: string; is_active: boolean }[] = templateIds.length
        ? await tenantScopedTable(trx, 'checklist_templates', tenant)
            .whereIn('template_id', templateIds)
            .select('template_id', 'name', 'is_active')
        : [];
      const templatesById = new Map(templateRows.map((row) => [row.template_id, row]));

      return {
        ticket_id: duplicate.ticket_id,
        ticket_number: duplicate.ticket_number,
        title: duplicate.title,
        description: duplicate.description,
        client: duplicate.client,
        contact: duplicate.contact,
        location_id: duplicate.location_id,
        board_id: duplicate.board_id,
        category_id: duplicate.category_id,
        subcategory_id: duplicate.subcategory_id,
        priority_id: duplicate.priority_id,
        assigned_to: duplicate.assigned_to,
        assigned_team_id: duplicate.assigned_team_id,
        additional_agents: duplicate.additional_agents,
        tags: duplicate.tags.map((tag) => ({ tag_id: tag.tag_id, tag_text: tag.tag_text })),
        custom_fields: (pickDuplicableAttributes(source.attributes).custom_fields ?? {}) as Record<string, unknown>,
        checklist: checklistRows.map((row) => {
          const template = row.template_id ? templatesById.get(row.template_id) : undefined;
          return {
            item_name: row.item_name,
            description: row.description ?? null,
            is_required: row.is_required,
            template_id: row.template_id ?? null,
            template_name: template?.name ?? null,
            template_is_active: template ? Boolean(template.is_active) : null,
          };
        }),
      } satisfies TicketWorkflowBlueprint;
    });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error in getTicketWorkflowBlueprint:', error);
    throw error;
  }
});

export const fetchTicketAttributes = withAuth(async (user, { tenant }, ticketId: string) => {
  try {
    // Validate ticket ID
    const { ticketId: validatedTicketId } = validateData(
      ticketAttributesQuerySchema,
      { ticketId }
    );

    const {knex: db} = await createTenantKnex();

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view ticket attributes');
      }

      const attributes = await getTicketAttributes(validatedTicketId);

      const ticketExists = await tenantScopedTable(trx, 'tickets', tenant)
        .where({
          ticket_id: validatedTicketId
        })
        .first();

      if (!ticketExists) {
        throw new Error('Ticket not found or does not belong to the current tenant');
      }

      return { success: true, attributes };
    });

    return result;
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      const candidate = (await localizeActionError(expected)) as unknown as {
        actionError?: unknown;
        permissionError?: unknown;
      };
      return {
        success: false,
        error: typeof candidate.permissionError === 'string'
          ? candidate.permissionError
          : String(candidate.actionError ?? 'Failed to fetch ticket attributes'),
      };
    }
    console.error(error);
    return { success: false, error: 'Failed to fetch ticket attributes' };
  }
});

export interface UpdateTicketOptions {
  /** Close despite unmet close rules; honored only with ticket:close_override. */
  overrideCloseRules?: boolean;
  overrideCloseRulesReason?: string | null;
  /** Skip customer-facing ticket notifications for this update operation. */
  suppressContactNotifications?: boolean;
  /** Also skip internal staff notifications; requires suppressContactNotifications. */
  suppressInternalNotifications?: boolean;
}

export const updateTicket = withAuth(async (user, { tenant }, id: string, data: Partial<ITicket>, options?: UpdateTicketOptions): Promise<'success' | TicketActionError> => {
  try {
    // Validate update data
    const validatedData = validateData(ticketUpdateSchema, data);
    const suppressContactNotifications = options?.suppressContactNotifications === true;
    const suppressInternalNotifications = options?.suppressInternalNotifications === true;

    if (suppressInternalNotifications && !suppressContactNotifications) {
      throw new Error('suppressInternalNotifications requires suppressContactNotifications');
    }

    // MSP ticket write surface. A client-portal session can reach server actions
    // through the page bundle it is rendered on, so block non-internal callers
    // before they can update any tenant ticket by id.
    if (user.user_type !== 'internal') {
      return permissionError('Permission denied: operation not available in client portal');
    }

    const {knex: db} = await createTenantKnex();

    const result = await withTransaction(db, async (trx) => {
      if (!await hasPermission(user, 'ticket', 'update', trx)) {
        throw new Error('Permission denied: Cannot update ticket');
      }

      // Serialize the assignment snapshot with its mutation, including team drops.
      const currentTicket = await tenantScopedTable(trx, 'tickets', tenant)
        .where({ ticket_id: id })
        .forUpdate()
        .first();

      if (!currentTicket) {
        throw new Error('Ticket not found');
      }

      // A subject scoped to a client and boards (a co-managed seat technician) may only edit a ticket they can work,
      // and only so that it stays where they can work it.
      // The billing profile is judged as it will be stored: a falsey value clears it (null), exactly as the
      // normalisation below writes it, so an empty or undefined key cannot slip past the billing gate.
      await assertTicketUpdateAllowed(
        trx, tenant, user, currentTicket,
        'billing_profile_id' in validatedData
          ? { ...validatedData, billing_profile_id: validatedData.billing_profile_id || null }
          : validatedData,
      );

      // Clean up the data before update
      const teamWasSupplied = validatedData.assigned_team_id !== undefined;
      const nextTeamId = validatedData.assigned_team_id ?? null;
      await assertImplicitTeamAssignmentUnlocked(trx, tenant, currentTicket, nextTeamId);
      const updateData = { ...validatedData };
      delete updateData.assigned_team_id;
      if (
        updateData.client_id !== undefined &&
        updateData.client_id !== currentTicket.client_id &&
        !('contact_group_id' in updateData)
      ) {
        updateData.contact_group_id = null;
      }

      // Handle null values for category, subcategory, location, and due_date
      if ('category_id' in updateData && !updateData.category_id) {
        updateData.category_id = null;
      }
      if ('subcategory_id' in updateData && !updateData.subcategory_id) {
        updateData.subcategory_id = null;
      }
      if ('location_id' in updateData && !updateData.location_id) {
        updateData.location_id = null;
      }
      if ('billing_profile_id' in updateData && !updateData.billing_profile_id) {
        updateData.billing_profile_id = null;
      }
      if ('contact_group_id' in updateData && !updateData.contact_group_id) {
        updateData.contact_group_id = null;
      }
      if ('due_date' in updateData && !updateData.due_date) {
        updateData.due_date = null;
      }

      // R2/R4/R5/R6 in one place: Impact × Urgency decides the priority on a board that uses ITIL
      // priorities (found by level, D8), a direct priority change clears a stored assessment (D5),
      // one value without the other is refused, the priority's family must fit the board, and the
      // category must be the board's — another ITIL board's copy of a standard category is
      // translated to this board's. Runs only when the patch touches one of those fields or the
      // board, so an unrelated edit still saves on a legacy ticket whose stored values already
      // mismatch (D3).
      await prepareTicketFieldPatchOrThrow(trx, tenant, currentTicket, updateData, 'refuse');

      // Validate location belongs to the client if provided
      if ('location_id' in updateData && updateData.location_id) {
        const clientId = 'client_id' in updateData ? updateData.client_id : currentTicket.client_id;
        const location = await tenantScopedTable(trx, 'client_locations', tenant)
          .where({
            location_id: updateData.location_id,
            client_id: clientId
          })
          .first();

        if (!location) {
          throw new Error('Invalid location: Location does not belong to the selected client');
        }
      }

      // A billing profile decides which invoice this ticket's charges land on,
      // so one belonging to another client is a billing error, not a UI slip
      // (F051).
      if ('billing_profile_id' in updateData && updateData.billing_profile_id) {
        const clientId = 'client_id' in updateData ? updateData.client_id : currentTicket.client_id;
        const profile = await tenantScopedTable(trx, 'client_billing_profiles', tenant)
          .where({
            billing_profile_id: updateData.billing_profile_id,
            client_id: clientId
          })
          .first();

        if (!profile) {
          throw new Error('Invalid billing profile: Profile does not belong to the selected client');
        }
      }

      // A contact group is client-scoped like a location: one of another client
      // would fan the notification out to the wrong people, so refuse it.
      if ('contact_group_id' in updateData && updateData.contact_group_id) {
        const clientId = 'client_id' in updateData ? updateData.client_id : currentTicket.client_id;
        await assertContactGroupBelongsToClient(trx, tenant, updateData.contact_group_id, clientId);
      }

      // Check if we're updating the assigned_to field. An explicit `undefined`
      // is knex's "leave this column alone", so it must not count as a change —
      // otherwise the reassignment clears the additional agents for an update
      // that never touches assigned_to.
      const isChangingAssignment = 'assigned_to' in updateData &&
                                  updateData.assigned_to !== undefined &&
                                  updateData.assigned_to !== currentTicket.assigned_to;
      const isBoardChange =
        'board_id' in updateData &&
        !!updateData.board_id &&
        updateData.board_id !== currentTicket.board_id;

      if (isBoardChange && !updateData.status_id) {
        throw new Error('Changing the board requires selecting a status for the destination board');
      }

      // If updating category or subcategory, ensure they are compatible
      if ('subcategory_id' in updateData || 'category_id' in updateData) {
        const newSubcategoryId = updateData.subcategory_id;
        const newCategoryId = updateData.category_id || currentTicket?.category_id;

        if (newSubcategoryId) {
          // If setting a subcategory, verify it's a valid child of the category
          const subcategory = await tenantScopedTable(trx, 'categories', tenant)
            .where({ category_id: newSubcategoryId })
            .first();

          if (subcategory && subcategory.parent_category !== newCategoryId) {
            throw new Error('Invalid category combination: subcategory must belong to the selected parent category');
          }
        }
      }

      if ('status_id' in updateData && updateData.status_id && updateData.status_id !== currentTicket.status_id) {
        const effectiveBoardId = updateData.board_id || currentTicket.board_id;
        const statusResult = effectiveBoardId
          ? await TicketModel.validateStatusBelongsToBoard(
            updateData.status_id,
            effectiveBoardId,
            tenant,
            trx
          )
          : {
            valid: false,
            error: 'Invalid status: board_id is required when selecting a ticket status'
          };

        if (!statusResult.valid && statusResult.error) {
          throw new Error(statusResult.error);
        }
      }

      // Get the status before and after update to check for closure
      const oldStatus = await tenantScopedTable(trx, 'statuses', tenant)
        .where({
          status_id: currentTicket.status_id
        })
        .first();

      // Human-work guard: only when this write changes assigned_to (legacy references untouched).
      // The placement the write leaves behind is what scope is judged against, not the stored one.
      const pendingPlacement = { clientId: updateData.client_id, boardId: updateData.board_id };
      if (isChangingAssignment && updateData.assigned_to) {
        await assertActorMayAssign(trx, tenant, user, [updateData.assigned_to]);
        await assertHumanWorkAssignee(trx, tenant, [updateData.assigned_to], { kind: 'ticket', ticketId: id, pending: pendingPlacement });
      }
      // A move that takes the ticket out of a seat arrangement is not refused: releaseSeatTicketOnMove,
      // after the write, clears and drops the seat technicians it strands (F094).

      // Changing assigned_to needs the ticket_resources rows keyed to the old
      // assignee cleared first, then re-keyed to the new one.
      let finalizeResourceReassignment = isChangingAssignment
        ? await prepareTicketResourceReassignment(
          trx,
          tenant,
          id,
          currentTicket.assigned_to,
          updateData.assigned_to
        )
        : null;

      // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
      const [updatedTicket] = await tenantScopedTable(trx, 'tickets', tenant)
        .where({ ticket_id: id })
        .update({ ...updateData, ...ticketStatusClockPatch(trx, updateData.status_id), ...ticketUpdateStamp(trx, user.user_id) })
        .returning('*');

      // Retain detached resources until a temporarily null principal is resolved.
      if (finalizeResourceReassignment && (updatedTicket.assigned_to || !teamWasSupplied)) {
        await finalizeResourceReassignment(updatedTicket.assigned_to);
        finalizeResourceReassignment = null;
      }

      if (isChangingAssignment) {
        // LEVERAGE: pattern ticket-assignee-write — every tickets.assigned_to change advances the seat work revision in its transaction
        await recordTicketAssigneeChange(trx, tenant, id);
      }

    if (!updatedTicket) {
      throw new Error('Ticket not found or update failed');
    }

    // LEVERAGE: pattern ticket-placement-write — every tickets.client_id / tickets.board_id change settles the seat work state in its transaction
    const placementRelease = finalizeResourceReassignment ? { assigneeCleared: false } : await releaseSeatTicketOnMove(trx, tenant, id, currentTicket, updatedTicket);
    if (placementRelease.assigneeCleared) {
      updatedTicket.assigned_to = null;
    }

    const teamDropped = await dropTicketTeamOnUnassignment(trx, tenant, user.user_id, id, currentTicket.assigned_to, updatedTicket.assigned_to, teamWasSupplied);
    if (teamWasSupplied) {
      await applyTicketTeamColumnChange(trx, tenant, user.user_id, id, {
        currentTeamId: currentTicket.assigned_team_id ?? null,
        nextTeamId,
      });
    }
    if (teamWasSupplied || teamDropped || placementRelease.assigneeCleared) {
      Object.assign(updatedTicket, await tenantScopedTable(trx, 'tickets', tenant).where({ ticket_id: id }).first());
      updateData.assigned_team_id = updatedTicket.assigned_team_id;
      updateData.assigned_to = updatedTicket.assigned_to;
    }

      if (finalizeResourceReassignment) {
        await finalizeResourceReassignment(updatedTicket.assigned_to);
        // Settle placement after explicit team resolution and resource finalization.
        await releaseSeatTicketOnMove(trx, tenant, id, currentTicket, updatedTicket);
      }

      // Evaluate close rules against the final assignment after team resolution and
      // resource changes. A refusal rolls back this transaction before publication.
      if ('status_id' in updateData && updateData.status_id && updateData.status_id !== currentTicket.status_id) {
        const nextStatus = await tenantScopedTable(trx, 'statuses', tenant)
          .where({ status_id: updateData.status_id })
          .first();
        if (nextStatus?.is_closed && !oldStatus?.is_closed) {
          await enforceTicketCloseRules(trx, tenant, {
            ticket: {
              ticket_id: id,
              board_id: updatedTicket.board_id ?? null,
              category_id: updatedTicket.category_id ?? null,
              subcategory_id: updatedTicket.subcategory_id ?? null,
              priority_id: updatedTicket.priority_id ?? null,
              assigned_to: updatedTicket.assigned_to ?? null,
            },
            override: options?.overrideCloseRules
              ? { requested: true, reason: options?.overrideCloseRulesReason ?? null, user }
              : undefined,
            actor: {
              actorType: TICKET_ACTIVITY_ACTOR.USER,
              userId: user.user_id,
            },
            source: TICKET_ACTIVITY_SOURCE.UI,
          });
        }
      }

      // Get the new status if it was updated
      const newStatus = updateData.status_id ?
        await tenantScopedTable(trx, 'statuses', tenant)
          .where({
            status_id: updateData.status_id
          })
          .first() :
        oldStatus;

      // Emit expanded domain transition events for workflow v2 triggers.
      // These events are additive and emitted in addition to legacy TICKET_* events.
      const occurredAt = new Date().toISOString();
      const workflowCtx = {
        tenantId: tenant,
        actor: { actorType: 'USER' as const, actorUserId: user.user_id },
        occurredAt,
      };

      await publishTicketTransitionsAfterCommit(trx, {
        tenant,
        before: {
          ticketId: id,
          statusId: currentTicket.status_id,
          priorityId: currentTicket.priority_id,
          assignedTo: currentTicket.assigned_to,
          boardId: currentTicket.board_id,
          escalated: currentTicket.escalated,
        },
        after: {
          ticketId: id,
          statusId: updatedTicket.status_id,
          priorityId: updatedTicket.priority_id,
          assignedTo: updatedTicket.assigned_to,
          boardId: updatedTicket.board_id,
          escalated: updatedTicket.escalated,
        },
        actorUserId: user.user_id,
        statusChangedPayloadExtras: { suppressContactNotifications, suppressInternalNotifications },
      });

      // Build structured changes object with old/new values
      const structuredChanges: Record<string, any> = {};

      if (updateData.title !== undefined && updateData.title !== currentTicket.title) {
        structuredChanges.title = {
          old: currentTicket.title,
          new: updateData.title
        };
      }

      if (updateData.url !== undefined && updateData.url !== currentTicket.url) {
        structuredChanges.url = {
          old: currentTicket.url,
          new: updateData.url
        };
      }

      if (updateData.status_id !== undefined && updateData.status_id !== currentTicket.status_id) {
        structuredChanges.status_id = {
          old: currentTicket.status_id,
          new: updateData.status_id
        };
      }

      if (updateData.priority_id !== undefined && updateData.priority_id !== currentTicket.priority_id) {
        structuredChanges.priority_id = {
          old: currentTicket.priority_id,
          new: updateData.priority_id
        };
      }

      if (updateData.assigned_to !== undefined && updateData.assigned_to !== currentTicket.assigned_to) {
        structuredChanges.assigned_to = {
          old: currentTicket.assigned_to,
          new: updateData.assigned_to
        };
      }

      if ((updatedTicket.assigned_team_id ?? null) !== (currentTicket.assigned_team_id ?? null)) {
        structuredChanges.assigned_team_id = {
          old: currentTicket.assigned_team_id,
          new: updatedTicket.assigned_team_id,
        };
      }

      if (updateData.board_id !== undefined && updateData.board_id !== currentTicket.board_id) {
        structuredChanges.board_id = {
          old: currentTicket.board_id,
          new: updateData.board_id
        };
      }

      if (updateData.category_id !== undefined && updateData.category_id !== currentTicket.category_id) {
        structuredChanges.category_id = {
          old: currentTicket.category_id,
          new: updateData.category_id
        };
      }

      if (updateData.subcategory_id !== undefined && updateData.subcategory_id !== currentTicket.subcategory_id) {
        structuredChanges.subcategory_id = {
          old: currentTicket.subcategory_id,
          new: updateData.subcategory_id
        };
      }

      if (updateData.due_date !== undefined && updateData.due_date !== currentTicket.due_date) {
        structuredChanges.due_date = {
          old: currentTicket.due_date,
          new: updateData.due_date
        };
      }

      const hasChangedTicketFields = Object.entries(updateData).some(([field, value]) =>
        value !== undefined && JSON.stringify(value) !== JSON.stringify(currentTicket[field])
      );
      if (hasChangedTicketFields) {
        await writeTicketActivity(trx, {
          tenant,
          ticketId: id,
          eventType: TICKET_ACTIVITY_EVENT.UPDATED,
          entityType: TICKET_ACTIVITY_ENTITY.TICKET,
          actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: user.user_id },
          source: TICKET_ACTIVITY_SOURCE.UI,
          occurredAt: occurredAt,
          changes: structuredChanges,
        });
      }

      // Keep the ticket row's denormalized close flag aligned with the selected status.
      if (updateData.status_id !== undefined && updateData.status_id !== currentTicket.status_id) {
        const nextIsClosed = !!newStatus?.is_closed;
        await tenantScopedTable(trx, 'tickets', tenant)
          .where({ ticket_id: id })
          .update({ is_closed: nextIsClosed });
        updatedTicket.is_closed = nextIsClosed;
      }

      // Record closed_at / closed_by when transitioning to/from closed status
      if (newStatus?.is_closed && !oldStatus?.is_closed) {
        await tenantScopedTable(trx, 'tickets', tenant)
          .where({ ticket_id: id })
          .update({ closed_at: occurredAt, closed_by: user.user_id });
        updatedTicket.closed_at = occurredAt;
        updatedTicket.closed_by = user.user_id;
      } else if (!newStatus?.is_closed && oldStatus?.is_closed) {
        await tenantScopedTable(trx, 'tickets', tenant)
          .where({ ticket_id: id })
          .update({ closed_at: null, closed_by: null });
        updatedTicket.closed_at = null;
        updatedTicket.closed_by = null;
      }

      // A bundled child reopened through this update path has left the "closed
      // by master" state. Revert its active propagation row in the same
      // transaction so the ledger agrees with tickets.is_closed and a later
      // master close cannot collide with a stale row on the per-child unique
      // index. No-op when the child holds no active row.
      if (currentTicket.master_ticket_id && oldStatus?.is_closed && !newStatus?.is_closed) {
        await revertBundlePropagationForChild(trx, tenant, id, user.user_id);
      }

      // Auto-apply checklist templates when the ticket's targeting attributes
      // (board/category/subcategory/priority) changed. Idempotent per template.
      const checklistTargetingChanged =
        (updateData.board_id !== undefined && updateData.board_id !== currentTicket.board_id) ||
        (updateData.category_id !== undefined && updateData.category_id !== currentTicket.category_id) ||
        (updateData.subcategory_id !== undefined && updateData.subcategory_id !== currentTicket.subcategory_id) ||
        (updateData.priority_id !== undefined && updateData.priority_id !== currentTicket.priority_id);
      if (checklistTargetingChanged) {
        try {
          await applyMatchingChecklistTemplates(trx, tenant, {
            ticket_id: id,
          }, {
            actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: user.user_id },
            source: TICKET_ACTIVITY_SOURCE.UI,
          });
        } catch (error) {
          console.error('Failed to auto-apply checklist templates:', error);
        }
      }

      // Handle response_state changes
      const previousResponseState = currentTicket.response_state as TicketResponseState;
      let responseStateChanged = false;
      let responseTrigger: 'manual' | 'close' = 'manual';

      // If ticket is being closed and has a response state, clear it
      if (newStatus?.is_closed && !oldStatus?.is_closed && currentTicket.response_state) {
        // Clear response_state on close
        await tenantScopedTable(trx, 'tickets', tenant)
          .where({ ticket_id: id })
          .update({ response_state: null });
        updatedTicket.response_state = null;
        responseStateChanged = true;
        responseTrigger = 'close';
      }

      // Check if response_state was explicitly changed in the update
      if ('response_state' in updateData && updateData.response_state !== currentTicket.response_state) {
        responseStateChanged = true;
        responseTrigger = 'manual';
      }

      // Publish response state change event if needed
      if (responseStateChanged) {
        const newResponseState = updatedTicket.response_state as TicketResponseState;
        await publishResponseStateChangedEvent(
          tenant,
          id,
          user.user_id,
          previousResponseState,
          newResponseState,
          responseTrigger
        );
      }

      // Publish appropriate event based on the update
      if (newStatus?.is_closed && !oldStatus?.is_closed) {
        // Ticket was closed
        await publishWorkflowEvent({
          eventType: 'TICKET_CLOSED',
          payload: buildTicketClosedPayload({
            ticketId: id,
            userId: user.user_id,
            closedByUserId: user.user_id,
            closedAt: occurredAt,
            changes: structuredChanges,
            suppressContactNotifications,
            suppressInternalNotifications,
          }),
          ctx: workflowCtx,
          eventName: 'Ticket Closed',
          fromState: currentTicket.status_id,
          toState: updatedTicket.status_id,
        });

        // Track ticket resolved analytics
        captureAnalytics('ticket_resolved', {
          time_to_resolution: currentTicket.entered_at ?
            Math.round((Date.now() - new Date(currentTicket.entered_at).getTime()) / 1000 / 60) : 0, // minutes
          priority_id: updatedTicket.priority_id,
          category_id: updatedTicket.category_id,
          had_assignment: !!updatedTicket.assigned_to,
        }, user.user_id);
      } else if (updatedTicket.assigned_to && (
        updatedTicket.assigned_to !== currentTicket.assigned_to ||
        (updatedTicket.assigned_team_id && updatedTicket.assigned_team_id !== currentTicket.assigned_team_id)
      )) {
        // Ticket was assigned - userId should be the user being assigned, not the one making the update
        const newAssigneeId = updatedTicket.assigned_to;
        // Subscribers read routing/resources on a separate connection.
        registerAfterCommit(trx, () => publishWorkflowEvent({
          eventType: 'TICKET_ASSIGNED',
          payload: buildTicketAssignedPayload({
            ticketId: id,
            userId: newAssigneeId, // Legacy: assigned user
            assignedByUserId: user.user_id,
            assignedTeamId: updatedTicket.assigned_team_id !== currentTicket.assigned_team_id
              ? updatedTicket.assigned_team_id ?? undefined
              : undefined,
            previousAssigneeId: currentTicket.assigned_to ?? undefined,
            previousAssigneeType: currentTicket.assigned_to ? 'user' : undefined,
            newAssigneeId,
            newAssigneeType: 'user',
            assignedAt: occurredAt,
            changes: structuredChanges,
            suppressContactNotifications,
            suppressInternalNotifications,
          }),
          ctx: workflowCtx,
          eventName: 'Ticket Assigned',
        }), `TICKET_ASSIGNED ticket=${id}`);

        // Track ticket assignment analytics
        captureAnalytics('ticket_assigned', {
          was_reassignment: !!currentTicket.assigned_to,
          time_to_assignment: currentTicket.entered_at && !currentTicket.assigned_to ?
            Math.round((Date.now() - new Date(currentTicket.entered_at).getTime()) / 1000 / 60) : 0, // minutes
        }, user.user_id);
      } else {
        // Regular update
        await publishWorkflowEvent({
          eventType: 'TICKET_UPDATED',
          payload: buildTicketUpdatedPayload({
            ticketId: id,
            userId: user.user_id,
            updatedByUserId: user.user_id,
            changes: structuredChanges,
            suppressContactNotifications,
            suppressInternalNotifications,
          }),
          ctx: workflowCtx,
          eventName: 'Ticket Updated',
        });
      }

      // Track general ticket update analytics
      captureAnalytics('ticket_updated', {
        fields_updated: Object.keys(updateData),
        updated_priority: 'priority_id' in updateData,
        updated_status: 'status_id' in updateData,
        updated_category: 'category_id' in updateData || 'subcategory_id' in updateData,
        updated_assignment: 'assigned_to' in updateData,
      }, user.user_id);

      return updatedTicket;
    });

    return 'success';
  } catch (error) {
    if (error instanceof Error && error.message === 'suppressInternalNotifications requires suppressContactNotifications') {
      throw error;
    }
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error(error);
    throw error;
  }
});

export const getTickets = withAuth(async (user, { tenant }): Promise<ITicket[] | TicketActionError> => {
  try {
    const {knex} = await createTenantKnex();

    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view tickets');
      }

      const tickets = await Ticket.getAll(trx, tenant);
      // Convert dates and handle null fields
      const processedTickets = tickets.map((ticket: any): any => {
        const converted = convertDates(ticket);
        // Clean up null values for optional fields
        if (converted.priority_id === null) {
          converted.priority_id = undefined;
        }
        if (converted.itil_impact === null) {
          converted.itil_impact = undefined;
        }
        if (converted.itil_urgency === null) {
          converted.itil_urgency = undefined;
        }
        if (converted.itil_priority_level === null) {
          converted.itil_priority_level = undefined;
        }
        if (converted.estimated_hours === null) {
          converted.estimated_hours = undefined;
        }
        if (converted.due_date === null) {
          converted.due_date = undefined;
        }
        return converted;
      });
      return processedTickets as ITicket[];
    });

    return result;
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Failed to fetch tickets:', error);
    throw error;
  }
});

export const getTicketsForList = withAuth(async (user, { tenant }, filters: ITicketListFilters): Promise<ITicketListItem[] | TicketActionError> => {
  try {
    const validatedFilters = validateData(ticketListFiltersSchema, filters) as ITicketListFilters;
    const parsedStatusFilter = parseTicketStatusFilterValue(validatedFilters.statusId);
    const {knex: db} = await createTenantKnex();

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view tickets');
      }

      const requestCache = new RequestLocalAuthorizationCache();
      const authorizationSubject = await resolveAuthorizationSubject(trx, {
        tenant,
        user: user as IUserWithRoles,
        requestCache,
      });
      const contactVisibility = await resolveClientVisibility(trx, tenant, user as IUserWithRoles);
      const selectedBoardIds = contactVisibility === null ? [] : contactVisibility?.visibleBoardIds ?? undefined;
      const relationshipRules =
        contactVisibility === undefined ? [] : [{ template: 'contact_visibility' as const }];
      const authorizationKernel = createAuthorizationKernel({
        builtinProvider: new BuiltinAuthorizationKernelProvider({
          relationshipRules,
        }),
        bundleProvider: new BundleAuthorizationKernelProvider({
          resolveRules: async (input) => {
            try {
              return await resolveBundleNarrowingRulesForEvaluation(trx, input);
            } catch {
              return [];
            }
          },
        }),
        rbacEvaluator: async () => true,
      });

      const searchOrigins = validatedFilters.searchQuery
        ? await canSearchTicketOrigins(trx, tenant, user, requestCache, authorizationSubject) : false;
      const tenantFacade = tenantDb(trx, tenant);
      let query = tenantFacade.table('tickets as t')
      .select(
        't.*',
        's.name as status_name',
        'p.priority_name',
        // D8: the ticket's ITIL level is its priority's level, not the stored ticket column.
        'p.itil_priority_level as priority_itil_level',
        'c.board_name',
        'cat.category_name',
        'co.client_name as client_name',
        trx.raw("CONCAT(u.first_name, ' ', u.last_name) as entered_by_name"),
        trx.raw("CONCAT(au.first_name, ' ', au.last_name) as assigned_to_name")
      );
      tenantFacade.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
      tenantFacade.tenantJoin(query, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
      tenantFacade.tenantJoin(query, 'boards as c', 't.board_id', 'c.board_id', { type: 'left' });
      tenantFacade.tenantJoin(query, 'categories as cat', 't.category_id', 'cat.category_id', { type: 'left' });
      tenantFacade.tenantJoin(query, 'users as u', 't.entered_by', 'u.user_id', { type: 'left' });
      tenantFacade.tenantJoin(query, 'users as au', 't.assigned_to', 'au.user_id', { type: 'left' });
      tenantFacade.tenantJoin(query, 'clients as co', 't.client_id', 'co.client_id', { type: 'left' });

    // LEVERAGE: pattern ticket-filter-tag-text — the remaining legacy-key filters here (board, status, priority, category, client, search) are hand-built SQL; optimizedTicketActions compiles all of them through ticketFiltersToPredicates. Fold this list onto buildTicketListBaseQuery.
    // Apply filters
    if (validatedFilters.boardId) {
      query = query.where('t.board_id', validatedFilters.boardId);
    } else if (validatedFilters.boardFilterState !== 'all') {
      const boardSubquery = tenantScopedTable(trx, 'boards', tenant)
        .select('board_id')
        .where('is_inactive', validatedFilters.boardFilterState === 'inactive');

      query = query.whereIn('t.board_id', boardSubquery);
    }

    if (shouldApplyOpenOnlyStatusFilter(validatedFilters.statusId, validatedFilters.showOpenOnly)) {
      query = query.whereExists(
        tenantScopedTable(trx, 'statuses', tenant)
          .select('*')
          // LEVERAGE: pattern tenant-correlated-exists — correlate on the distribution column so Citus can co-locate the subquery
          .whereRaw('statuses.tenant = t.tenant')
          .andWhereRaw('statuses.status_id = t.status_id')
          .andWhere('statuses.is_closed', false)
      );
    } else if (parsedStatusFilter.kind === 'name') {
      query = query.where('s.name', parsedStatusFilter.statusName);
    } else if (parsedStatusFilter.kind === 'id') {
      query = query.where('t.status_id', parsedStatusFilter.statusId);
    }

    if (validatedFilters.priorityId && validatedFilters.priorityId !== 'all') {
      query = query.where('t.priority_id', validatedFilters.priorityId);
    }

    if (validatedFilters.categoryId) {
      if (validatedFilters.categoryId === 'no-category') {
        query = query.whereNull('t.category_id');
      } else if (validatedFilters.categoryId !== 'all') {
        query = query.where('t.category_id', validatedFilters.categoryId);
      }
    }

    if (validatedFilters.clientId) {
      query = query.where('t.client_id', validatedFilters.clientId);
    }

    if ((user as IUserWithRoles).user_type === 'client' && (user as IUserWithRoles).clientId) {
      query = query.where('t.client_id', (user as IUserWithRoles).clientId);
    }

    if (validatedFilters.searchQuery) {
      const searchTerm = `%${validatedFilters.searchQuery}%`;
      query = query.where(function(this: any) {
        this.where('t.title', 'ilike', searchTerm)
            .orWhere('t.ticket_number', 'ilike', searchTerm);
        if (searchOrigins) this.orWhereExists(
              tenantScopedTable(trx, 'external_entity_links as origin', tenant)
                .select('origin.link_id')
                .whereRaw('origin.tenant = t.tenant')
                .whereRaw('origin.entity_id = t.ticket_id')
                .where({ 'origin.entity_type': 'ticket', 'origin.relationship': 'origin', 'origin.portal_visible': true })
                .where('origin.external_id', 'ilike', searchTerm)
            );
      });
    }

    // Tag filtering goes through the predicate compiler on tag definition ids (path `tags`), the same
    // grammar the optimized list uses. Unknown texts resolve to nothing and match no tickets.
    if (validatedFilters.tags && validatedFilters.tags.length > 0) {
      const idsByText = await resolveTicketTagIdsByText(trx, tenant, validatedFilters.tags);
      const compiledTags = compileTicketTagIdsFilter(
        tenant,
        (validatedFilters.tags as string[]).map((text) => idsByText[text]).filter((id): id is string => !!id)
      );
      query = query.whereRaw(compiledTags.sql, compiledTags.bindings as Knex.RawBinding[]);
    }

    if (validatedFilters.assignedToMe) {
      const hasProjectRead = await hasPermission(user, 'project', 'read', trx);
      if (!hasProjectRead) {
        const callerUserId = (user as IUserWithRoles).user_id;
        const ticketResourceSubquery = tenantScopedTable(trx, 'ticket_resources', tenant)
          .select('ticket_id')
          .where('additional_user_id', callerUserId);
        const teamMemberSubquery = tenantScopedTable(trx, 'team_members', tenant)
          .select('team_id')
          .where('user_id', callerUserId);
        query = query.where(function(this: any) {
          this.where('t.assigned_to', callerUserId)
            .orWhereIn('t.ticket_id', ticketResourceSubquery)
            .orWhereIn('t.assigned_team_id', teamMemberSubquery);
        });
      }
    }

      const sortBy = validatedFilters.sortBy ?? 'entered_at';
      const sortDirection: 'asc' | 'desc' = validatedFilters.sortDirection ?? 'desc';
      const sortColumnMap: Record<string, { column?: string; rawExpression?: string }> = {
        ticket_number: { column: 't.ticket_number' },
        title: { column: 't.title' },
        status_name: { column: 's.name' },
        priority_name: { column: 'p.priority_name' },
        board_name: { column: 'c.board_name' },
        category_name: { column: 'cat.category_name' },
        client_name: { column: 'co.client_name' },
        entered_at: { column: 't.entered_at' },
        entered_by_name: { rawExpression: "COALESCE(CONCAT(u.first_name, ' ', u.last_name), '')" }
      };
      const selectedSort = sortColumnMap[sortBy] || sortColumnMap.entered_at;

      const tickets = await query
        .modify(queryBuilder => {
          if (selectedSort.rawExpression) {
            queryBuilder.orderByRaw(`${selectedSort.rawExpression} ${sortDirection}`);
          } else if (selectedSort.column) {
            queryBuilder.orderBy(selectedSort.column, sortDirection);
          } else {
            queryBuilder.orderBy('t.entered_at', sortDirection);
          }
        })
        .orderBy('t.ticket_id', 'desc');


      const decisions = await Promise.all(
        tickets.map((ticket: any) =>
          authorizationKernel.authorizeResource({
            subject: authorizationSubject,
            resource: {
              type: 'ticket',
              action: 'read',
              id: ticket.ticket_id,
            },
            record: toTicketAuthorizationRecord(ticket),
            selectedBoardIds,
            contactVisibility,
            requestCache,
            knex: trx,
          })
        )
      );
      // A redaction that hides the ticket's identity hides the ticket, as on REST.
      const authorizedTickets = tickets.flatMap((ticket: any, index: number) => {
        const redactedFields: string[] = decisions[index]?.redactedFields ?? [];
        return decisions[index]?.allowed && projectReadableRecord('ticket', ticket, redactedFields)
          ? [{ ticket, redactedFields }]
          : [];
      });

      // Transform and validate the data. The projection runs on the mapped row, so a display
      // default ('Unknown') is never emitted in place of a redacted field.
      const ticketListItems = authorizedTickets.flatMap(({ ticket, redactedFields }: { ticket: any; redactedFields: string[] }): ITicketListItem[] => {
        const {
          status_id,
          priority_id,
          board_id,
          category_id,
          entered_by,
          status_name,
          priority_name,
          board_name,
          category_name,
          client_name,
          entered_by_name,
          assigned_to_name,
          priority_itil_level,
          ...rest
        } = ticket;

        const item: ITicketListItem = {
          status_id: status_id || null,
          priority_id: priority_id || null,
          board_id: board_id || null,
          category_id: category_id || null,
          entered_by: entered_by || null,
          status_name: status_name || 'Unknown',
          priority_name: priority_name || 'Unknown',
          board_name: board_name || 'Unknown',
          category_name: category_name || 'Unknown',
          client_name: client_name || 'Unknown',
          entered_by_name: entered_by_name || 'Unknown',
          assigned_to_name: assigned_to_name || 'Unknown',
          ...convertDates(rest),
          // Convert null ITIL fields to undefined for proper type compatibility
          itil_impact: rest.itil_impact === null || rest.itil_impact === undefined ? undefined : rest.itil_impact,
          itil_urgency: rest.itil_urgency === null || rest.itil_urgency === undefined ? undefined : rest.itil_urgency,
          itil_priority_level: priority_itil_level === null || priority_itil_level === undefined ? undefined : priority_itil_level,
          // Convert null optional fields to undefined for proper type compatibility
          estimated_hours: rest.estimated_hours === null || rest.estimated_hours === undefined ? undefined : rest.estimated_hours,
          due_date: rest.due_date === null || rest.due_date === undefined ? undefined : rest.due_date
        };
        const readable = projectReadableRecord('ticket', item, redactedFields);
        return readable ? [readable] : [];
      });

      return ticketListItems as ITicketListItem[];
    });

    return result;
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Failed to fetch tickets:', error);
    throw error;
  }
});

// LEVERAGE: pattern guarded-comment-write — addTicketComment used to carry its own copy of the comment insert
// (and lacked record authz / author_type / client guards). All ticket comment writes should go through
// addTicketCommentInTransaction so the guards live in exactly one place.
export const addTicketComment = withAuth(async (
  user,
  { tenant },
  ticketId: string,
  comment: string,
  isInternal: boolean,
  emailRecipients?: CommentEmailRecipientsInput | null,
  audienceId?: NativeCommentAudience | null,
): Promise<void | TicketActionError> => {
  try {
    const {knex: db} = await createTenantKnex();

    await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'update', trx)) {
        throw new Error('Permission denied: Cannot add comment');
      }

      // Single guarded write path: record-level authz, author_type derived from the user,
      // client callers cannot create internal comments, plus the shared side effects.
      await addTicketCommentInTransaction(trx, user as IUserWithRoles, tenant, {
        ticketId,
        content: comment,
        isInternal,
        isResolution: false,
        emailRecipients,
        audienceId,
      });
    });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Failed to add ticket comment:', error);
    throw error;
  }
});

async function performTicketDelete(
  trx: Knex.Transaction,
  ticketId: string,
  tenant: string,
  user: IUserWithRoles
): Promise<void> {
  await authorizeTicketRecordAccessConcealed({ trx, tenant, user, ticketId, action: 'delete' });

  const ticket = await tenantScopedTable(trx, 'tickets', tenant)
    .where({
      ticket_id: ticketId
    })
    .first();

  if (!ticket) {
    throw new Error('Ticket not found');
  }

  // Clean up every child row that references the ticket (shared with the REST
  // API delete path in TicketService) before deleting the ticket itself.
  await deleteTicketChildRecords(trx, ticketId, tenant, ticket);

  await tenantScopedTable(trx, 'tickets', tenant)
    .where({ ticket_id: ticketId })
    .delete();

  await publishEvent({
    eventType: 'TICKET_DELETED',
    payload: {
      tenantId: tenant,
      ticketId: ticketId,
      userId: user.user_id
    }
  });

  captureAnalytics('ticket_deleted', {
    was_resolved: !!ticket.closed_at,
    had_comments: false,
    age_in_days: ticket.entered_at ?
      Math.round((Date.now() - new Date(ticket.entered_at).getTime()) / 1000 / 60 / 60 / 24) : 0,
  }, user.user_id);
}

export const deleteTicket = withAuth(async (
  user,
  { tenant },
  ticketId: string
): Promise<DeletionValidationResult & { success: boolean; deleted?: boolean }> => {
  try {
    const { knex } = await createTenantKnex();
    await authorizeTicketRecordAccessConcealed({ trx: knex, tenant, user, ticketId, action: 'delete' });
    const result = await deleteEntityWithValidation('ticket', ticketId, knex, tenant, async (trx, tenantId) => {
      await performTicketDelete(trx, ticketId, tenantId, user);
    });

    if (result.deleted) {
      try {
        const cancelSla = getSlaCancellationHook();
        if (cancelSla) {
          await cancelSla(tenant, ticketId);
        }
      } catch (error) {
        console.warn('[deleteTicket] Failed to cancel SLA backend workflow:', error);
      }

      revalidatePath('/msp/tickets');
    }

    return {
      ...result,
      success: result.deleted === true,
      deleted: result.deleted
    };
  } catch (error: unknown) {
    console.error('Failed to delete ticket:', error);
    return {
      success: false,
      canDelete: false,
      code: 'VALIDATION_FAILED',
      message: await ticketBulkFailureMessage(error, 'Failed to delete ticket'),
      dependencies: [],
      alternatives: []
    };
  }
});

export const deleteTickets = withAuth(async (user, { tenant }, ticketIds: string[]): Promise<{
  deletedIds: string[];
  failed: Array<{ ticketId: string; message: string }>;
}> => {
  const uniqueIds = Array.from(new Set(ticketIds.filter(id => !!id)));

  if (uniqueIds.length === 0) {
    return { deletedIds: [], failed: [] };
  }

  const deletedIds: string[] = [];
  const failed: Array<{ ticketId: string; message: string }> = [];
  const { knex: ticketKnex } = await createTenantKnex();

  for (const ticketId of uniqueIds) {
    try {
      await authorizeTicketRecordAccessConcealed({
        trx: ticketKnex,
        tenant,
        user,
        ticketId,
        action: 'delete',
      });
      const result = await deleteEntityWithValidation('ticket', ticketId, ticketKnex, tenant, async (trx, tenantId) => {
        await performTicketDelete(trx, ticketId, tenantId, user);
      });

      if (result.deleted) {
        try {
          const cancelSla = getSlaCancellationHook();
          if (cancelSla) {
            await cancelSla(tenant, ticketId);
          }
        } catch (error) {
          console.warn('[deleteTickets] Failed to cancel SLA backend workflow:', error);
        }
        deletedIds.push(ticketId);
      } else {
        failed.push({
          ticketId,
          message: result.message || 'Ticket could not be deleted'
        });
      }
    } catch (error: unknown) {
      console.error(`Failed to delete ticket ${ticketId}:`, error);
      failed.push({
        ticketId,
        message: await ticketBulkFailureMessage(error, 'Failed to delete ticket')
      });
    }
  }

  if (deletedIds.length > 0) {
    revalidatePath('/msp/tickets');
  }

  return { deletedIds, failed };
});

export const moveTicketsToBoard = withAuth(async (
  user,
  { tenant },
  ticketIds: string[],
  destinationBoardId: string,
  destinationStatusId: string,
  options: TicketNotificationSuppressionOptions = {}
): Promise<{
  movedIds: string[];
  failed: Array<{ ticketId: string; message: string }>;
}> => {
  assertAllowedTicketUpdateOptions(options, TICKET_NOTIFICATION_OPTION_KEYS);
  const uniqueIds = Array.from(new Set(ticketIds.filter((id) => !!id)));

  if (uniqueIds.length === 0) {
    return { movedIds: [], failed: [] };
  }

  const { knex: ticketKnex } = await createTenantKnex();

  const { tenant: tenantAlias } = { tenant };
  const movedIds: string[] = [];
  const failed: Array<{ ticketId: string; message: string }> = [];

  let resolvedStatusId = destinationStatusId;

  try {
    resolvedStatusId = await withTransaction(ticketKnex, async (trx: Knex.Transaction) => {
      await assertBoardAcceptsTickets(trx, tenantAlias, destinationBoardId);

      if (!destinationStatusId) {
        const defaultStatusId = await TicketModel.getDefaultStatusId(tenantAlias, trx, destinationBoardId);
        if (!defaultStatusId) {
          throw new Error('No default ticket status configured for the selected board');
        }
        return defaultStatusId;
      }

      const statusValidation = await TicketModel.validateStatusBelongsToBoard(
        destinationStatusId,
        destinationBoardId,
        tenantAlias,
        trx
      );

      if (!statusValidation.valid) {
        throw new Error(statusValidation.error || 'Invalid destination status');
      }

      return destinationStatusId;
    });
  } catch (error: unknown) {
    const message = await ticketBulkFailureMessage(error, 'Destination board or status is invalid');
    return {
      movedIds: [],
      failed: uniqueIds.map((ticketId) => ({ ticketId, message })),
    };
  }

  for (const ticketId of uniqueIds) {
    try {
      const currentTicket = await withTransaction(ticketKnex, async (trx: Knex.Transaction) => (
        tenantScopedTable(trx, 'tickets', tenantAlias)
          .where({ ticket_id: ticketId })
          .first()
      ));

      if (!currentTicket) {
        throw new Error('Ticket not found');
      }

      // The category is not cleared here: the shared patch rule decides it. A move between two
      // ITIL boards keeps the category by meaning (the destination board's copy of the same
      // standard category, R2/F089); any other move clears it, because it belonged to the board
      // the ticket is leaving. A ticket whose priority does not fit the destination is refused and
      // reported for that ticket alone (R6).
      const updateData: Partial<ITicket> = {
        board_id: destinationBoardId,
        status_id: resolvedStatusId,
      };

      // A refusal comes back as a returned field error, not a throw: report it for this ticket
      // instead of counting it as moved (R6).
      const result = await updateTicketWithCache(ticketId, updateData, options);
      if (isTicketActionError(result)) {
        throw result;
      }

      movedIds.push(ticketId);
    } catch (error: unknown) {
      failed.push({
        ticketId,
        message: await ticketBulkFailureMessage(error, 'Failed to move ticket'),
      });
    }
  }

  if (movedIds.length > 0) {
    revalidatePath('/msp/tickets');
  }

  return { movedIds, failed };
});

export type BulkTicketAssignSelection =
  | { kind: 'user'; userId: string | null }
  | { kind: 'team'; teamId: string };

export const bulkAssignTickets = withAuth(async (
  user,
  { tenant },
  ticketIds: string[],
  selection: BulkTicketAssignSelection,
  options: TicketNotificationSuppressionOptions = {},
): Promise<{
  updatedIds: string[];
  failed: Array<{ ticketId: string; message: string }>;
}> => {
  assertAllowedTicketUpdateOptions(options, TICKET_NOTIFICATION_OPTION_KEYS);
  const uniqueIds = Array.from(new Set(ticketIds.filter((id) => !!id)));

  if (uniqueIds.length === 0) {
    return { updatedIds: [], failed: [] };
  }

  // Authorize once up front. The team helpers and the per-ticket update each still
  // verify permission internally, but this entry check avoids any mutation.
  const { knex } = await createTenantKnex();
  if (!(await hasPermission(user, 'ticket', 'update', knex))) {
    return {
      updatedIds: [],
      failed: ticketBulkFailuresForAll(uniqueIds, 'Permission denied: Cannot update tickets'),
    };
  }

  const updatedIds: string[] = [];
  const failed: Array<{ ticketId: string; message: string }> = [];

  for (const ticketId of uniqueIds) {
    try {
      if (selection.kind === 'team') {
        // Canonical team flow: sets assigned_team_id + the team lead as primary assignee and
        // records team members as `team_member` resources, so the team badge/filter persists.
        const result = await assignTeamToTicket(ticketId, selection.teamId, options);
        if (isTicketActionError(result)) {
          throw result;
        }
      } else {
        // Assigning to a single user clears any team assignment (and its team_member resources)
        // first so a stale assigned_team_id / team badge isn't left behind.
        const result = await removeTeamFromTicket(ticketId, { mode: 'remove_all' });
        if (isTicketActionError(result)) {
          throw result;
        }
        await withTransaction(knex, (trx: Knex.Transaction) =>
          updateTicketInTransaction(trx, user as IUserWithRoles, tenant, ticketId, { assigned_to: selection.userId }, options),
        );
      }
      updatedIds.push(ticketId);
    } catch (error: unknown) {
      failed.push({
        ticketId,
        message: await ticketBulkFailureMessage(error, 'Failed to assign ticket'),
      });
    }
  }

  if (updatedIds.length > 0) {
    revalidatePath('/msp/tickets');
  }

  return { updatedIds, failed };
});

export const bulkAddTagsToTickets = withAuth(async (
  user,
  { tenant },
  ticketIds: string[],
  tagTexts: string[],
): Promise<{
  updatedIds: string[];
  failed: Array<{ ticketId: string; message: string }>;
}> => {
  const uniqueIds = Array.from(new Set(ticketIds.filter((id) => !!id)));
  const normalizedTexts = Array.from(
    new Set(tagTexts.map((t) => t.trim()).filter((t) => t.length > 0)),
  );

  if (uniqueIds.length === 0 || normalizedTexts.length === 0) {
    return { updatedIds: [], failed: [] };
  }

  if (!isMspPrincipalUserType(user.user_type)) {
    return {
      updatedIds: [],
      failed: ticketBulkFailuresForAll(uniqueIds, 'Permission denied: operation not available in client portal'),
    };
  }

  const { knex } = await createTenantKnex();
  try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      if (!(await hasPermission(user, 'ticket', 'update', trx))) {
        throw new Error('Permission denied: Cannot update tickets');
      }
      if (!(await hasPermission(user, 'tag', 'create', trx))) {
        throw new Error('Permission denied: Cannot create tags');
      }

      // Authorize the complete target set before reading or mutating tag state.
      for (const ticketId of uniqueIds) {
        await authorizeTicketRecordAccess({ trx, tenant, user: user as IUserWithRoles, ticketId, action: 'update' });
      }

      const existingTags = await TagMapping.getByEntities(trx, tenant, uniqueIds, 'ticket');
      const existingTextsByTicket = new Map<string, string[]>();
      for (const tag of existingTags) {
        const texts = existingTextsByTicket.get(tag.tagged_id) ?? [];
        texts.push(tag.tag_text);
        existingTextsByTicket.set(tag.tagged_id, texts);
      }

      await bulkApplyTagsToEntities(
        trx,
        tenant,
        'ticket',
        uniqueIds.map((entityId) => ({
          entityId,
          newTexts: normalizedTexts,
          existingTexts: existingTextsByTicket.get(entityId) ?? [],
        })),
      );
    });
  } catch (error: unknown) {
    const message = error instanceof Error && error.message.startsWith('Permission denied')
      ? error.message
      : await ticketBulkFailureMessage(error, 'Failed to add tags to tickets');
    return { updatedIds: [], failed: ticketBulkFailuresForAll(uniqueIds, message) };
  }

  if (uniqueIds.length > 0) {
    revalidatePath('/msp/tickets');
  }

  return { updatedIds: uniqueIds, failed: [] };
});

export const bulkUpdateTicketDueDate = withAuth(async (
  user,
  { tenant },
  ticketIds: string[],
  dueDate: string | null,
  options: TicketNotificationSuppressionOptions = {},
): Promise<{
  updatedIds: string[];
  failed: Array<{ ticketId: string; message: string }>;
}> => {
  assertAllowedTicketUpdateOptions(options, TICKET_NOTIFICATION_OPTION_KEYS);
  const uniqueIds = Array.from(new Set(ticketIds.filter((id) => !!id)));

  if (uniqueIds.length === 0) {
    return { updatedIds: [], failed: [] };
  }

  // Authorize once up front instead of paying a permission lookup per ticket.
  const { knex } = await createTenantKnex();
  if (!(await hasPermission(user, 'ticket', 'update', knex))) {
    return {
      updatedIds: [],
      failed: ticketBulkFailuresForAll(uniqueIds, 'Permission denied: Cannot update tickets'),
    };
  }

  const updatedIds: string[] = [];
  const failed: Array<{ ticketId: string; message: string }> = [];

  // Per-ticket transactions preserve partial success: one bad ticket fails alone.
  for (const ticketId of uniqueIds) {
    try {
      await withTransaction(knex, (trx: Knex.Transaction) =>
        updateTicketInTransaction(trx, user as IUserWithRoles, tenant, ticketId, { due_date: dueDate } as Partial<ITicket>, options),
      );
      updatedIds.push(ticketId);
    } catch (error: unknown) {
      failed.push({
        ticketId,
        message: await ticketBulkFailureMessage(error, 'Failed to update due date'),
      });
    }
  }

  if (updatedIds.length > 0) {
    revalidatePath('/msp/tickets');
  }

  return { updatedIds, failed };
});

export const bulkUpdateTicketStatus = withAuth(async (
  user,
  { tenant },
  ticketIds: string[],
  statusId: string,
  options: TicketBulkStatusOptions = {},
): Promise<{
  updatedIds: string[];
  failed: Array<{ ticketId: string; message: string; closeRuleFailures?: CloseRuleFailure[] }>;
}> => {
  assertAllowedTicketUpdateOptions(options, TICKET_BULK_STATUS_OPTION_KEYS);
  const uniqueIds = Array.from(new Set(ticketIds.filter((id) => !!id)));

  if (uniqueIds.length === 0) {
    return { updatedIds: [], failed: [] };
  }

  // MSP bulk status write surface. Reject client-portal callers before the
  // permission lookup or any per-ticket transaction, mirroring updateTicket.
  if (user.user_type !== 'internal') {
    return {
      updatedIds: [],
      failed: ticketBulkFailuresForAll(uniqueIds, 'Permission denied: operation not available in client portal'),
    };
  }

  // Authorize once up front instead of paying a permission lookup per ticket.
  const { knex } = await createTenantKnex();
  if (!(await hasPermission(user, 'ticket', 'update', knex))) {
    return {
      updatedIds: [],
      failed: ticketBulkFailuresForAll(uniqueIds, 'Permission denied: Cannot update tickets'),
    };
  }

  const updatedIds: string[] = [];
  const failed: Array<{ ticketId: string; message: string; closeRuleFailures?: CloseRuleFailure[] }> = [];

  const { resolutionComment, ...statusOptions } = options;

  // A bulk close may carry one resolution, written per ticket ahead of the
  // status change so boards that gate closing on a resolution comment see it.
  // Dropped outright when the target status does not close, so an ordinary
  // bulk status change can never mint resolutions.
  let resolutionContent: string | null = null;
  const resolutionText = resolutionComment?.text?.trim();
  if (resolutionText) {
    const targetStatus = await tenantScopedTable(knex, 'statuses', tenant)
      .where({ status_id: statusId })
      .first();
    if (targetStatus?.is_closed) {
      resolutionContent = JSON.stringify(createTicketRichTextParagraph(resolutionText));
    }
  }

  // Per-ticket transactions preserve partial success: one bad ticket fails alone.
  // The resolution comment and the status change share that one transaction, so a
  // failed close rolls the comment (and its after-commit notifications/events) back
  // and a retry does not stack a second resolution comment.
  for (const ticketId of uniqueIds) {
    let phase = 'status' as 'resolution' | 'status';
    try {
      await withTransaction(knex, async (trx: Knex.Transaction) => {
        let closingCommentIds: string[] | undefined;
        if (resolutionContent) {
          phase = 'resolution';
          const resolution = await addTicketCommentInTransaction(trx, user as IUserWithRoles, tenant, {
            ticketId,
            content: resolutionContent,
            isInternal: resolutionComment?.isInternal === true,
            isResolution: true,
            closesTicket: true,
            notificationSuppression: {
              suppressContactNotifications: statusOptions.suppressContactNotifications,
              suppressInternalNotifications: statusOptions.suppressInternalNotifications,
            },
          });
          // This bulk close wrote that resolution and suppressed its comment email, so the close
          // email is the message that carries it — named on the event, per ticket.
          if (resolution?.comment_id) closingCommentIds = [resolution.comment_id];
          phase = 'status';
        }

        await updateTicketInTransaction(trx, user as IUserWithRoles, tenant, ticketId, { status_id: statusId }, {
          ...statusOptions,
          ...(closingCommentIds ? { closingCommentIds } : {}),
        });
      });
      updatedIds.push(ticketId);
    } catch (error: unknown) {
      failed.push({
        ticketId,
        message: error instanceof TicketCloseValidationError
          ? error.message
          : await ticketBulkFailureMessage(
              error,
              phase === 'resolution' ? 'Failed to add resolution comment' : 'Failed to update status',
            ),
        closeRuleFailures: error instanceof TicketCloseValidationError ? error.failures : undefined,
      });
    }
  }

  if (updatedIds.length > 0) {
    revalidatePath('/msp/tickets');
  }

  return { updatedIds, failed };
});

export const bulkUpdateTicketPriority = withAuth(async (
  user,
  { tenant },
  ticketIds: string[],
  priorityId: string,
  options: TicketNotificationSuppressionOptions = {},
): Promise<{
  updatedIds: string[];
  failed: Array<{ ticketId: string; message: string }>;
}> => {
  assertAllowedTicketUpdateOptions(options, TICKET_NOTIFICATION_OPTION_KEYS);
  const uniqueIds = Array.from(new Set(ticketIds.filter((id) => !!id)));

  if (uniqueIds.length === 0) {
    return { updatedIds: [], failed: [] };
  }

  // Authorize once up front instead of paying a permission lookup per ticket.
  const { knex } = await createTenantKnex();
  if (!(await hasPermission(user, 'ticket', 'update', knex))) {
    return {
      updatedIds: [],
      failed: ticketBulkFailuresForAll(uniqueIds, 'Permission denied: Cannot update tickets'),
    };
  }

  const updatedIds: string[] = [];
  const failed: Array<{ ticketId: string; message: string }> = [];

  // Per-ticket transactions preserve partial success: one bad ticket fails alone.
  for (const ticketId of uniqueIds) {
    try {
      await withTransaction(knex, (trx: Knex.Transaction) =>
        updateTicketInTransaction(trx, user as IUserWithRoles, tenant, ticketId, { priority_id: priorityId }, options),
      );
      updatedIds.push(ticketId);
    } catch (error: unknown) {
      failed.push({
        ticketId,
        message: await ticketBulkFailureMessage(error, 'Failed to update priority'),
      });
    }
  }

  if (updatedIds.length > 0) {
    revalidatePath('/msp/tickets');
  }

  return { updatedIds, failed };
});

export const getScheduledHoursForTicket = withAuth(async (user, { tenant }, ticketId: string): Promise<IAgentSchedule[] | TicketActionError> => {
  try {
    const {knex: db} = await createTenantKnex();

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view ticket schedule');
      }

      try {
        await authorizeTicketRecordAccess({
          trx,
          tenant,
          user: user as IUserWithRoles,
          ticketId,
          action: 'read',
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Ticket not found') {
          throw new Error('Permission denied: Cannot access ticket');
        }
        throw error;
      }

      // Query schedule entries for the ticket
      const tenantFacade = tenantDb(trx, tenant);
      const scheduleEntriesQuery = tenantFacade.table('schedule_entries as se')
      .select(
        'se.*',
        'sea.user_id'
      )
      .where({
        'se.work_item_id': ticketId,
        'se.work_item_type': 'ticket'
      });
      tenantFacade.tenantJoin(
        scheduleEntriesQuery,
        'schedule_entry_assignees as sea',
        'se.entry_id',
        'sea.entry_id',
        { type: 'left' }
      );
      const scheduleEntries = await scheduleEntriesQuery;

    // Calculate scheduled hours per agent
    const agentSchedules: Record<string, number> = {};

    scheduleEntries.forEach((entry: any) => {
      const userId = entry.user_id;
      if (!userId) {
        return;
      }

      const startTime = new Date(entry.scheduled_start);
      const endTime = new Date(entry.scheduled_end);
      const durationMs = endTime.getTime() - startTime.getTime();
      const durationMinutes = Math.ceil(durationMs / (1000 * 60));

      if (!agentSchedules[userId]) {
        agentSchedules[userId] = 0;
      }

      agentSchedules[userId] += durationMinutes;
    });

    const result: IAgentSchedule[] = Object.entries(agentSchedules).map(([userId, minutes]) => ({
      userId,
      minutes
    }));

      return result;
    });

    return result;
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error('Error fetching scheduled hours:', error);
    throw error;
  }
});

export type DetailedTicket = ITicket & {
  tenant: string;
  status_name: string;
  is_closed: boolean;
  ticket_origin: ResolvedTicketOrigin;
  board_name?: string;
  assigned_to_first_name?: string;
  assigned_to_last_name?: string;
  assigned_to_name?: string;
  contact_name?: string;
  client_name?: string;

  additionalAgents?: ITicketResource[];
  /**
   * Assignable-agent directory, allow-listed user columns only (never credential material).
   * Omitted for client-portal principals, who have no use for the MSP agent directory.
   */
  availableAgents?: TicketAgentOption[];
};

export type TicketAgentOption = Pick<IUserWithRoles, AllowlistedUserField>;

export const getTicketById = withAuth(async (user, { tenant }, id: string): Promise<DetailedTicket> => {
  try {
    const {knex: db} = await createTenantKnex();

    const result = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view ticket');
      }


    type TicketQueryResult = ITicket & {
      status_name: string;
      is_closed: boolean;
      board_name?: string;
      assigned_to_first_name?: string;
      assigned_to_last_name?: string;
      entered_by_user_type?: string | null;
      contact_name?: string;
      client_name?: string;
    };

      const tenantFacade = tenantDb(trx, tenant);
      const ticketQuery = tenantFacade.table<TicketQueryResult>('tickets as t')
      .select(
        't.*',
        'p.itil_priority_level as itil_priority_level',
        's.name as status_name',
        's.is_closed',
        'ch.board_name as board_name',
        'u_assignee.first_name as assigned_to_first_name',
        'u_assignee.last_name as assigned_to_last_name',
        'u_creator.user_type as entered_by_user_type',
        'ct.full_name as contact_name',
        'co.client_name',
        'src.ticket_number as duplicated_from_ticket_number',
        'tt.name as created_from_template_name'
      );
      tenantFacade.tenantJoin(ticketQuery, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' });
      tenantFacade.tenantJoin(ticketQuery, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' });
      tenantFacade.tenantJoin(ticketQuery, 'boards as ch', 't.board_id', 'ch.board_id', { type: 'left' });
      tenantFacade.tenantJoin(ticketQuery, 'users as u_assignee', 't.assigned_to', 'u_assignee.user_id', { type: 'left' });
      tenantFacade.tenantJoin(ticketQuery, 'users as u_creator', 't.entered_by', 'u_creator.user_id', { type: 'left' });
      tenantFacade.tenantJoin(ticketQuery, 'contacts as ct', 't.contact_name_id', 'ct.contact_name_id', { type: 'left' });
      tenantFacade.tenantJoin(ticketQuery, 'clients as co', 't.client_id', 'co.client_id', { type: 'left' });
      tenantFacade.tenantJoin(ticketQuery, 'tickets as src', 't.duplicated_from_ticket_id', 'src.ticket_id', { type: 'left' });
      tenantFacade.tenantJoin(ticketQuery, 'ticket_templates as tt', 't.created_from_template_id', 'tt.template_id', { type: 'left' });
      const ticket: TicketQueryResult | undefined = await ticketQuery
      .where('t.ticket_id', id)
      .first();

      if (!ticket) {
        throw new Error('Ticket not found');
      }

      const ticketRead = await decideTicketRead(trx, tenant, user as IUserWithRoles, ticket);
      if (!ticketRead.allowed) {
        throw new Error('Permission denied: Cannot view ticket');
      }

      // Client-portal principals are admitted to their own ticket but do not receive the MSP
      // agent directory, so the users table is not queried for them at all.
      const includeAgentDirectory = !isClientUserType(user.user_type);

      // Fetch additional resources and available agents in parallel
      const seatAssigneeAudience = includeAgentDirectory
        ? await resolveSeatAssigneeAudience(trx, tenant, user)
        : null;
      const [additionalAgents, agentRows] = await Promise.all([
        tenantScopedTable(trx, 'ticket_resources', tenant)
          .where({
            ticket_id: id
          }),
        includeAgentDirectory
          ? restrictToSeatAudience(
              projectResponseUsers(tenantScopedTable(trx, 'users', tenant)).where({ is_inactive: false }),
              seatAssigneeAudience
            )
              .orderBy('first_name', 'asc')
              .then(sanitizeResponseUsers)
          : Promise.resolve(undefined)
      ]);
      const availableAgents: TicketAgentOption[] | undefined = agentRows;


    const assigned_to_name = (ticket.assigned_to_first_name || ticket.assigned_to_last_name)
      ? `${ticket.assigned_to_first_name || ''} ${ticket.assigned_to_last_name || ''}`.trim()
      : undefined;

    const detailedTicket: DetailedTicket = {
      ...ticket,
      tenant: tenant,
      status_name: ticket.status_name || 'Unknown',
      is_closed: ticket.is_closed || false,
      ticket_origin: getTicketOrigin(ticket),
      board_name: ticket.board_name || undefined,
      assigned_to_name: assigned_to_name,
      contact_name: ticket.contact_name || undefined,
      client_name: ticket.client_name || undefined,
      additionalAgents: additionalAgents,
      ...(availableAgents ? { availableAgents } : {}),
    };

    delete (detailedTicket as any).assigned_to_first_name;
    delete (detailedTicket as any).assigned_to_last_name;
    delete (detailedTicket as any).entered_by_user_type;

    // Track ticket view analytics
    captureAnalytics('ticket_viewed', {
      ticket_id: id,
      status_id: ticket.status_id,
      status_name: ticket.status_name,
      is_closed: ticket.is_closed,
      priority_id: ticket.priority_id,
      category_id: ticket.category_id,
      board_id: ticket.board_id,
      assigned_to: ticket.assigned_to,
      client_id: ticket.client_id,
      has_additional_agents: additionalAgents.length > 0,
      additional_agent_count: additionalAgents.length,
      view_source: 'ticket_by_id'
    }, user.user_id);

      // Fields the decision redacts are omitted the way the REST ticket endpoints omit them;
      // a redaction that hides the ticket's identity hides the ticket.
      const readableTicket = projectReadableRecord('ticket', convertDates(detailedTicket), ticketRead.redactedFields);
      if (!readableTicket) {
        throw new Error('Permission denied: Cannot view ticket');
      }
      return readableTicket;
    });

    return result;
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected as never;
    }
    console.error('Failed to fetch ticket:', error);
    throw error;
  }
});

/**
 * Get appointment requests linked to a specific ticket.
 * Local query to avoid circular dependency with the scheduling package.
 */
export const getTicketAppointmentRequests = withAuth(async (
  user,
  { tenant },
  ticketId: string
): Promise<{ success: boolean; data?: any[]; error?: string }> => {
  try {
    const { knex: db } = await createTenantKnex();

    const requests = await withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied');
      }

      try {
        await authorizeTicketRecordAccess({
          trx,
          tenant,
          user: user as IUserWithRoles,
          ticketId,
          action: 'read',
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Ticket not found') {
          throw new Error('Permission denied: Cannot access ticket');
        }
        throw error;
      }

      const tenantFacade = tenantDb(trx, tenant);
      const appointmentQuery = tenantFacade.table('appointment_requests as ar');
      tenantFacade.tenantJoin(
        appointmentQuery,
        'service_catalog as sc',
        'ar.service_id',
        'sc.service_id',
        { type: 'left' }
      );
      return await appointmentQuery
        .where('ar.ticket_id', ticketId)
        .select(
          'ar.*',
          'sc.service_name'
        )
        .orderBy('ar.created_at', 'desc');
    });

    return { success: true, data: requests };
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      const candidate = (await localizeActionError(expected)) as unknown as {
        actionError?: unknown;
        permissionError?: unknown;
      };
      return {
        success: false,
        error: typeof candidate.permissionError === 'string'
          ? candidate.permissionError
          : String(candidate.actionError ?? 'Failed to fetch appointment requests.'),
      };
    }
    console.error('Error fetching ticket appointment requests:', error);
    return { success: false, error: 'Failed to fetch appointment requests.' };
  }
});
