'use server';

import { mainStreamCommentCondition, mainStreamCommentSql } from '@alga-psa/shared/lib/commentAudience';
import { canSearchTicketOrigins } from '@alga-psa/authorization/ticketSearchAuthorization';
import { restrictTicketOriginSearch } from '@alga-psa/shared/lib/tickets/restrictTicketOriginSearch';
import { contactCommentEmailEnabled } from '@alga-psa/shared/lib/tickets/ticketEmailNotificationGate';
import { prepareTicketResourceReassignment } from '@alga-psa/db/reassignTicketResources';
import { dropTicketTeamOnUnassignment, applyTicketTeamColumnChange } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { TicketBundleAssignmentLockedError } from '@alga-psa/shared/lib/tickets/assertImplicitTeamAssignmentUnlocked';
import { deriveSearchIdentifierMatch } from '@alga-psa/shared/ticketClients/searchIdentifier';
import { assertHumanWorkAssignee } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import {
  assertActorMayAssign,
  resolveSeatAssigneeAudience,
  restrictToSeatAudience,
} from '@alga-psa/shared/lib/humanWork/seatAssigneeAudience';
import { keepThisClientsSeatTechnicians, resolveTicketSeatContext } from '@alga-psa/shared/lib/humanWork/ticketSeatContext';
import { resolveSeatEffortSummary } from '@alga-psa/shared/lib/humanWork/seatEffortSummary';
import { attachRetainedCategoryFilterIds, listCategoriesForBoard } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { standardCategoryFilterOptions } from '@alga-psa/shared/lib/tickets/standardCategoryFilterOptions';
import { attachThreadAudiences } from './comment-actions/commentAudienceRead';
import {
  isClientUserType,
  isMspPrincipalUserType,
  USER_RESPONSE_FIELD_NAMES,
  sanitizeUserForResponse,
  type SafeApiUser,
} from '@alga-psa/types';
import { resolveTicketMutationCollaborator, type TicketMutationCollaborationContext } from '../lib/ticketMutationActor';
import { formatCollaborationActorName } from '@alga-psa/event-schemas/collaboration';
import { buildTicketCommentAddedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { hasCommentCollaborationAttribution } from '../lib/commentAuthorResolution';
import { projectResponseUsers } from '../lib/responseUsers';
import { projectedPeopleForCaller, projectedPeopleForSubject, projectedPersonToUser, projectedUsers, withholdPersonContactFields } from '@alga-psa/user-composition/lib/seatPeople';
import type { ContactVisibilityContext } from '../lib/clientPortalVisibility';
import { resolveCommentMergeTokens } from '../lib/cannedResponses/commentMerge';
import { persistCommentPublication, scheduledCommentPublicationColumns } from '@alga-psa/shared/lib/ticketCommentAttachments';
import { nativeThreadAudience, resolveCommentWriteAuthor, type NativeCommentAudience } from '@alga-psa/shared/lib/commentAudience';
import { type ContentAudienceReader } from '@alga-psa/shared/lib/contentAudience';
import { applyCommentResponseState } from '@alga-psa/shared/lib/tickets/responseState';

import { reconcileCommentAttachments } from '@shared/lib/ticketCommentAttachments';
import {
  prepareCommentEmailRecipients,
  type CommentEmailRecipientsInput,
} from '@shared/lib/tickets/commentEmailRecipients';
import type {
  ITicket,
  ITicketListItem,
  ITicketListFilters,
  ITicketListViewSummary,
  IAgentSchedule,
  IComment,
  IContact,
  IBoard,
  ITicketCategory,
  ITicketResource,
  IDocument,
  ITag,
  IUserWithRoles,
  TicketResponseState,
  IDisplayTag,
  TicketCommentTimeEntryInput,
} from '@alga-psa/types';
import { resolveProductCode } from '@alga-psa/types';
import { loadDisplayTagsForEntities, displayTagKey } from '@alga-psa/tags/lib/loadDisplayTags';
import { displayTagsForEntityQuery } from '@alga-psa/tags/lib/displayTagsQuery';
import { displayAudienceForUser } from '@alga-psa/tags/lib/tagDisplayRules';
import {
  withTransaction,
  registerAfterCommit,
  createTenantKnex,
  getConnection,
  recordTicketAssigneeChange,
  releaseSeatTicketOnMove,
  tenantDb,
  resolveUserTimeZone,
  normalizeIanaTimeZone,
  type TenantScopedQuery,
} from '@alga-psa/db';
import { Knex } from 'knex';
import { runGatedPreloads, gatedPreload } from '../lib/ticketPreloads';
import { NATIVE_TICKET_CAPABILITIES, type TicketCapabilities } from '../lib/ticketDataSource';
import { prepareTicketFieldPatchOrThrow } from '../lib/ticketFieldReferences';
import { isContactGroupOnlyChange, prepareTicketContactGroupPatch } from '@alga-psa/shared/lib/tickets/ticketContactGroup';
import { safeRevalidatePath as revalidatePath } from '../lib/safeRevalidate';
import { checkMultiplePermissions, hasPermission } from '@alga-psa/auth/rbac';
import { z } from 'zod';
import { validateData } from '@alga-psa/validation';
import { publishWorkflowEvent, publishStoredWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { getClientLogoUrl, getUserAvatarUrl, getClientLogoUrlsBatch, getEntityImageUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import {
  ticketFormSchema,
  ticketSchema,
  ticketUpdateSchema,
  ticketAttributesQuerySchema,
  ticketListItemSchema,
  ticketListFiltersSchema
} from '../schemas/ticket.schema';
import { Temporal } from '@js-temporal/polyfill';
import { withAuth } from '@alga-psa/auth';
import { getContactAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';
import { CLIENT_BILLING_PERMISSION, omitClientBillingColumns } from '@alga-psa/auth/lib/clientBillingProjection';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { attachContactLocations } from '@alga-psa/shared/models/contactLocation';
import { preserveStoredWatchList } from '@alga-psa/shared/lib/tickets/watchList';
import { ticketStatusClockPatch } from '@alga-psa/shared/lib/ticketStatusClock';
import { ticketUpdateStamp } from '@shared/lib/tickets/ticketUpdateStamp';
import { resolveLatestActivityActor, type LatestActivityNames } from '../lib/latestActivityActor';
import { countAuthorizedTicketChanges, summarizeTicketActivityHistory } from '../lib/ticketChangeCounts';
import Comment from '../models/comment';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  recordTicketUpdateActivity,
  buildCuratedTicketDiffWithLabels,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import { applyMatchingChecklistTemplates } from '@alga-psa/shared/lib/ticketChecklists';
import { enforceTicketCloseRules, type CloseRuleBypassSource } from '../lib/validateTicketClosure';
import { getCommentTimeEntryWriter } from '../lib/commentTimeEntryHooks';
import { attachCommentTimeEntries } from '../lib/commentTimeEntryLinks';
import { commentTimeEntryNotes } from '../lib/commentTimeEntryNotes';
import { maybeReopenBundleMasterFromChildReply, mirrorCommentToChild } from './ticketBundleUtils';
import { BUNDLE_CHILD_LOCKED_FIELDS, isChildWorkflowLocked } from '../lib/bundleWorkflowLock';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  compileTenantScopedResourceReadAuthorizationSql,
  type AuthorizationRecord,
  type AuthorizationSubject,
  type TrustedAuthorizationMembershipSnapshot,
  type RelationshipRule,
  type RelationshipSqlCompileResult,
} from '@alga-psa/authorization/kernel';
import { createTicketReadScopeFromRules, createTicketReadScope, type TicketReadScope } from '@alga-psa/authorization/ticketScopeAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createClientAccessDecider } from '@alga-psa/authorization/clientReadAuthorization';
import { isClientTagFieldHidden } from '@alga-psa/authorization/clientFieldRedaction';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { buildTicketListItemsQuery, loadTicketRowsByReadTargets, type TicketReadTarget } from '../lib/ticketListReadProjection';
import { redactTicketReadPayload, ticketProjectionRedactions, ticketReadMask } from '../lib/ticketReadRedaction';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { markAssignableAgents } from '../lib/assignableAgents';
import { projectTicketWatchList, watchListOf, WATCHER_KINDS } from '../lib/watchListProjection';
import { resolveOperationBoardIds } from '@alga-psa/authorization/operationScope';
import { authorizeTicketRecordAccess, assertTicketDestinationAllowed, type TicketRecordRow } from '../lib/ticketRecordAuthorization';
import { isRecordFieldHidden, projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { assertAllowedTicketUpdateOptions, AUTO_CLOSE_TICKET_AUTHORIZATION } from '../lib/ticketUpdateAuthorization';
import { createTicketRelationshipSqlAdapter } from '../lib/ticketAuthorizationSql';
import { compilePredicateFragment } from '@alga-psa/predicates/sql';
import type { PredicateGroup } from '@alga-psa/predicates';
import { resolveTicketTagIdsByText } from '../lib/ticketTagFilter';
import { createTicketQuerySchema } from '../lib/ticketQuerySchema';
import { TICKET_STAT_KEYS, ticketStatPopulation } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import { resolveTicketPopulationScope } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';
import { filterTimeEntryReportWindow, openTimeEntryReportPopulation } from '@alga-psa/shared/lib/ticketQuery/ticketTimeEntries';
import { readTimeEntryReportWindow } from '@alga-psa/shared/lib/ticketQuery/ticketWhereUrl';
import type { TicketStats } from '@alga-psa/types';
import { toTicketFormUserOption, type TicketFormUserOption } from '../lib/ticketFormOptions';
import { ticketFiltersToPredicates, type TicketFilterCodecContext } from '../lib/ticketFilterPredicates';
import { getClientContactVisibilityContext } from '../lib/clientPortalVisibility.server';
import { publishTicketTransitionsAfterCommit } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import {
  buildTicketAssignedPayload,
  buildTicketClosedPayload,
  buildTicketResponseStateChangedPayload,
  buildTicketUpdatedPayload,
} from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { extractActiveWatcherContactIds } from '@alga-psa/authorization/portal/visibility';
import { buildTicketCommunicationWorkflowEvents, publishTicketCommunicationWorkflowEvent } from '../lib/workflowTicketCommunicationEvents';
import { diffTicketFields, publishTicketUpdate } from '../lib/liveUpdates';
import {
  propagateBundleMasterStatus,
  previewBundleStatusPropagation,
} from './ticketBundleUtils';
import {
  BundlePropagationConfirmationRequiredError,
  type BundleStatusPropagationPreview,
} from '../lib/ticketBundlePropagation';
import {
  TICKET_STATUS_FILTER_ALL,
  TICKET_STATUS_FILTER_OPEN,
} from '../lib/ticketStatusFilter';
import { ticketActionErrorFrom, type TicketActionError } from './ticketActionErrors';
import { assertBoardAcceptsTickets } from './ticketBoardGuards';
import { resolveTicketListSortSpec, ticketLatestActivitySql } from './ticketListSortSql';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import { resolveTicketHandoff, resolveTicketResponsibility, type TicketHandoffDirection } from '../lib/ticketResponsibility';
import { resolveTicketListViews, ticketListViewPredicates, type TicketListViewDefinition } from '../lib/ticketListViews';
import { resolveBoardStopwatchEnabled } from '../lib/boardLiveTicketTimer';
import { scheduleJobAt as scheduleBackgroundJobAt } from '@alga-psa/core';
import { authorizeAndRedactDocuments } from '@shared/lib/documentAuthorization';
import { attachViaPrincipalNames } from '@alga-psa/shared/lib/viaPrincipal/viaPrincipalNames';

/** What the consolidated load returns for bundle context when the `bundles` capability is off: no bundle reads were made. */
const EMPTY_BUNDLE_CONTEXT: {
  bundleSettings: { mode?: string | null; reopen_on_child_reply?: boolean | null } | null;
  bundleChildren: any[];
  bundleMaster: any | null;
  isBundleChild: boolean;
  isBundleMaster: boolean;
  filteredAggregatedChildClientComments: any[];
} = {
  bundleSettings: null,
  bundleChildren: [],
  bundleMaster: null,
  isBundleChild: false,
  isBundleMaster: false,
  filteredAggregatedChildClientComments: [],
};

const SCHEDULED_COMMENT_JOB = 'publish-scheduled-comment';
type ScheduledCommentPublication = { publishAt: string; timeZone: string };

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

function ticketListActionErrorFrom(error: unknown): TicketActionError | null {
  const issues = (error as { issues?: unknown })?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return actionError('Ticket list filters are no longer valid. Refresh the page and try again.', 'features/tickets:errors.list.filtersInvalid');
  }

  return ticketActionErrorFrom(error);
}

const TICKET_LIST_SEARCH_TSQUERY_UNSAFE_RE = /[^\p{L}\p{N}\s]+/gu;

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table) as Knex.QueryBuilder;
}

/**
 * Scalar projection of a contact's phone rows for an existing contact query.
 * `contacts.*` carries no numbers — they live in contact_phone_numbers — and the
 * ticket page needs them, so they ride along on the contact row instead of
 * costing the hottest page another statement
 * (server/src/test/contract/hotPathQueryBudget.json). The tenant is bound inside
 * the subquery, which is what keeps it single-shard on Citus.
 * `entityIdColumn` is an outer query identifier, never a value or SQL expression.
 */
function contactPhoneNumbersForEntityQuery(
  conn: Knex | Knex.Transaction,
  tenant: string,
  entityIdColumn: string
): Knex.QueryBuilder {
  return tenantScopedTable(conn, 'contact_phone_numbers as cpn', tenant)
    .where('cpn.contact_name_id', conn.ref(entityIdColumn))
    .select(conn.raw(`COALESCE(jsonb_agg(jsonb_build_object(
      'contact_phone_number_id', cpn.contact_phone_number_id,
      'phone_number', cpn.phone_number,
      'extension', cpn.extension,
      'canonical_type', cpn.canonical_type,
      'is_default', cpn.is_default,
      'display_order', cpn.display_order
    ) ORDER BY cpn.is_default DESC, cpn.display_order ASC), '[]'::jsonb)`));
}

function tenantLeftJoin(
  conn: Knex | Knex.Transaction,
  tenant: string,
  builder: Knex.QueryBuilder,
  table: string,
  left: string,
  right: string,
  options: { rootTenantColumn?: string; on?: (join: Knex.JoinClause) => void } = {}
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).tenantJoin(builder, table, left, right, {
    ...options,
    type: 'left',
  });
}

function captureAnalytics(_event: string, _properties?: Record<string, any>, _userId?: string): void {
  // Intentionally no-op: avoid pulling analytics (and its tenancy/client-portal deps) into tickets.
}

function formatLiveUpdateDisplayName(user: Pick<IUserWithRoles, 'first_name' | 'last_name' | 'username'>): string {
  return `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username || 'Unknown User';
}

function toIsoTimestamp(value: unknown, fallback: string): string {
  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === 'string' && value.length > 0) {
    return value;
  }

  return fallback;
}

async function loadTrustedMembershipSnapshot(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles
): Promise<TrustedAuthorizationMembershipSnapshot | undefined> {
  const [roleMemberships, teamMemberships] = await Promise.all([
    tenantScopedTable(trx, 'user_roles', tenant)
      .where({ user_id: user.user_id })
      .select<{ role_id: string }[]>('role_id')
      .then(
        (rows) => ({ rows, complete: true as const }),
        () => ({ rows: [] as Array<{ role_id: string }>, complete: false as const }),
      ),
    tenantScopedTable(trx, 'team_members', tenant)
      .where({ user_id: user.user_id })
      .select<{ team_id: string }[]>('team_id')
      .then(
        (rows) => ({ rows, complete: true as const }),
        () => ({ rows: [] as Array<{ team_id: string }>, complete: false as const }),
    ),
  ]);

  if (!roleMemberships.complete || !teamMemberships.complete) return undefined;
  return { complete: true, tenant, userId: user.user_id,
    roleIds: roleMemberships.rows.map((row) => row.role_id),
    teamIds: teamMemberships.rows.map((row) => row.team_id) };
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
    contactGroupId: ticket.contact_group_id ?? null,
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

async function createTicketAuthorizationContext(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles
): Promise<{
  authorizationSubject: AuthorizationSubject;
  authorizationKernel: ReturnType<typeof createAuthorizationKernel>;
  selectedBoardIds: string[] | undefined;
  contactVisibility: ContactVisibilityContext | null | undefined;
  requestCache: RequestLocalAuthorizationCache;
  ticketReadBundleNarrowingRules: Awaited<ReturnType<typeof resolveBundleNarrowingRulesForEvaluation>>;
}> {
  const requestCache = new RequestLocalAuthorizationCache();
  const authorizationSubject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
  const trustedMembershipSnapshot = await loadTrustedMembershipSnapshot(trx, tenant, user);
  const contactVisibility = await resolveClientVisibility(trx, tenant, user);
  const selectedBoardIds = contactVisibility === null ? [] : contactVisibility?.visibleBoardIds ?? undefined;
  const relationshipRules =
    contactVisibility === undefined ? [] : [{ template: 'contact_visibility' as const }];
  const ticketReadBundleNarrowingRules = await resolveBundleNarrowingRulesForEvaluation(trx, {
    subject: authorizationSubject,
    resource: {
      type: 'ticket',
      action: 'read',
    },
    selectedBoardIds,
    contactVisibility,
    requestCache,
    trustedMembershipSnapshot,
    knex: trx,
  });

  return {
    authorizationSubject,
    authorizationKernel: createAuthorizationKernel({
      builtinProvider: new BuiltinAuthorizationKernelProvider({
        relationshipRules,
      }),
      bundleProvider: new BundleAuthorizationKernelProvider({
        resolveRules: async (input) => {
          if (input.resource.type === 'ticket' && input.resource.action === 'read') {
            return ticketReadBundleNarrowingRules;
          }

          try {
            return await resolveBundleNarrowingRulesForEvaluation(trx, {
              ...input,
              requestCache,
              trustedMembershipSnapshot,
              knex: trx,
            });
          } catch {
            return [];
          }
        },
      }),
      rbacEvaluator: async () => true,
    }),
    selectedBoardIds,
    contactVisibility,
    requestCache,
    ticketReadBundleNarrowingRules,
  };
}

/** Each readable ticket with the fields its reader's policy redacts. */
async function authorizeTicketReads<T extends Partial<ITicket> & { ticket_id?: string | null }>(
  trx: Knex.Transaction,
  context: Awaited<ReturnType<typeof createTicketAuthorizationContext>>,
  tickets: T[]
): Promise<Array<{ ticket: T; redactedFields: string[] }>> {

  const decisions = await Promise.all(
    tickets.map((ticket) => {
      if (!ticket.ticket_id) {
        return Promise.resolve({ allowed: false, redactedFields: [] as string[] });
      }

      return context.authorizationKernel.authorizeResource({
        subject: context.authorizationSubject,
        resource: {
          type: 'ticket',
          action: 'read',
          id: ticket.ticket_id,
        },
        record: toTicketAuthorizationRecord(ticket),
        selectedBoardIds: context.selectedBoardIds,
        contactVisibility: context.contactVisibility,
        requestCache: context.requestCache,
        knex: trx,
      });
    })
  );

  // A redaction that hides the ticket's identity hides the ticket, as on REST.
  return tickets.flatMap((ticket, index) => {
    const decision = decisions[index];
    if (!decision?.allowed || !Array.isArray(decision.redactedFields)) return [];
    const redactedFields = decision.redactedFields;
    if (ticketReadMask(redactedFields).dropResource) return [];
    return projectReadableTicketRecord(ticket, redactedFields) ? [{ ticket, redactedFields }] : [];
  });
}

/**
 * The tickets the reader may see, each as the reader may see it: fields the
 * decision redacts are omitted the way the REST ticket endpoints omit them, and
 * a ticket whose identity is redacted is dropped. Without redactions the rows
 * are returned untouched.
 */
async function filterAuthorizedTickets<T extends Partial<ITicket> & { ticket_id?: string | null }>(
  trx: Knex.Transaction,
  context: Awaited<ReturnType<typeof createTicketAuthorizationContext>>,
  tickets: T[]
): Promise<T[]> {
  const authorized = await authorizeTicketReads(trx, context, tickets);
  return authorized.flatMap(({ ticket, redactedFields }) => {
    const projected = projectReadableTicketRecord(ticket, redactedFields);
    return projected
      ? [projected as T]
      : [];
  });
}

/**
 * List rows for authorized tickets. The projection runs on the mapped row, so a
 * display default (`'Unknown'`) is never emitted in place of a redacted field.
 */
function readableTicketListItems<T extends Partial<ITicket>>(
  reads: Array<{ ticket: T; redactedFields: string[] }>
): ITicketListItem[] {
  return reads.flatMap(({ ticket, redactedFields }) => {
    const [item] = mapTicketListItems([ticket]);
    return ticketReadMask(redactedFields).dropResource
      ? []
      : [redactTicketReadPayload(item as Record<string, any>, redactedFields) as ITicketListItem];
  });
}

function readableTicketListItemsForTargets<T extends Partial<ITicket> & { ticket_id?: string | null }>(
  tickets: T[],
  targets: TicketReadTarget[],
): ITicketListItem[] {
  const redactionsById = new Map(targets.map(({ id, redactedFields }) => [id, redactedFields] as const));
  return readableTicketListItems(tickets.flatMap((ticket) => {
    const redactedFields = ticket.ticket_id ? redactionsById.get(ticket.ticket_id) : undefined;
    return redactedFields ? [{ ticket, redactedFields }] : [];
  }));
}

type TicketAuthorizationContext = Awaited<ReturnType<typeof createTicketAuthorizationContext>>;

/** Ticket attributes are open-ended JSON keys, not shared record-projection fields. */
function projectReadableTicketRecord<T extends Record<string, any>>(
  ticket: T,
  redactedFields: readonly string[],
): T | null {
  if (ticketReadMask(redactedFields).dropResource) return null;
  const recordFields = redactedFields.filter((raw) =>
    !/^(?:(?:fields|values)\.)?(?:ticket|tickets)?\.?attributes(?:\.|$)/i.test(raw.trim()),
  );
  const projected = projectReadableRecord('ticket', ticket, ticketProjectionRedactions(recordFields));
  return projected
    ? redactTicketReadPayload(projected as Record<string, any>, redactedFields) as T
    : null;
}

export type { TicketReadTarget } from '../lib/ticketListReadProjection';

async function decideTicketReadTargets(
  trx: Knex.Transaction,
  tenant: string,
  context: TicketAuthorizationContext,
  ticketIds: string[]
): Promise<TicketReadTarget[]> {
  const ids = Array.from(new Set(ticketIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (ids.length === 0) return [];
  const rows = await tenantScopedTable(trx, 'tickets as t', tenant).whereRaw('t.ticket_id = ANY(?::uuid[])', [ids])
    .select('t.ticket_id', 't.entered_by', 't.assigned_to', 't.client_id', 't.contact_name_id', 't.board_id', 't.assigned_team_id', 't.contact_group_id', 't.billing_profile_id', trx.raw("jsonb_build_object('watch_list', t.attributes->'watch_list') as attributes"));
  return decideTicketReadTargetsFromRows(trx, context, ids, rows);
}

async function decideTicketReadTargetsFromRows(
  trx: Knex.Transaction,
  context: TicketAuthorizationContext,
  ticketIds: string[],
  rows: Array<Partial<ITicket> & { ticket_id?: string | null }>
): Promise<TicketReadTarget[]> {
  const ids = Array.from(new Set(ticketIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (ids.length === 0) return [];
  const decisions = await Promise.all(rows.map(async (ticket: any) => ({
    ticket,
    decision: ticket.ticket_id ? await context.authorizationKernel.authorizeResource({
      subject: context.authorizationSubject,
      resource: { type: 'ticket', action: 'read', id: ticket.ticket_id },
      record: toTicketAuthorizationRecord(ticket),
      selectedBoardIds: context.selectedBoardIds,
      contactVisibility: context.contactVisibility,
      requestCache: context.requestCache,
      knex: trx,
    }) : null,
  })));
  const byId = new Map<string, TicketReadTarget>();
  for (const { ticket, decision } of decisions) {
    if (!decision?.allowed || !Array.isArray(decision.redactedFields)) continue;
    const mask = ticketReadMask(decision.redactedFields);
    if (mask.dropResource) continue;
    byId.set(ticket.ticket_id, { id: ticket.ticket_id, redactedFields: [...decision.redactedFields] });
  }
  return ids.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []);
}


function hasTicketReadFieldRestrictions(context: TicketAuthorizationContext) {
  return context.ticketReadBundleNarrowingRules.some(rule => Boolean(rule.redactedFields?.length));
}

function applyTicketReadAuthorizationSql(
  query: TenantScopedQuery,
  trx: Knex.Transaction,
  tenant: string,
  context: TicketAuthorizationContext
): RelationshipSqlCompileResult {
  // Built-in narrowing for client-portal users mirrors createTicketAuthorizationContext.
  const builtinRules: RelationshipRule[] =
    context.contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }];

  // SQL narrowing preserves row authorization but has no per-row redaction
  // metadata. Use the kernel path whenever a policy carries field redactions,
  // as the REST ticket list does.
  if (hasTicketReadFieldRestrictions(context)) {
    return { supported: false, reason: 'bundle rule redacts fields' };
  }

  return compileTenantScopedResourceReadAuthorizationSql(query, {
    resourceType: 'ticket',
    action: 'read',
    builtinRules,
    bundleRules: context.ticketReadBundleNarrowingRules,
    ctx: {
      subject: context.authorizationSubject,
      selectedBoardIds: context.selectedBoardIds,
      contactVisibility: context.contactVisibility,
      adapter: createTicketRelationshipSqlAdapter(trx, tenant),
    },
  });
}

/**
 * A tenant-scoped `tickets as t` query already narrowed by the ticket read SQL, or null when the
 * policy cannot be expressed in SQL (the caller then falls back to the JS kernel on a fresh query;
 * a partially compiled predicate must never run). `t` is the alias the ticket SQL adapter targets.
 */
function ticketReadNarrowedQuery(
  trx: Knex.Transaction,
  tenant: string,
  context: TicketAuthorizationContext
): TenantScopedQuery | null {
  const scoped = tenantDb(trx, tenant).scoped('tickets as t');
  return applyTicketReadAuthorizationSql(scoped, trx, tenant, context).supported ? scoped : null;
}

/**
 * Rows of a `tickets as t` query the reader may see, narrowed in SQL (so a `limit`/count over the
 * result is already in scope). Only a policy the SQL compiler cannot express (field redactions,
 * unsupported constraints) takes the per-row kernel path.
 */
async function selectTicketsReadableBy<T extends Partial<ITicket> & { ticket_id?: string | null }>(
  trx: Knex.Transaction,
  tenant: string,
  context: TicketAuthorizationContext,
  build: (scoped: TenantScopedQuery) => Knex.QueryBuilder
): Promise<Array<{ ticket: T; redactedFields: string[] }>> {
  const narrowed = ticketReadNarrowedQuery(trx, tenant, context);
  if (narrowed) {
    const rows = (await build(narrowed)) as T[];
    return rows.map((ticket) => ({ ticket, redactedFields: [] as string[] }));
  }
  const rows = (await build(tenantDb(trx, tenant).scoped('tickets as t'))) as T[];
  return authorizeTicketReads(trx, context, rows);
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

/**
 * A `users` row as this bundle may expose it: allow-listed columns only
 * (never hashed_password, two_factor_secret, ...), see USER_RESPONSE_FIELD_NAMES.
 */
type SafeConsolidatedUser = SafeApiUser & { assignable?: boolean }; // Pick<IUserWithRoles, AllowlistedUserField> & { roles, avatarUrl?, clientId? }

/**
 * Whether the caller may read this specific ticket, by the same record-level authorization the ticket screen
 * uses (the caller's authorization bundles can hide boards and clients). A ticket the caller cannot read and a
 * ticket that does not exist answer identically, so a write action that calls this first neither acts on nor
 * confirms the existence of a ticket outside the caller's reach.
 */
export const assertTicketReadable = withAuth(async (user, { tenant }, ticketId: string): Promise<true | TicketActionError> => {
  if (user.user_type === 'client') {
    return permissionError('Permission denied: Cannot view ticket');
  }
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx) => {
    const ticket = await tenantScopedTable(trx, 'tickets as t', tenant).where({ 't.ticket_id': ticketId }).first();
    const authorizationContext = await createTicketAuthorizationContext(trx, tenant, user as IUserWithRoles);
    const [readable] = ticket ? await authorizeTicketReads(trx, authorizationContext, [ticket]) : [];
    return readable ? (true as const) : permissionError('Permission denied: Cannot view ticket');
  });
});

/**
 * Consolidated function to get all ticket data for the ticket details page
 * This reduces multiple network calls by fetching all related data in a single server action
 *
 * `capabilities` names the sections the caller's screen backs; a read whose capability is off is not made
 * (schedule entries under `scheduling`, bundle settings/master/children under `bundles`) and returns the
 * empty shape the screen already handles. Omitted means every read, as before.
 */
export const getConsolidatedTicketData = withAuth(async (user, { tenant }, ticketId: string, capabilities?: Partial<TicketCapabilities>): Promise<any> => {
  const readCapabilities: Partial<TicketCapabilities> = capabilities ?? NATIVE_TICKET_CAPABILITIES;
  const {knex: db} = await createTenantKnex();

  try {
    return await withTransaction(db, async (trx) => {
    if (!await hasPermission(user, 'ticket', 'read', trx)) {
      throw new Error('Permission denied: Cannot view ticket');
    }

    // This bundle is an MSP view (tenant-wide client list, raw comments, agent pickers);
    // every caller is MSP composition. Client-portal principals never receive it.
    if (user.user_type === 'client') {
      throw new Error('Permission denied: consolidated ticket data is an MSP view');
    }

    try {

    // Fetch ticket with status and location info
    const ticketQuery = tenantScopedTable(trx, 'tickets as t', tenant)
      .select(
        't.*',
        's.name as status_name',
        's.is_closed',
        'src.ticket_number as duplicated_from_ticket_number',
        'tt.name as created_from_template_name',
        'tcg.name as contact_group_name',
        'cl.location_id as location_location_id',
        'cl.location_name',
        'cl.address_line1',
        'cl.address_line2',
        'cl.address_line3',
        'cl.city',
        'cl.state_province',
        'cl.postal_code',
        'cl.country_code',
        'cl.country_name',
        'cl.region_code',
        'cl.phone as location_phone',
        'cl.fax as location_fax',
        'cl.email as location_email',
        'cl.is_billing_address',
        'cl.is_shipping_address',
        'cl.is_default as location_is_default'
      );
    tenantLeftJoin(trx, tenant, ticketQuery, 'statuses as s', 't.status_id', 's.status_id');
    tenantLeftJoin(trx, tenant, ticketQuery, 'client_locations as cl', 't.location_id', 'cl.location_id');
    tenantLeftJoin(trx, tenant, ticketQuery, 'tickets as src', 't.duplicated_from_ticket_id', 'src.ticket_id');
    tenantLeftJoin(trx, tenant, ticketQuery, 'ticket_templates as tt', 't.created_from_template_id', 'tt.template_id');
    tenantLeftJoin(trx, tenant, ticketQuery, 'client_portal_visibility_groups as tcg', 't.contact_group_id', 'tcg.group_id');
    const ticket = await ticketQuery
      .where({ 't.ticket_id': ticketId })
      .first();

    if (!ticket) {
      throw new Error('Ticket not found');
    }

    const authorizationContext = await createTicketAuthorizationContext(
      trx,
      tenant,
      user as IUserWithRoles
    );
    const [ticketRead] = await authorizeTicketReads(trx, authorizationContext, [ticket]);

    if (!ticketRead) {
      throw new Error('Permission denied: Cannot view ticket');
    }

    // A seat technician is offered only the technicians of their own client as assignees.
    const seatAssigneeAudience = await resolveSeatAssigneeAudience(trx, tenant, user);
    const ticketRedactions = ticketRead.redactedFields;
    // A related record is derived from a ticket field: hiding the field hides the record.
    const whenTicketFieldVisible = <V,>(field: string, value: V): V | null =>
      isRecordFieldHidden('ticket', field, ticketRedactions) ? null : value;

    // A seat technician's agent pickers are the people projection, the same answer as getTicketFormOptions:
    // MSP staff who participate on tickets they can see (by name only) and the technicians of their client.
    // The subject was resolved for the ticket read above, so an ordinary user is told apart without a statement.
    const seatPeople = await projectedPeopleForSubject(trx, authorizationContext.authorizationSubject, { kinds: ['msp_staff', 'client_technician'] });
    const seatAssignees = seatPeople ? projectedUsers(seatPeople) : null;
    // People the ticket merely references (creator, last editor, comment authors) keep their name for a seat
    // technician and release nothing else: no email, phone or username of MSP staff.
    const releasedPerson = <Row extends Record<string, unknown>>(row: Row): Row =>
      (seatPeople ? withholdPersonContactFields(row) : row);

    // An existing ticket's destination boards (and the statuses that belong to them) are the boards an UPDATE may
    // leave it on, the placement policy `authorizeTicketRecordAccess` enforces on the write. The board the ticket
    // is on stays listed so the picker can show its current value.
    const destinationBoardIds = await resolveOperationBoardIds(trx, {
      tenant, user: user as IUserWithRoles, action: 'update', requestCache: authorizationContext.requestCache,
    });
    const onDestinationBoards = <Q extends Knex.QueryBuilder>(query: Q): Q => {
      if (destinationBoardIds === null) return query;
      return query.where((scope) => {
        scope.whereIn('board_id', destinationBoardIds);
        if (ticket.board_id) scope.orWhere('board_id', ticket.board_id);
      }) as Q;
    };

    // Fetch all related data in parallel
    const [
      rawComments,
      documentRows,
      resources,
      rawUsers,
      statuses,
      boards,
      priorities,
      categories
    ] = await Promise.all([
      // Comments, with read-time bundle provenance owned by the shared read
      // layer so this load and every refresh path return identical shapes.
      // An internal reader sees only the audiences their organization may (a seat technician never a private note).
      // LEVERAGE: pattern internal-audience-reader — 'internal user → reader id' is derived per entry point (here, commentActions, ticketActivityActions, TicketService); a request principal that carried its audience reader would own it
      Comment.getAllbyTicketId(trx, tenant, ticketId, user.user_type === 'internal' ? user : undefined),
      
      // Documents
      tenantLeftJoin(
        trx,
        tenant,
        tenantScopedTable(trx, 'documents as d', tenant)
          .select('d.*'),
        'document_associations as da',
        'd.document_id',
        'da.document_id'
      )
        .where({
          'da.entity_id': ticketId,
          'da.entity_type': 'ticket'
        }),
      
      tenantScopedTable(trx, 'ticket_resources', tenant)
        .where({
          ticket_id: ticketId
        }),
      
      // Users - removed document joins that were causing duplicates
      // Avatar URLs are fetched later using getUserAvatarUrl()
      // LEVERAGE: pattern users-star-projection — every ticket loader's users fetch should route through USER_RESPONSE_FIELD_NAMES (users.* carries hashed_password / two_factor_secret)
      seatAssignees
        ? seatAssignees.map((person) => projectedPersonToUser(person, tenant))
        : restrictToSeatAudience(
          // seat_reader is read for the seat context below and never leaves the server (sanitized out).
          tenantScopedTable(trx, 'users', tenant)
            .select(...USER_RESPONSE_FIELD_NAMES, 'seat_reader')
            .where('user_type', 'internal')
            .where('is_inactive', false),
          seatAssigneeAudience
        ).orderBy('first_name', 'asc'),
      
      // Statuses
      onDestinationBoards(tenantScopedTable(trx, 'statuses', tenant)
        .where({
          status_type: 'ticket'
        }))
        .orderBy('order_number', 'asc')
        .orderBy('name', 'asc'),
      
      // Boards
      onDestinationBoards(tenantScopedTable(trx, 'boards', tenant))
        .orderBy('board_name', 'asc'),
      
      // All ticket priorities, both families. The client filters by the effective
      // board's priority_type (the ticket's board can change before saving, and a
      // cross-family move must offer the destination board's family).
      tenantScopedTable(trx, 'priorities', tenant)
        .where({ item_type: 'ticket' })
        .select('*')
        .orderBy('priority_name', 'asc'),

      // Categories for the ticket's current board. This must match
      // getTicketCategoriesByBoard so the hydrated dropdown doesn't briefly
      // show tenant-wide categories before the client-side board fetch returns.
      // Both go through the shared rule (R2): a board's categories are the rows
      // it owns, ITIL board or not.
      (async () => {
        if (!ticket.board_id) {
          return tenantScopedTable(trx, 'categories', tenant)
            .orderBy('category_name', 'asc');
        }

        return listCategoriesForBoard(trx, tenant, ticket.board_id);
      })()
    ]);

    // Seat surfaces of this ticket (composer audiences, Client IT picker group, audience badges).
    // Null, at no statement, in a tenant without seat technicians: the users just loaded carry the
    // seat marker, so a psa tenant never reaches the capability probe or a co-managed table.
    const loadedUsers = rawUsers as Array<Record<string, unknown> & { user_id: string; seat_reader?: boolean | null }>;
    const seatTicket = await resolveTicketSeatContext(trx, tenant, user, ticket.client_id, seatAssigneeAudience, loadedUsers);
    // Effort by organization, projected on the server to this viewer (a technician gets no MSP total unless the arrangement allows it).
    const seatEffort = await resolveSeatEffortSummary(trx, tenant, { seatTicket, userId: user.user_id, ticketId, clientId: ticket.client_id });

    // Projection is the fix; this is the guarantee that a future edit to the query
    // above cannot silently re-widen what leaves this action.
    const users: SafeConsolidatedUser[] = markAssignableAgents(
      keepThisClientsSeatTechnicians(loadedUsers, seatTicket).map((row) => sanitizeUserForResponse(row)),
      seatAssigneeAudience
    );

    // Use the same document policy as subsequent fetches before returning rows
    // or deriving counts. This also annotates effective comment visibility.
    // One roles load answers both the document policy and the client billing projection below,
    // so the billing projection costs this hot path no extra statement. The request cache carries the
    // tenant-scope probe, so the billing-areas fence reads nothing in a tenant without published bundles.
    // LEVERAGE: pattern request-scoped-permissions — hand-batched permission checks to stay inside the hot-path budget (also the paginated client list in @alga-psa/clients clientActions).
    const [documentRead, clientBillingRead] = await checkMultiplePermissions(
      user,
      [{ resource: 'document', action: 'read' }, CLIENT_BILLING_PERMISSION],
      trx,
      { requestCache: authorizationContext.requestCache },
    );
    const documents = documentRead.granted
      ? await authorizeAndRedactDocuments(trx, tenant, user, documentRows as IDocument[])
      : [];

    // Fetch specific client and contact data if available
    let client: any = null;
    let contacts: IContact[] = [];
    let contactInfo: any = null;
    let locations: any[] = [];
    
    if (ticket.client_id) {
      [client, contacts, locations] = await Promise.all([
        tenantLeftJoin(
          trx,
          tenant,
          tenantLeftJoin(
            trx,
            tenant,
            tenantScopedTable(trx, 'clients as c', tenant)
              .select(
                'c.*',
                'd.file_id',
                displayTagsForEntityQuery(trx, tenant, displayAudienceForUser(user), 'client', 'c.client_id').as('displayTags')
              ),
            'document_associations as da',
            'c.client_id',
            'da.entity_id',
            { on: (join) => join.andOnVal('da.entity_type', '=', 'client') }
          ),
          'documents as d',
          'da.document_id',
          'd.document_id',
          { rootTenantColumn: 'c.tenant' }
        )
          .where({
            'c.client_id': ticket.client_id
          })
          .first(),

        tenantScopedTable(trx, 'contacts', tenant)
          .select(
            'contacts.*',
            displayTagsForEntityQuery(trx, tenant, displayAudienceForUser(user), 'contact', 'contacts.contact_name_id').as('displayTags')
          )
          .where({
            client_id: ticket.client_id
          })
          .orderBy('full_name', 'asc'),
          
        tenantScopedTable(trx, 'client_locations', tenant)
          .where({
            client_id: ticket.client_id,
            is_active: true
          })
          .orderBy('is_default', 'desc')
          .orderBy('location_name', 'asc')
      ]);
      
      if (client) {
        try {
          client.logoUrl = await getClientLogoUrl(client.client_id, tenant);
        } catch (imgError) {
          console.error(`Error fetching logo URL for client ${client.client_id}:`, imgError);
          client.logoUrl = null;
        }
        if ('file_id' in client) {
            delete client.file_id;
        }
        // Billing columns leave with the client row only for a subject holding billing permission
        // (clientBillingProjection; evaluated with the document permission above).
        if (!clientBillingRead.granted) client = omitClientBillingColumns(client);
      }
    }

    if (ticket.contact_name_id) {
      contactInfo = await tenantScopedTable(trx, 'contacts', tenant)
        .select(
          'contacts.*',
          displayTagsForEntityQuery(trx, tenant, displayAudienceForUser(user), 'contact', 'contacts.contact_name_id').as('displayTags'),
          contactPhoneNumbersForEntityQuery(trx, tenant, 'contacts.contact_name_id').as('phone_numbers')
        )
        .where({
          contact_name_id: ticket.contact_name_id
        })
        .first();
    }

    // Where these people work, in one batched read for the whole page: the requester tile shows
    // the ticket's contact location (and offers it when the ticket sits elsewhere), and the
    // contact picker rows carry the same secondary line as everywhere else.
    if (contacts.length > 0) {
      contacts = await attachContactLocations(trx, tenant, contacts, (contact) => contact.contact_name_id) as IContact[];
    }
    if (contactInfo) {
      [contactInfo] = await attachContactLocations(trx, tenant, [contactInfo], (contact) => contact.contact_name_id);
      // The numbers rode along with the contact row (contactPhoneNumbersForEntityQuery);
      // the page used to fall through to the client and show the wrong number, or none,
      // for a contact who has a direct line.
      const phoneRows: Array<{ phone_number?: string | null; is_default?: boolean | null }> =
        Array.isArray(contactInfo.phone_numbers) ? contactInfo.phone_numbers : [];
      contactInfo.phone_numbers = phoneRows;
      contactInfo.default_phone_number =
        phoneRows.find((row) => row.is_default)?.phone_number
        ?? phoneRows[0]?.phone_number
        ?? null;
    }

    // `clients` has no phone column: the client-level number is its default
    // location's, which is what the fallback has to read.
    if (client) {
      const defaultLocation = locations.find((location: any) => location.is_default) ?? locations[0];
      client.phone_no = client.phone_no ?? defaultLocation?.phone ?? null;
    }

    const displayTags = {
      contact: contactInfo?.displayTags ?? [],
      client: client?.displayTags ?? [],
    };

    // Fetch created by user
    // LEVERAGE: pattern users-star-projection — see availableAgents query above
    const createdByUserRow = ticket.entered_by ?
      await tenantScopedTable(trx, 'users', tenant)
        .select(...USER_RESPONSE_FIELD_NAMES)
        .where({
          user_id: ticket.entered_by
        })
        .first() : null;

    // Fetch last updated by user
    // LEVERAGE: pattern users-star-projection — see availableAgents query above
    const updatedByUserRow = ticket.updated_by ?
      await tenantScopedTable(trx, 'users', tenant)
        .select(...USER_RESPONSE_FIELD_NAMES)
        .where({
          user_id: ticket.updated_by
        })
        .first() : null;

    const createdByUser: SafeConsolidatedUser | null = createdByUserRow
      ? sanitizeUserForResponse(releasedPerson(createdByUserRow))
      : null;
    const updatedByUser: SafeConsolidatedUser | null = updatedByUserRow
      ? sanitizeUserForResponse(releasedPerson(updatedByUserRow))
      : null;

    // Fetch board
    const board = ticket.board_id ?
      await tenantScopedTable(trx, 'boards', tenant)
        .where({
          board_id: ticket.board_id
        })
        .first() : null;
    if (board) {
      board.enable_live_ticket_timer = resolveBoardStopwatchEnabled(board.enable_live_ticket_timer);
    }

    // The `users` fetch above is deliberately narrowed to internal active users so
    // the agent pickers only offer assignable agents. Comment authors are not
    // bound by that: client-portal repliers and deactivated agents also write
    // comments, so fetch the missing authors separately for display purposes only.
    // "<human> via <principal>" needs the principal's display name (EE only; a no-op elsewhere).
    const comments = await attachCommentTimeEntries(trx, tenant, user, ticketId, await attachViaPrincipalNames(
      trx,
      tenant,
      seatTicket?.arrangement ? await attachThreadAudiences(trx, tenant, rawComments as any[]) : (rawComments as any[]),
      'created_via_principal_id',
    ));

    const pickerUserIds = new Set((users as Array<{ user_id: string }>).map((agent) => agent.user_id));
    const extraAuthorIds = Array.from(
      new Set(
        (comments as Array<{ user_id?: string | null; actor_reference_id?: string | null; actor_display_name?: string | null; actor_organization_name?: string | null }>)
          .filter((comment) => !hasCommentCollaborationAttribution(comment))
          .map((comment) => comment.user_id)
          .filter((userId): userId is string => Boolean(userId))
      )
    ).filter((userId) => !pickerUserIds.has(userId));

    const extraCommentAuthors: Array<{ user_id: string; user_type?: string | null; contact_id?: string | null }> =
      extraAuthorIds.length > 0
        // LEVERAGE: pattern users-star-projection — see availableAgents query above
        ? (await projectResponseUsers(tenantScopedTable(trx, 'users', tenant)).whereIn('user_id', extraAuthorIds)).map(releasedPerson)
        : [];

    // Client-portal authors carry their avatar on the linked contact, not the user
    // record — mirror the client-portal conversation view here.
    const authorContactIds = Array.from(
      new Set(
        extraCommentAuthors
          .filter((author) => author.user_type === 'client' && author.contact_id)
          .map((author) => author.contact_id as string)
      )
    );

    // Resolve avatar URLs in one batch (2 queries) instead of a DB transaction per
    // tenant user — the per-user path scaled O(users) and dominated ticket-open latency.
    const [userAvatarUrls, authorContactAvatarUrls] = await Promise.all([
      getEntityImageUrlsBatch(
        'user',
        [...users.map((user: any) => user.user_id), ...extraAuthorIds],
        tenant,
      ).catch((imgError) => {
        console.error('Error batch-fetching user avatar URLs:', imgError);
        return new Map<string, string | null>();
      }),
      authorContactIds.length > 0
        ? getContactAvatarUrlsBatchAction(authorContactIds, tenant).catch((imgError) => {
            console.error('Error batch-fetching comment author contact avatar URLs:', imgError);
            return new Map<string, string | null>();
          })
        : Promise.resolve(new Map<string, string | null>()),
    ]);
    // Comment authors are merged into the display map below only — availableAgents
    // and agentOptions keep deriving from the internal active `users` list.
    const usersWithAvatars = [
      ...users.map((user: any) => ({
        ...user,
        avatarUrl: userAvatarUrls.get(user.user_id) ?? null,
      })),
      ...extraCommentAuthors.map((author: any) => ({
        ...author,
        avatarUrl: (author.user_type === 'client' && author.contact_id
          ? authorContactAvatarUrls.get(author.contact_id)
          : userAvatarUrls.get(author.user_id)) ?? null,
      })),
    ];

    const userMap = usersWithAvatars.reduce((acc: Record<string, { user_id: string; first_name: string; last_name: string; email?: string, user_type: string, avatarUrl: string | null }>, user: { user_id: string; first_name?: string | null; last_name?: string | null; email?: string; user_type: string; avatarUrl: string | null }) => {
      acc[user.user_id] = {
        user_id: user.user_id,
        first_name: user.first_name || '',
        last_name: user.last_name || '',
        email: user.email,
        user_type: user.user_type,
        avatarUrl: user.avatarUrl // Include avatarUrl
      };
      return acc;
    }, {} as Record<string, { user_id: string; first_name: string; last_name: string; email?: string, user_type: string, avatarUrl: string | null }>);

    const commentContactIds = Array.from(
      new Set(
        (comments as Array<{ contact_id?: string | null }>)
          .map((comment) => comment.contact_id)
          .filter((contactId): contactId is string => Boolean(contactId))
      )
    );

    const commentContacts = commentContactIds.length > 0
      ? await tenantScopedTable(trx, 'contacts', tenant)
        .select('contact_name_id', 'full_name', 'email')
        .whereIn('contact_name_id', commentContactIds)
      : [];

    const contactMap = commentContacts.reduce((acc: Record<string, { contact_id: string; full_name: string; email?: string; avatarUrl: string | null }>, contact: { contact_name_id: string; full_name?: string | null; email?: string | null }) => {
      acc[contact.contact_name_id] = {
        contact_id: contact.contact_name_id,
        full_name: contact.full_name || '',
        email: contact.email || undefined,
        avatarUrl: null as string | null,
      };
      return acc;
    }, {} as Record<string, { contact_id: string; full_name: string; email?: string; avatarUrl: string | null }>);

    // Format options for dropdowns
    // Include `is_closed` so UI can reliably derive "closed status" subsets.
    const statusOptions = statuses.map((status: any) => ({
      value: status.status_id,
      label: status.name || "",
      is_closed: !!status.is_closed,
      board_id: status.board_id ?? null,
    }));

    const agentOptions = (users as Array<{ user_id: string; first_name?: string | null; last_name?: string | null }>).map((agent) => ({
      value: agent.user_id,
      label: `${agent.first_name} ${agent.last_name}`
    }));

    // Inactive boards stay listed only while the ticket is already on one, so
    // the picker can still show its current value.
    const boardOptions = (boards as Array<{ board_id?: string; board_name?: string | null; is_inactive?: boolean | null }>)
      .filter((board): board is { board_id: string; board_name?: string | null; is_inactive?: boolean | null } => board.board_id !== undefined)
      .filter((board) => !board.is_inactive || board.board_id === ticket.board_id)
      .map((board) => ({
        value: board.board_id,
        label: board.board_name || ""
      }));

    const priorityOptions = (priorities as Array<{ priority_id: string; priority_name: string; color?: string | null; is_from_itil_standard?: boolean | null }>).map((priority) => ({
      value: priority.priority_id,
      label: priority.priority_name,
      color: priority.color,
      is_from_itil_standard: Boolean(priority.is_from_itil_standard)
    }));

    // Get scheduled hours for ticket
    const { agentSchedules: agentSchedulesRead } = runGatedPreloads(readCapabilities as TicketCapabilities, {
      agentSchedules: gatedPreload<IAgentSchedule[]>('scheduling', async () => {
      const scheduleEntries = await tenantLeftJoin(
        trx,
        tenant,
        tenantScopedTable(trx, 'schedule_entries as se', tenant)
          .select(
            'se.*',
            'sea.user_id'
          ),
        'schedule_entry_assignees as sea',
        'se.entry_id',
        'sea.entry_id'
      )
        .where({
          'se.work_item_id': ticketId,
          'se.work_item_type': 'ticket'
        });

      // Calculate scheduled hours per agent
      const agentSchedules: Record<string, number> = {};
    
      scheduleEntries.forEach((entry: any) => {
        const userId = entry.user_id;
        if (!userId) {
          return; // Skip entries with no user_id
        }
      
        const startTime = new Date(entry.scheduled_start);
        const endTime = new Date(entry.scheduled_end);
        const durationMs = endTime.getTime() - startTime.getTime();
        const durationMinutes = Math.ceil(durationMs / (1000 * 60)); // Convert ms to minutes
      
        if (!agentSchedules[userId]) {
          agentSchedules[userId] = 0;
        }
      
        agentSchedules[userId] += durationMinutes;
      });

      // Convert to array format
      return Object.entries(agentSchedules).map(([userId, minutes]) => ({
        userId,
        minutes
      }));
      }, []),
    });
    const agentSchedulesList = await agentSchedulesRead;

    // Process location data from ticket query
    const location = ticket.location_location_id ? {
      location_id: ticket.location_location_id,
      location_name: ticket.location_name,
      address_line1: ticket.address_line1,
      address_line2: ticket.address_line2,
      address_line3: ticket.address_line3,
      city: ticket.city,
      state_province: ticket.state_province,
      postal_code: ticket.postal_code,
      country_code: ticket.country_code,
      country_name: ticket.country_name,
      region_code: ticket.region_code,
      phone: ticket.location_phone,
      fax: ticket.location_fax,
      email: ticket.location_email,
      is_billing_address: ticket.is_billing_address,
      is_shipping_address: ticket.is_shipping_address,
      is_default: ticket.location_is_default
    } : null;

    // Remove location fields from ticket object
    const {
      location_location_id,
      location_name,
      address_line1,
      address_line2,
      address_line3,
      city,
      state_province,
      postal_code,
      country_code,
      country_name,
      region_code,
      location_phone,
      location_fax,
      location_email,
      is_billing_address,
      is_shipping_address,
      location_is_default,
      ...ticketData
    } = ticket;

    // The stored watch list keeps every recipient's email for delivery (board defaults included); the screen gets
    // it as the caller may read it, the same projection the create response uses.
    const watchPeople = watchListOf(ticketData)
      ? await projectedPeopleForSubject(trx, authorizationContext.authorizationSubject, { kinds: WATCHER_KINDS })
      : null;
    const normalizedTicketData = convertDates(projectTicketWatchList(ticketData, watchPeople));

    // Bundle context (master/child + settings + children list)
    const masterTicketId = normalizedTicketData.master_ticket_id ?? null;
    const bundleRootId = masterTicketId ?? ticketId;
    const { bundleContext: bundleContextRead } = runGatedPreloads(readCapabilities as TicketCapabilities, {
      bundleContext: gatedPreload('bundles', async () => {
      const bundleSettings = await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
        .where({ master_ticket_id: bundleRootId })
        .first();

      // Children are narrowed by the ticket read SQL, not filtered afterwards.
      const bundleChildReads = await selectTicketsReadableBy<any>(trx, tenant, authorizationContext, (scoped) => {
        const childrenQuery = scoped.builder.select(
          't.ticket_id',
          't.ticket_number',
          't.title',
          't.client_id',
          't.contact_name_id',
          'comp.client_name',
          't.status_id',
          't.is_closed',
          't.closed_at',
          't.entered_at',
          't.updated_at',
          't.entered_by',
          't.assigned_to',
          't.board_id',
          't.assigned_team_id',
          't.contact_group_id',
          't.billing_profile_id',
          't.attributes'
        );
        tenantLeftJoin(trx, tenant, childrenQuery, 'clients as comp', 't.client_id', 'comp.client_id');
        return childrenQuery
          .where({ 't.master_ticket_id': bundleRootId })
          .orderBy('t.updated_at', 'desc');
      });

      const rawBundleMaster = masterTicketId
        ? await (async () => {
          const masterQuery = tenantScopedTable(trx, 'tickets as mt', tenant)
          .select(
            'mt.ticket_id',
            'mt.ticket_number',
            'mt.title',
            'mt.client_id',
            'mt.contact_name_id',
            'comp.client_name',
            'mt.status_id',
            'mt.entered_at',
            'mt.updated_at',
            'mt.entered_by',
            'mt.assigned_to',
            'mt.board_id',
            'mt.assigned_team_id',
            'mt.contact_group_id',
            'mt.billing_profile_id',
            'mt.attributes'
          );
          tenantLeftJoin(trx, tenant, masterQuery, 'clients as comp', 'mt.client_id', 'comp.client_id');
          return masterQuery
            .where({ 'mt.ticket_id': masterTicketId })
            .first();
        })()
        : null;

      // `billing_profile_id`, `contact_group_id` and `attributes` (the watch list)
      // are selected only so the visibility predicate can see them; they are not
      // part of the bundle payload and must not reach the client.
      const withoutAuthorizationOnlyColumns = <T extends { attributes?: unknown; billing_profile_id?: unknown; contact_group_id?: unknown }>(
        row: T
      ): Omit<T, 'attributes' | 'billing_profile_id' | 'contact_group_id'> => {
        const { attributes: _attributes, billing_profile_id: _billingProfileId, contact_group_id: _contactGroupId, ...rest } = row;
        return rest;
      };
      const bundleChildren = bundleChildReads
        .flatMap(({ ticket, redactedFields }) => {
          const projected = projectReadableTicketRecord(ticket, redactedFields);
          return projected ? [projected] : [];
        })
        .map(withoutAuthorizationOnlyColumns);
      const [bundleMaster] = rawBundleMaster
        ? (await filterAuthorizedTickets(trx, authorizationContext, [rawBundleMaster]))
            .map(withoutAuthorizationOnlyColumns)
        : [null];

      const isBundleChild = Boolean(masterTicketId);
      const isBundleMaster = !isBundleChild && bundleChildren.length > 0;
      const authorizedBundleChildIds = new Set(bundleChildren.map((child) => child.ticket_id).filter(Boolean));

      // Aggregated child inbound replies surfaced on master (view-only; not duplicated onto master).
      // Only replies from children the reader may see, narrowed in SQL so the 200-row cap counts
      // in-scope replies only. When the policy cannot compile to SQL, the already-authorized child
      // ids bound the same query instead.
      const filteredAggregatedChildClientComments = isBundleMaster
        ? await (async () => {
          const narrowed = ticketReadNarrowedQuery(trx, tenant, authorizationContext);
          const childTickets = narrowed ?? tenantDb(trx, tenant).scoped('tickets as t');
          const commentsQuery = childTickets.builder.select(
            'c.*',
            't.ticket_id as child_ticket_id',
            't.ticket_number as child_ticket_number',
            't.title as child_ticket_title',
            'comp.client_name as child_client_name'
          );
          tenantDb(trx, tenant).tenantJoin(commentsQuery, 'comments as c', 't.ticket_id', 'c.ticket_id');
          tenantLeftJoin(trx, tenant, commentsQuery, 'clients as comp', 't.client_id', 'comp.client_id');
          tenantLeftJoin(trx, tenant, commentsQuery, 'ticket_bundle_mirrors as tbm', 'c.comment_id', 'tbm.child_comment_id');
          if (!narrowed) {
            commentsQuery.whereIn('t.ticket_id', [...authorizedBundleChildIds]);
          }
          return commentsQuery
            .where('c.is_internal', false)
            .whereRaw('?', [mainStreamCommentSql(trx, 'c')])
            .whereNull('c.deleted_at')
            .whereNull('tbm.child_comment_id')
            .andWhere('t.master_ticket_id', ticketId)
            .orderBy('c.created_at', 'desc')
            .limit(200);
        })()
        : [];
        return { bundleSettings, bundleChildren, bundleMaster, isBundleChild, isBundleMaster, filteredAggregatedChildClientComments };
      }, EMPTY_BUNDLE_CONTEXT),
    });
    const { bundleSettings, bundleChildren, bundleMaster, isBundleChild, isBundleMaster, filteredAggregatedChildClientComments } = await bundleContextRead;

    // Hydrate userMap / contactMap for aggregated child comment authors who did
    // not also comment directly on the master ticket so Grid & Entry render their
    // real names and avatars instead of falling back to "Unknown User".
    if (filteredAggregatedChildClientComments.length > 0) {
      const missingChildAuthorIds = Array.from(
        new Set(
          (filteredAggregatedChildClientComments as Array<{ user_id?: string | null; actor_reference_id?: string | null; actor_display_name?: string | null; actor_organization_name?: string | null }>)
            .filter((comment) => !hasCommentCollaborationAttribution(comment))
            .map((comment) => comment.user_id)
            .filter((userId): userId is string => Boolean(userId))
        )
      ).filter((userId) => !userMap[userId]);
      const missingChildContactIds = Array.from(
        new Set(
          (filteredAggregatedChildClientComments as Array<{ contact_id?: string | null }>)
            .map((comment) => comment.contact_id)
            .filter((contactId): contactId is string => Boolean(contactId))
        )
      ).filter((contactId) => !contactMap[contactId]);

      type HydratedChildAuthor = {
        user_id: string;
        first_name?: string | null;
        last_name?: string | null;
        email?: string;
        user_type?: string | null;
        contact_id?: string | null;
      };
      type HydratedChildContact = {
        contact_name_id: string;
        full_name?: string | null;
        email?: string | null;
      };

      const [childCommentAuthors, childCommentContacts]: [HydratedChildAuthor[], HydratedChildContact[]] = await Promise.all([
        missingChildAuthorIds.length > 0
          ? projectResponseUsers(tenantScopedTable(trx, 'users', tenant))
              .whereIn('user_id', missingChildAuthorIds)
              .then((rows) => rows.map(releasedPerson) as HydratedChildAuthor[])
          : Promise.resolve([] as HydratedChildAuthor[]),
        missingChildContactIds.length > 0
          ? tenantScopedTable(trx, 'contacts', tenant)
              .select('contact_name_id', 'full_name', 'email')
              .whereIn('contact_name_id', missingChildContactIds) as Promise<HydratedChildContact[]>
          : Promise.resolve([] as HydratedChildContact[]),
      ]);

      if (childCommentAuthors.length > 0) {
        const childAuthorContactIds = Array.from(
          new Set(
            childCommentAuthors
              .filter((author): author is HydratedChildAuthor & { contact_id: string } =>
                author.user_type === 'client' && Boolean(author.contact_id)
              )
              .map((author) => author.contact_id)
          )
        );
        const [childUserAvatarUrls, childContactAvatarUrls] = await Promise.all([
          getEntityImageUrlsBatch('user', missingChildAuthorIds, tenant).catch(() => new Map<string, string | null>()),
          childAuthorContactIds.length > 0
            ? getContactAvatarUrlsBatchAction(childAuthorContactIds, tenant).catch(() => new Map<string, string | null>())
            : Promise.resolve(new Map<string, string | null>()),
        ]);
        for (const author of childCommentAuthors) {
          userMap[author.user_id] = {
            user_id: author.user_id,
            first_name: author.first_name || '',
            last_name: author.last_name || '',
            email: author.email,
            user_type: author.user_type || 'client',
            avatarUrl: (author.user_type === 'client' && author.contact_id
              ? childContactAvatarUrls.get(author.contact_id)
              : childUserAvatarUrls.get(author.user_id)) ?? null,
          };
        }
      }

      for (const contact of childCommentContacts) {
        contactMap[contact.contact_name_id] = {
          contact_id: contact.contact_name_id,
          full_name: contact.full_name || '',
          email: contact.email || undefined,
          avatarUrl: null,
        };
      }
    }

    // Track ticket view analytics
    captureAnalytics('ticket_viewed', {
      ticket_id: ticketId,
      status_id: normalizedTicketData.status_id,
      status_name: normalizedTicketData.status_name,
      is_closed: normalizedTicketData.is_closed,
      priority_id: normalizedTicketData.priority_id,
      category_id: normalizedTicketData.category_id,
      board_id: normalizedTicketData.board_id,
      assigned_to: normalizedTicketData.assigned_to,
      client_id: normalizedTicketData.client_id,
      has_comments: comments.length > 0,
      comment_count: comments.length,
      has_documents: documents.length > 0,
      document_count: documents.length,
      has_additional_agents: resources.length > 0,
      additional_agent_count: resources.length,
      has_schedule: agentSchedulesList.length > 0,
      total_scheduled_minutes: agentSchedulesList.reduce((sum, schedule) => sum + schedule.minutes, 0),
      view_source: 'ticket_details'
    }, user.user_id);

    // Who is responsible, for a reader the seat shape is offered to and a ticket of a client in a live arrangement.
    // Every other ticket and tenant resolves to none here without a statement.
    const responsibilityProvider = await resolveTicketResponsibility({ tenant, subject: authorizationContext.authorizationSubject });
    const seatResponsibility = responsibilityProvider ? await responsibilityProvider.load(trx, tenant, ticketId) : null;

    // Return all data in a single consolidated object
    return {
      ...(seatResponsibility ? { seatResponsibility } : {}),
      ticket: projectReadableTicketRecord({
        ...normalizedTicketData,
        tenant,
        location
      }, ticketRedactions),
      bundle: {
        isBundleChild,
        isBundleMaster,
        masterTicketId: bundleRootId,
        mode: bundleSettings?.mode ?? null,
        reopenOnChildReply: Boolean(bundleSettings?.reopen_on_child_reply),
        masterTicket: bundleMaster,
        children: bundleChildren,
        // Authorization-filtered children only; "open" is closed_at IS NULL,
        // the same predicate the close rule and attach policy use.
        openChildrenCount: bundleChildren.filter((child: any) => child.closed_at == null).length
      },
      aggregatedChildClientComments: filteredAggregatedChildClientComments,
      comments,
      documents,
      client: whenTicketFieldVisible('client_name', client),
      contacts,
      contactInfo: whenTicketFieldVisible('contact_name', contactInfo),
      displayTags,
      createdByUser: whenTicketFieldVisible('entered_by_name', createdByUser),
      updatedByUser,
      board: whenTicketFieldVisible('board_name', board),
      additionalAgents: resources,
      availableAgents: users,
      // Only a ticket of an arrangement client carries it; every other ticket's payload is unchanged.
      ...(seatTicket?.arrangement ? { seatTicket } : {}),
      ...(seatEffort ? { seatEffort } : {}),
      userMap,
      contactMap,
      options: {
        status: statusOptions,
        agent: agentOptions,
        board: boardOptions,
        priority: priorityOptions
      },
      categories,
      locations,
      agentSchedules: agentSchedulesList
    };
    } catch (error) {
      const expected = ticketActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Failed to fetch consolidated ticket data:', error);
      throw error;
    }
  });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Chip tags for a ticket's requester and client, for the caller's audience. The ticket page calls
 * this when the requester or client is changed in place, so the header badges follow the new party.
 *
 * The chips are scoped to the caller's own ticket: the ticket must be readable by the caller
 * (same row-level rules as the detail page), and the requested contact/client must be null or the
 * ones the ticket row carries. Anything else is refused, never answered with empty arrays.
 */
export const getTicketPartyDisplayTags = withAuth(async (
  user,
  { tenant },
  ticketId: string,
  contactId: string | null,
  clientId: string | null
): Promise<{ contact: IDisplayTag[]; client: IDisplayTag[] } | TicketActionError> => {
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view ticket');
      }

      const ticket = await tenantScopedTable(trx, 'tickets as t', tenant)
        .where({ 't.ticket_id': ticketId })
        .select(
          't.ticket_id',
          't.entered_by',
          't.assigned_to',
          't.client_id',
          't.board_id',
          't.contact_name_id',
          't.contact_group_id',
          't.billing_profile_id',
          't.attributes',
          't.assigned_team_id'
        )
        .first();

      // Same message for "missing" and "not authorized" so existence is not revealed.
      if (!ticket) {
        throw new Error('Permission denied: Cannot view ticket');
      }
      const authorizationContext = await createTicketAuthorizationContext(
        trx,
        tenant,
        user as IUserWithRoles
      );
      const [authorizedTicket] = await filterAuthorizedTickets(trx, authorizationContext, [ticket]);
      if (!authorizedTicket) {
        throw new Error('Permission denied: Cannot view ticket');
      }

      if (
        (contactId !== null && contactId !== ticket.contact_name_id) ||
        (clientId !== null && clientId !== ticket.client_id)
      ) {
        throw new Error('Permission denied: Cannot view tags for a party not on this ticket');
      }

      const chipTags = await loadDisplayTagsForEntities(trx, tenant, displayAudienceForUser(user), [
        { taggedType: 'contact', ids: [contactId] },
        { taggedType: 'client', ids: [clientId] },
      ]);
      return {
        contact: contactId ? (chipTags.get(displayTagKey('contact', contactId)) ?? []) : [],
        client: clientId ? (chipTags.get(displayTagKey('client', clientId)) ?? []) : [],
      };
    });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Resolves what the pure filter codec cannot know: the clock, the caller's time zone and
 * `project:read` bypass, and the ticket tag definition ids behind the legacy tag-text filter.
 */
async function resolveTicketFilterCodecContext(
  trx: Knex.Transaction,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  filters: ITicketListFilters,
  nowIso: string,
): Promise<TicketFilterCodecContext> {
  const timeZone = filters.dueDateFilter === 'today'
    ? await resolveUserTimeZone(trx, tenant, user.user_id)
    : 'UTC';
  const assignedToMeBypass = filters.assignedToMe
    ? await hasPermission(user as any, 'project', 'read', trx)
    : false;
  const ticketTagIdsByText = await resolveTicketTagIdsByText(trx, tenant, filters.tags);
  return { nowIso, timeZone, userId: user.user_id, assignedToMeBypass, ticketTagIdsByText };
}

/** The list's clock: the one the due-date codec reads, at the precision a quick stat's `asOf` requires. */
const currentInstantIso = () => Temporal.Now.instant().toString({ smallestUnit: 'millisecond' });

/**
 * Build the base filtered query for the ticket list.
 * Returns a Knex query builder with all JOINs and WHERE clauses applied,
 * but no SELECT, ORDER BY, LIMIT, or OFFSET.
 * Shared between getTicketsForList and getAdjacentTicketIds.
 */
async function buildTicketListBaseQuery(
  trx: Knex.Transaction,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  validatedFilters: ITicketListFilters,
  listViews: readonly TicketListViewDefinition[] = [],
  nowIso = currentInstantIso(),
): Promise<{ builder: Knex.QueryBuilder; scopedQuery: TenantScopedQuery }> {
    const scopedQuery = tenantDb(trx, tenant).scoped('tickets as t');
    let baseQuery = scopedQuery.builder;
    tenantLeftJoin(trx, tenant, baseQuery, 'tickets as mt', 't.master_ticket_id', 'mt.ticket_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'statuses as s', 't.status_id', 's.status_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'priorities as p', 't.priority_id', 'p.priority_id', {
      on: (join) => join.andOnVal('p.item_type', '=', 'ticket'),
    });
    tenantLeftJoin(trx, tenant, baseQuery, 'boards as c', 't.board_id', 'c.board_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'categories as cat', 't.category_id', 'cat.category_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'clients as comp', 't.client_id', 'comp.client_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'contacts as cn', 't.contact_name_id', 'cn.contact_name_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'client_locations as tloc', 't.location_id', 'tloc.location_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'client_portal_visibility_groups as tcg', 't.contact_group_id', 'tcg.group_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'users as u', 't.entered_by', 'u.user_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'users as au', 't.assigned_to', 'au.user_id');
    tenantLeftJoin(trx, tenant, baseQuery, 'teams as tm', 't.assigned_team_id', 'tm.team_id');

    const reportOnlyPaths = ['time_entry_report_window', 'email_processed_window', 'team_activity_window', 'sla_started_at', 'sla_response_at', 'sla_resolution_at', 'sla_target_sample'];
    if (validatedFilters.where?.clauses.some(clause => 'path' in clause && reportOnlyPaths.includes(clause.path))) {
      throw new Error('Permission denied: These ticket filters require a report drill-down');
    }
    if (validatedFilters.reportScope) {
      const reportScope = await resolveTicketPopulationScope(trx, tenant, user as IUserWithRoles, validatedFilters.reportScope);
      reportScope.apply(baseQuery);
      const { reportWhere } = validatedFilters;
      if (reportWhere) {
        const hasReportPath = (path: string) => reportWhere.clauses.some(clause => 'path' in clause && clause.path === path);
        const usesTimeEntries = hasReportPath('time_entry_report_window');
        if ((usesTimeEntries || hasReportPath('email_processed_window')) &&
          !await hasPermission(user as IUserWithRoles, 'reports', 'read', trx)) {
          throw new Error('Permission denied: Cannot view reports');
        }

        const schema = createTicketQuerySchema();
        if (usesTimeEntries) {
          const product = await tenantDb(trx, tenant).table('tenants').first('product_code');
          if (user.user_type !== 'internal' || resolveProductCode(product?.product_code).productCode !== 'psa') {
            throw new Error('Permission denied: Cannot view Time Utilization');
          }
          const { entries } = await openTimeEntryReportPopulation(trx, tenant, user as IUserWithRoles);
          const attribute = schema.attributes.time_entry_report_window;
          if (attribute.kind !== 'computed') throw new Error('Missing time entry report predicate');
          attribute.resolve = ({ alias, value }) => {
            const window = readTimeEntryReportWindow(value);
            if (!window) return { sql: 'FALSE', bindings: [] };
            const match = filterTimeEntryReportWindow(entries.clone(), window)
              .select(trx.raw('1'))
              .where('te.work_item_type', 'ticket')
              .whereRaw('?? = ??', ['te.work_item_id', `${alias}.ticket_id`])
              .toSQL();
            return { sql: `EXISTS (${match.sql})`, bindings: [...match.bindings] };
          };
        }
        const population = compilePredicateFragment(schema, reportWhere, {
          rootAlias: 't', tenant,
        });
        baseQuery.whereRaw(population.sql, population.bindings as Knex.RawBinding[]);
      }
    }

    // Every filter goes through the predicate compiler: the legacy keys are translated by the codec,
    // `filters.where` is appended, and the group compiles to one tenant-correlated boolean. There is
    // no hand-written filter SQL here; see lib/ticketQuerySchema.ts for what each path means.
    const codecContext = await resolveTicketFilterCodecContext(trx, tenant, user, validatedFilters, nowIso);
    const filterGroup: PredicateGroup = {
      join: 'and',
      clauses: [
        ticketFiltersToPredicates(validatedFilters, codecContext),
        // The selected view narrows the same group the rows and the count both compile from.
        ...ticketListViewPredicates(listViews, validatedFilters.listView),
        ...(validatedFilters.where?.clauses ?? []),
      ],
    };
    const compiled = compilePredicateFragment(
      createTicketQuerySchema(() => codecContext.nowIso),
      filterGroup,
      { rootAlias: 't', selfOrAnyChild: validatedFilters.bundleView === 'bundled', tenant }
    );
    if (compiled.sql !== 'TRUE') {
      baseQuery = baseQuery.whereRaw(compiled.sql, compiled.bindings as Knex.RawBinding[]);
    }

    if (validatedFilters.quickStat) {
      const { key, asOf = nowIso } = validatedFilters.quickStat;
      const stat = compilePredicateFragment(createTicketQuerySchema(() => asOf), ticketStatPopulation(key), {
        rootAlias: 't', tenant,
      });
      baseQuery.whereRaw(stat.sql, stat.bindings as Knex.RawBinding[]);
    }

    const canReadOrigins = validatedFilters.searchQuery?.trim()
      ? await canSearchTicketOrigins(trx, tenant, user)
      : false;
    baseQuery = applyTicketListIndexedSearchFilter(trx, baseQuery, tenant, user, validatedFilters, canReadOrigins);

    // Wrap in object to prevent Promise thenable unwrapping.
    // Knex query builders have .then(), so returning one from an async function
    // would execute the query instead of returning the builder.
    return {
      builder: baseQuery,
      scopedQuery: scopedQuery.withBuilder(baseQuery),
    };
}

/**
 * The one entry to a readable ticket list: the reader's authorization context, the named views that
 * reader is offered, and the filtered base query with the selected view composed in. Rows, counts and
 * id sets all start here, so a view cannot be applied to one and not the others.
 * A reader with no views (everyone but a principal a view provider recognises) costs nothing extra.
 */
async function openReadableTicketList(
  trx: Knex.Transaction,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  validatedFilters: ITicketListFilters,
  nowIso = currentInstantIso(),
) {
  const authorizationContext = await createTicketAuthorizationContext(trx, tenant, user as IUserWithRoles);
  if (validatedFilters.quickStat && hasTicketReadFieldRestrictions(authorizationContext)) {
    throw new Error('Permission denied: Ticket stats are unavailable when your access policy hides ticket fields');
  }
  const listViews = await resolveTicketListViews({ tenant, subject: authorizationContext.authorizationSubject });
  const { builder, scopedQuery } = await buildTicketListBaseQuery(trx, tenant, user, validatedFilters, listViews, nowIso);
  return { builder, scopedQuery, authorizationContext, listViews };
}

/**
 * Rows the reader may see under `scopedQuery`'s filters. The count of every list view and the page's
 * total both come from here, so a count can never disagree with the rows its filter returns.
 */
async function countReadableTickets(
  trx: Knex.Transaction,
  tenant: string,
  list: { builder: Knex.QueryBuilder; scopedQuery: TenantScopedQuery; authorizationContext: TicketAuthorizationContext }
): Promise<number> {
  const scoped = list.scopedQuery.clone();
  if (applyTicketReadAuthorizationSql(scoped, trx, tenant, list.authorizationContext).supported) {
    const row = await scoped.builder.clone().clearSelect().clearOrder()
      .countDistinct<{ count: string | number }[]>({ count: 't.ticket_id' }).first();
    return Number((row as { count?: string | number } | undefined)?.count ?? 0);
  }
  const rows = await list.builder.clone().clearSelect().clearOrder()
    .select('t.ticket_id', 't.entered_by', 't.assigned_to', 't.client_id', 't.contact_name_id', 't.board_id', 't.assigned_team_id', 't.contact_group_id', 't.billing_profile_id', 't.attributes');
  return (await authorizeTicketReads(trx, list.authorizationContext, rows)).length;
}

/** One aggregate over the list with its quick-stat narrowing removed. */
async function summarizeTicketStats(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  filters: ITicketListFilters,
  list: Awaited<ReturnType<typeof openReadableTicketList>>,
  asOf: string,
  nowIso: string,
): Promise<TicketStats | undefined> {
  if (hasTicketReadFieldRestrictions(list.authorizationContext)) return undefined;

  const base = filters.quickStat
    ? await buildTicketListBaseQuery(trx, tenant, user, { ...filters, quickStat: undefined }, list.listViews, nowIso)
    : list;
  const scoped = base.scopedQuery.clone();
  let readableQuery = scoped.builder;
  if (!applyTicketReadAuthorizationSql(scoped, trx, tenant, list.authorizationContext).supported) {
    const candidates = await base.builder.clone().clearSelect().clearOrder().distinct('t.ticket_id');
    const targets = await decideTicketReadTargets(trx, tenant, list.authorizationContext,
      candidates.map(({ ticket_id }) => ticket_id));
    if (targets.some(target => target.redactedFields.length > 0)) return undefined;
    readableQuery = base.builder.clone().whereRaw('t.ticket_id = ANY(?::uuid[])', [targets.map(target => target.id)]);
  }

  const schema = createTicketQuerySchema(() => asOf);
  const row = await readableQuery.clearSelect().clearOrder().select(TICKET_STAT_KEYS.map(key => {
    const predicate = compilePredicateFragment(schema, ticketStatPopulation(key), { rootAlias: 't', tenant });
    return trx.raw(`COUNT(DISTINCT t.ticket_id) FILTER (WHERE ${predicate.sql}) AS ??`,
      [...predicate.bindings as Knex.RawBinding[], key]);
  })).first();

  return {
    asOf,
    counts: Object.fromEntries(TICKET_STAT_KEYS.map(key => [key, Number(row?.[key] ?? 0)])) as TicketStats['counts'],
  };
}

/** Each view the reader is offered, with the number of rows it returns under the current filters. */
async function summarizeTicketListViews(
  trx: Knex.Transaction,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  validatedFilters: ITicketListFilters,
  listViews: readonly TicketListViewDefinition[],
  authorizationContext: TicketAuthorizationContext
): Promise<ITicketListViewSummary[] | undefined> {
  if (listViews.length === 0) return undefined;
  // Sequential: one transaction connection, and each count is the page's own count path.
  const summaries: ITicketListViewSummary[] = [];
  for (const view of listViews) {
    const { builder, scopedQuery } = await buildTicketListBaseQuery(trx, tenant, user, { ...validatedFilters, listView: view.key }, listViews);
    const count = await countReadableTickets(trx, tenant, { builder, scopedQuery, authorizationContext });
    summaries.push({ key: view.key, labelKey: view.labelKey, defaultLabel: view.defaultLabel, count });
  }
  return summaries;
}

function buildTicketListSearchPrefixTsquery(raw: string): string | null {
  const tokens = raw
    .toLowerCase()
    .replace(TICKET_LIST_SEARCH_TSQUERY_UNSAFE_RE, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return null;
  }

  return tokens.map((token) => `${token}:*`).join(' & ');
}

function tenantScopedDerivedTableSql(
  conn: Knex | Knex.Transaction,
  tenant: string,
  tableName: string,
  alias: string
): { sql: string; bindings: Knex.RawBinding[] } {
  const scoped = tenantDb(conn, tenant)
    .table(tableName)
    .select('*')
    .toSQL();

  return {
    sql: `(${scoped.sql}) ${alias}`,
    bindings: scoped.bindings as Knex.RawBinding[],
  };
}

function tenantWhereColumnSql(
  conn: Knex | Knex.Transaction,
  tenant: string,
  leftTenantColumn: string,
  rightTenantColumn: string
): { sql: string; bindings: Knex.RawBinding[] } {
  const fragmentSource = (conn as Knex)('__tenant_where_fragment__').select(conn.raw('1'));

  tenantDb(conn, tenant).tenantWhereColumn(fragmentSource, leftTenantColumn, rightTenantColumn);

  const compiled = fragmentSource.toSQL();
  const marker = ' where ';
  const markerIndex = compiled.sql.indexOf(marker);

  if (markerIndex < 0) {
    throw new Error('Tenant where-column SQL fragment marker was not present in compiled SQL.');
  }

  return {
    sql: compiled.sql.slice(markerIndex + marker.length),
    bindings: compiled.bindings as Knex.RawBinding[],
  };
}

function tenantJoinSubquerySql(
  facade: ReturnType<typeof tenantDb>,
  conn: Knex | Knex.Transaction,
  subquery: Knex.QueryBuilder | Knex.Raw,
  left: string | Knex.Raw,
  right: string | Knex.Raw,
  options: Parameters<ReturnType<typeof tenantDb>['tenantJoinSubquery']>[4]
): { sql: string; bindings: Knex.RawBinding[] } {
  const fragmentSource = (conn as Knex)('__tenant_join_fragment__').select(conn.raw('1'));

  facade.tenantJoinSubquery(
    fragmentSource,
    subquery as unknown as Knex.QueryBuilder,
    left as unknown as string,
    right as unknown as string,
    options
  );

  const compiled = fragmentSource.toSQL();
  const marker = ' from "__tenant_join_fragment__" ';
  const markerIndex = compiled.sql.indexOf(marker);

  if (markerIndex < 0) {
    throw new Error('Tenant join subquery SQL fragment marker was not present in compiled SQL.');
  }

  return {
    sql: compiled.sql.slice(markerIndex + marker.length),
    bindings: compiled.bindings as Knex.RawBinding[],
  };
}

function applyTicketListIndexedSearchFilter(
  trx: Knex.Transaction,
  baseQuery: Knex.QueryBuilder,
  tenant: string,
  user: { user_id: string; user_type?: string; clientId?: string | null },
  validatedFilters: ITicketListFilters,
  canReadOrigins: boolean,
): Knex.QueryBuilder {
  const rawSearch = validatedFilters.searchQuery?.replace(/\s+/g, ' ').trim();
  if (!rawSearch) {
    return baseQuery;
  }

  const prefixTsquery = buildTicketListSearchPrefixTsquery(rawSearch);
  const { exact: identifier, prefix: identifierPrefix, isFullNumber } = deriveSearchIdentifierMatch(rawSearch);
  const includeBundledChildren = validatedFilters.bundleView === 'bundled';
  const isInternalUser = isMspPrincipalUserType(user.user_type);
  const clientScopePredicate = isInternalUser
    ? 'TRUE'
    : user.clientId
      ? '(si.client_scope_id IS NULL OR si.client_scope_id = ?::uuid)'
      : 'si.client_scope_id IS NULL';
  const clientScopeBindings = isInternalUser || !user.clientId ? [] : [user.clientId];
  const ilikePattern = `%${rawSearch}%`;
  const searchIndex = restrictTicketOriginSearch(
    tenantScopedDerivedTableSql(trx, tenant, 'app_search_index', 'si'), canReadOrigins, 'si');
  const titleSearchTickets = tenantScopedDerivedTableSql(trx, tenant, 'tickets', 't2');

  // Citus cannot push down an OR that mixes correlated EXISTS against two different
  // distributed tables (app_search_index vs tickets). Rewrite as UNION ALL of
  // single-table legs joined back on the distribution column (tenant) plus ticket_id;
  // each leg is independently pushdown-safe and the outer join is co-located.
  const legA = `
        SELECT
          CASE WHEN si.object_type = 'ticket_comment' THEN si.parent_id::uuid
               ELSE si.object_id::uuid END AS ticket_id,
          si.tenant
        FROM ${searchIndex.sql}
        CROSS JOIN (
          SELECT
            websearch_to_tsquery('english', ?) AS tsq,
            CASE WHEN ?::text IS NULL THEN NULL ELSE to_tsquery('english', ?::text) END AS prefix_tsq,
            ?::text AS raw,
            ?::text AS identifier,
            ?::text AS identifier_prefix,
            ?::boolean AS fuzzy_enabled
        ) q
        WHERE si.object_type = ANY(?::text[])
          AND (si.required_permission IS NULL OR si.required_permission = ANY(?::text[]))
          AND (cardinality(si.visible_to_user_ids) = 0 OR si.visible_to_user_ids && ARRAY[?]::uuid[])
          AND (si.is_internal_only = false OR ?::boolean = true)
          AND (si.is_private = false OR si.visible_to_user_ids && ARRAY[?]::uuid[])
          AND ${clientScopePredicate}
          AND (
            si.search_vector @@ q.tsq
            OR (q.prefix_tsq IS NOT NULL AND si.search_vector @@ q.prefix_tsq)
            OR si.title ILIKE '%' || q.raw || '%'
            OR coalesce(si.subtitle, '') ILIKE '%' || q.raw || '%'
            OR (q.fuzzy_enabled AND si.title % q.raw)
            OR (q.fuzzy_enabled AND coalesce(si.subtitle, '') % q.raw)
            OR (q.identifier IS NOT NULL AND lower(coalesce(si.metadata->>'identifier', '')) = q.identifier)
            OR (q.identifier_prefix IS NOT NULL AND lower(coalesce(si.metadata->>'identifier', '')) LIKE q.identifier_prefix || '%')
          )
  `;
  const legABindings: Knex.RawBinding[] = [
    ...searchIndex.bindings,
    rawSearch,
    prefixTsquery,
    prefixTsquery,
    rawSearch,
    identifier,
    identifierPrefix,
    !isFullNumber,
    ['ticket', 'ticket_comment'],
    ['ticket:read'],
    user.user_id,
    isInternalUser,
    user.user_id,
    ...clientScopeBindings,
  ];

  const legB = `
        SELECT t2.ticket_id, t2.tenant
        FROM ${titleSearchTickets.sql}
        WHERE (t2.title ILIKE ? OR t2.ticket_number ILIKE ?)
  `;
  const legBBindings: Knex.RawBinding[] = [
    ...titleSearchTickets.bindings,
    ilikePattern,
    ilikePattern,
  ];

  // Leg A also surfaces bundled-child matches under the master when bundleView='bundled':
  // a search-index hit on a child ticket (or its comment) maps to the master ticket id.
  let legD = '';
  const legDBindings: Knex.RawBinding[] = [];
  if (includeBundledChildren) {
    const bundledSearchIndex = restrictTicketOriginSearch(
      tenantScopedDerivedTableSql(trx, tenant, 'app_search_index', 'si'), canReadOrigins, 'si');
    const childTickets = tenantScopedDerivedTableSql(trx, tenant, 'tickets', 'child');
    const titleSearchChildTickets = tenantScopedDerivedTableSql(trx, tenant, 'tickets', 'tc');
    const childSearchIndexTenantPredicate = tenantWhereColumnSql(trx, tenant, 'child.tenant', 'si.tenant');

    legD = `
        UNION ALL
        SELECT child.master_ticket_id AS ticket_id, child.tenant
        FROM ${bundledSearchIndex.sql}
        CROSS JOIN (
          SELECT
            websearch_to_tsquery('english', ?) AS tsq,
            CASE WHEN ?::text IS NULL THEN NULL ELSE to_tsquery('english', ?::text) END AS prefix_tsq,
            ?::text AS raw,
            ?::text AS identifier,
            ?::text AS identifier_prefix,
            ?::boolean AS fuzzy_enabled
        ) q
        JOIN ${childTickets.sql}
          ON ${childSearchIndexTenantPredicate.sql}
         AND child.master_ticket_id IS NOT NULL
         AND (
           (si.object_type = 'ticket' AND child.ticket_id::text = si.object_id)
           OR (si.object_type = 'ticket_comment' AND child.ticket_id::text = si.parent_id)
         )
        WHERE si.object_type = ANY(?::text[])
          AND (si.required_permission IS NULL OR si.required_permission = ANY(?::text[]))
          AND (cardinality(si.visible_to_user_ids) = 0 OR si.visible_to_user_ids && ARRAY[?]::uuid[])
          AND (si.is_internal_only = false OR ?::boolean = true)
          AND (si.is_private = false OR si.visible_to_user_ids && ARRAY[?]::uuid[])
          AND ${clientScopePredicate}
          AND (
            si.search_vector @@ q.tsq
            OR (q.prefix_tsq IS NOT NULL AND si.search_vector @@ q.prefix_tsq)
            OR si.title ILIKE '%' || q.raw || '%'
            OR coalesce(si.subtitle, '') ILIKE '%' || q.raw || '%'
            OR (q.fuzzy_enabled AND si.title % q.raw)
            OR (q.fuzzy_enabled AND coalesce(si.subtitle, '') % q.raw)
            OR (q.identifier IS NOT NULL AND lower(coalesce(si.metadata->>'identifier', '')) = q.identifier)
            OR (q.identifier_prefix IS NOT NULL AND lower(coalesce(si.metadata->>'identifier', '')) LIKE q.identifier_prefix || '%')
          )

        UNION ALL
        SELECT tc.master_ticket_id AS ticket_id, tc.tenant
        FROM ${titleSearchChildTickets.sql}
        WHERE tc.master_ticket_id IS NOT NULL
          AND (tc.title ILIKE ? OR tc.ticket_number ILIKE ?)
    `;
    legDBindings.push(
      ...bundledSearchIndex.bindings,
      rawSearch,
      prefixTsquery,
      prefixTsquery,
      rawSearch,
      identifier,
      identifierPrefix,
      !isFullNumber,
      ...childTickets.bindings,
      ...childSearchIndexTenantPredicate.bindings,
      ['ticket', 'ticket_comment'],
      ['ticket:read'],
      user.user_id,
      isInternalUser,
      user.user_id,
      ...clientScopeBindings,
      ...titleSearchChildTickets.bindings,
      ilikePattern,
      ilikePattern,
    );
  }

  const unionSql = `
    (
      SELECT DISTINCT ticket_id, tenant FROM (
        ${legA}
        UNION ALL
        ${legB}
        ${legD}
      ) u
    ) as sm
  `;
  const unionBindings: Knex.RawBinding[] = [
    ...legABindings,
    ...legBBindings,
    ...legDBindings,
  ];
  const searchMatchesJoin = tenantJoinSubquerySql(
    tenantDb(trx, tenant),
    trx,
    trx.raw(unionSql, unionBindings),
    'sm.ticket_id',
    't.ticket_id',
    {
      rootTenantColumn: 't.tenant',
      joinedTenantColumn: 'sm.tenant',
    }
  );

  return baseQuery.joinRaw(searchMatchesJoin.sql, searchMatchesJoin.bindings as unknown as Knex.Value[]);
}

/**
 * Apply sort ordering to a ticket list query.
 * Shared between getTicketsForList and getAdjacentTicketIds.
 */
function applyTicketListSort(
  query: Knex.QueryBuilder,
  tenant: string,
  validatedFilters: ITicketListFilters
): Knex.QueryBuilder {
    const sortDirection: 'asc' | 'desc' = validatedFilters.sortDirection ?? 'desc';
    const selectedSort = resolveTicketListSortSpec(validatedFilters.sortBy);

    return query
      .modify(queryBuilder => {
        if (selectedSort.activity) {
          const activity = ticketLatestActivitySql(tenant);
          queryBuilder.orderByRaw(`${activity.sql} ${sortDirection}`, activity.bindings);
        } else if (selectedSort.rawExpression) {
          queryBuilder.orderByRaw(`${selectedSort.rawExpression} ${sortDirection}`);
        } else if (selectedSort.column) {
          queryBuilder.orderBy(selectedSort.column, sortDirection);
        } else {
          queryBuilder.orderBy('t.entered_at', sortDirection);
        }
      })
      .orderBy('t.ticket_id', 'desc');
}

/**
 * Get the ORDER BY clause as a raw SQL string for use in window functions.
 * Mirrors applyTicketListSort but returns a string instead of modifying a query.
 */
function getTicketListSortOrderByClause(
  tenant: string,
  validatedFilters: ITicketListFilters
): { sql: string; bindings: Knex.RawBinding[] } {
    const sortDirection: 'asc' | 'desc' = validatedFilters.sortDirection ?? 'desc';
    const selectedSort = resolveTicketListSortSpec(validatedFilters.sortBy);

    let primarySort: string;
    let bindings: Knex.RawBinding[] = [];
    if (selectedSort.activity) {
      const activity = ticketLatestActivitySql(tenant);
      primarySort = `${activity.sql} ${sortDirection}`;
      bindings = activity.bindings;
    } else if (selectedSort.rawExpression) {
      primarySort = `${selectedSort.rawExpression} ${sortDirection}`;
    } else if (selectedSort.column) {
      primarySort = `${selectedSort.column} ${sortDirection}`;
    } else {
      primarySort = `t.entered_at ${sortDirection}`;
    }

    return { sql: `${primarySort}, t.ticket_id DESC`, bindings };
}

/**
 * Validate and clean filter values, clearing "$undefined" string sentinel values.
 */
function cleanFilterValues(validatedFilters: ITicketListFilters): ITicketListFilters {
    if (validatedFilters.boardId === '$undefined') {
      validatedFilters.boardId = undefined;
    }
    if (validatedFilters.categoryId === '$undefined') {
      validatedFilters.categoryId = undefined;
    }
    if (validatedFilters.clientId === '$undefined') {
      validatedFilters.clientId = undefined;
    }
    if (validatedFilters.contactId === '$undefined') {
      validatedFilters.contactId = undefined;
    }
    return validatedFilters;
}

/**
 * The read scope bundle statistics count children through: the reader's ticket read narrowing (the very
 * rules the list is narrowed by), so a bundle row never counts, or names the client of, a child the reader
 * could not open. Unrestricted readers get a no-op scope and the statistics are unchanged.
 */
function bundleChildReadScope(context: TicketAuthorizationContext): TicketReadScope {
  return createTicketReadScopeFromRules({
    subject: context.authorizationSubject,
    bundleRules: context.ticketReadBundleNarrowingRules,
    builtinRules: context.contactVisibility === undefined ? [] : [{ template: 'contact_visibility' }],
    selectedBoardIds: context.selectedBoardIds,
    contactVisibility: context.contactVisibility,
  });
}


function mapTicketListItems(tickets: any[]): ITicketListItem[] {
  return tickets.map((ticket: any): ITicketListItem => {
    const {
      status_id,
      priority_id,
      board_id,
      category_id,
      entered_by,
      status_name,
      priority_name,
      priority_color,
      board_name,
      category_name,
      client_name,
      contact_name,
      ticket_location_name,
      entered_by_name,
      assigned_to_name,
      assigned_team_name,
      additional_agent_count,
      additional_agents,
      bundle_child_count,
      bundle_open_child_count,
      bundle_distinct_client_count,
      bundle_master_ticket_number,
      latest_activity_at,
      __ticket_read_has_redactions,
      // NOTE: Legacy ITIL fields removed - now using unified system
      ...rest
    } = ticket;

    const convertedRest = convertDates(rest);
    // Clean up null optional fields to undefined for type compatibility
    if (convertedRest.itil_impact === null) {
      convertedRest.itil_impact = undefined;
    }
    if (convertedRest.itil_urgency === null) {
      convertedRest.itil_urgency = undefined;
    }
    if (convertedRest.itil_priority_level === null) {
      convertedRest.itil_priority_level = undefined;
    }
    if (convertedRest.due_date === null) {
      convertedRest.due_date = undefined;
    }
    return {
      ...convertedRest,
      status_id: status_id || null,
      priority_id: priority_id || null,
      board_id: board_id || null,
      category_id: category_id || null,
      entered_by: entered_by || null,
      status_name: status_name || 'Unknown',
      priority_name: priority_name || 'Unknown',
      priority_color: priority_color || '#6B7280',
      board_name: board_name || 'Unknown',
      category_name: category_name || 'Unknown',
      client_name: client_name || 'Unknown',
      contact_name: contact_name || null,
      ticket_location_name: ticket_location_name || null,
      entered_by_name: entered_by_name || 'Unknown',
      assigned_to_name: assigned_to_name || null,
      assigned_team_name: assigned_team_name || null,
      additional_agent_count: additional_agent_count || 0,
      additional_agents: additional_agents || [],
      bundle_child_count: typeof bundle_child_count === 'number' ? bundle_child_count : Number.parseInt(String(bundle_child_count ?? '0'), 10) || 0,
      bundle_open_child_count: typeof bundle_open_child_count === 'number' ? bundle_open_child_count : Number.parseInt(String(bundle_open_child_count ?? '0'), 10) || 0,
      bundle_distinct_client_count: typeof bundle_distinct_client_count === 'number' ? bundle_distinct_client_count : Number.parseInt(String(bundle_distinct_client_count ?? '0'), 10) || 0,
      bundle_master_ticket_number: bundle_master_ticket_number ?? null,
      latest_activity_at: latest_activity_at instanceof Date
        ? latest_activity_at.toISOString()
        : latest_activity_at ?? null,
      __ticket_read_has_redactions: __ticket_read_has_redactions === true,
    };
  });
}

/**
 * The enrichment every list-shaped ticket fetch shares: batched agent/team
 * avatars, client logos, and tags for a set of already-authorized rows. Both the
 * paginated list and the by-id loader (smart search hydration) end here so a
 * row rendered from either path carries the same metadata.
 */
export interface TicketListRowsWithMetadata {
  tickets: ITicketListItem[];
  metadata: {
    agentAvatarUrls: Record<string, string | null>;
    teamAvatarUrls: Record<string, string | null>;
    ticketTags: Record<string, ITag[]>;
  };
}

/**
 * Resolve `latest_activity_actor` for a page of list rows. Two batched lookups
 * keyed on the page's ticket ids (bounded by page size, not the filtered set):
 * the newest published comment per ticket, and display names for every user and
 * contact that could be the actor. The list SQL, sort and count are untouched.
 */
async function attachLatestActivityActors(
  trx: Knex.Transaction,
  tenant: string,
  ticketListItems: ITicketListItem[],
  ticketIds: string[]
): Promise<void> {
  if (ticketIds.length === 0) {
    return;
  }

  // Same visibility filter as ticketLatestActivitySql.
  const commentRows: Array<{
    ticket_id: string;
    created_at: Date | string;
    user_id: string | null;
    contact_id: string | null;
    is_system_generated: boolean | null;
    email: unknown;
  }> = (await trx.raw(
    `SELECT DISTINCT ON (ticket_id) ticket_id, created_at, user_id, contact_id,
            is_system_generated, metadata->'email' AS email
       FROM comments
      WHERE tenant = ? AND ticket_id = ANY(?)
        AND deleted_at IS NULL AND publish_state = 'published'
        AND ${mainStreamCommentCondition('comments')}
      ORDER BY ticket_id, created_at DESC`,
    [tenant, ticketIds]
  )).rows;

  const latestCommentByTicket = new Map<string, (typeof commentRows)[number]>();
  const userIds = new Set<string>();
  const contactIds = new Set<string>();
  for (const comment of commentRows) {
    latestCommentByTicket.set(comment.ticket_id, comment);
    if (comment.user_id) userIds.add(comment.user_id);
    if (comment.contact_id) contactIds.add(comment.contact_id);
  }
  for (const ticket of ticketListItems) {
    if (ticket.updated_by) userIds.add(ticket.updated_by);
    if (ticket.entered_by) userIds.add(ticket.entered_by);
  }

  const [userRows, contactRows] = await Promise.all([
    userIds.size > 0
      ? tenantScopedTable(trx, 'users', tenant)
          .whereIn('user_id', Array.from(userIds))
          .select('user_id', 'first_name', 'last_name', 'user_type')
      : Promise.resolve([]),
    contactIds.size > 0
      ? tenantScopedTable(trx, 'contacts', tenant)
          .whereIn('contact_name_id', Array.from(contactIds))
          .select('contact_name_id', 'full_name')
      : Promise.resolve([]),
  ]);

  const names: LatestActivityNames = { users: {}, contacts: {} };
  for (const user of userRows as any[]) {
    names.users[user.user_id] = {
      name: `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim(),
      userType: user.user_type,
    };
  }
  for (const contact of contactRows as any[]) {
    names.contacts[contact.contact_name_id] = contact.full_name;
  }

  for (const ticket of ticketListItems) {
    if ((ticket as any).__ticket_read_has_redactions) continue;
    ticket.latest_activity_actor = resolveLatestActivityActor(
      ticket,
      latestCommentByTicket.get(ticket.ticket_id as string) ?? null,
      names
    );
  }
}

async function enrichTicketListItems(
  trx: Knex.Transaction,
  tenant: string,
  ticketListItems: ITicketListItem[]
): Promise<TicketListRowsWithMetadata> {
  // Fetch metadata in parallel: avatar URLs, team avatar URLs, ticket tags
  const visibleTicketItems = ticketListItems.filter((ticket: any) => !ticket.__ticket_read_has_redactions);
  const ticketIds = visibleTicketItems
    .map((t: ITicketListItem) => t.ticket_id)
    .filter((id: string | undefined): id is string => id !== undefined);

  const agentUserIds = new Set<string>();
  visibleTicketItems.forEach((ticket: ITicketListItem) => {
    if (ticket.assigned_to) {
      agentUserIds.add(ticket.assigned_to);
    }
    ticket.additional_agents?.forEach((agent: { user_id: string }) => {
      agentUserIds.add(agent.user_id);
    });
  });

  const teamIds = new Set<string>();
  visibleTicketItems.forEach((ticket: ITicketListItem) => {
    if (ticket.assigned_team_id) {
      teamIds.add(ticket.assigned_team_id);
    }
  });

  const clientIds = new Set<string>();
  visibleTicketItems.forEach((ticket: ITicketListItem) => {
    if (ticket.client_id) {
      clientIds.add(ticket.client_id);
    }
  });

  const contactIds = new Set<string>();
  visibleTicketItems.forEach((ticket: ITicketListItem) => {
    if (ticket.contact_name_id) {
      contactIds.add(ticket.contact_name_id);
    }
  });

  const [agentAvatarUrlsMap, teamAvatarUrlsMap, ticketTagRows, clientLogoUrlsMap, contactAvatarUrlsMap] = await Promise.all([
    agentUserIds.size > 0
      ? getEntityImageUrlsBatch('user', Array.from(agentUserIds), tenant)
      : Promise.resolve(new Map<string, string | null>()),
    teamIds.size > 0
      ? getEntityImageUrlsBatch('team', Array.from(teamIds), tenant)
      : Promise.resolve(new Map<string, string | null>()),
    ticketIds.length > 0
      ? tenantDb(trx, tenant)
          .tenantJoin(
            tenantScopedTable(trx, 'tag_mappings as tm', tenant),
            'tag_definitions as td',
            'tm.tag_id',
            'td.tag_id'
          )
          .whereIn('tm.tagged_id', ticketIds)
          .where('tm.tagged_type', 'ticket')
          .select(
            'tm.mapping_id',
            'td.tag_id',
            'td.tag_text',
            'tm.tagged_id',
            'tm.tagged_type',
            'td.board_id',
            'td.background_color',
            'td.text_color'
          )
      : Promise.resolve([]),
    clientIds.size > 0
      ? getClientLogoUrlsBatch(Array.from(clientIds), tenant)
      : Promise.resolve(new Map<string, string | null>()),
    contactIds.size > 0
      ? getContactAvatarUrlsBatchAction(Array.from(contactIds), tenant)
      : Promise.resolve(new Map<string, string | null>()),
  ]);

  // Attach batched client logo and contact avatar URLs to each row (single query each, no N+1).
  visibleTicketItems.forEach((ticket: ITicketListItem) => {
    ticket.client_logo_url = ticket.client_id ? (clientLogoUrlsMap.get(ticket.client_id) ?? null) : null;
    ticket.contact_avatar_url = ticket.contact_name_id
      ? (contactAvatarUrlsMap.get(ticket.contact_name_id) ?? null)
      : null;
  });

  await attachLatestActivityActors(trx, tenant, ticketListItems, ticketIds);
  for (const ticket of ticketListItems) {
    delete (ticket as any).__ticket_read_has_redactions;
  }

  // Convert Maps to Records for serialization
  const agentAvatarUrls: Record<string, string | null> = {};
  agentAvatarUrlsMap.forEach((url, id) => { agentAvatarUrls[id] = url; });

  const teamAvatarUrls: Record<string, string | null> = {};
  teamAvatarUrlsMap.forEach((url, id) => { teamAvatarUrls[id] = url; });

  // Group tags by ticket ID
  const ticketTags: Record<string, ITag[]> = {};
  ticketTagRows.forEach((tag: any) => {
    const tagObj: ITag = {
      tag_id: tag.mapping_id,
      tenant,
      tag_text: tag.tag_text,
      tagged_id: tag.tagged_id,
      tagged_type: tag.tagged_type,
      background_color: tag.background_color,
      text_color: tag.text_color,
    };
    if (!ticketTags[tag.tagged_id]) {
      ticketTags[tag.tagged_id] = [];
    }
    ticketTags[tag.tagged_id].push(tagObj);
  });
  return {
    tickets: ticketListItems as ITicketListItem[],
    metadata: {
      agentAvatarUrls,
      teamAvatarUrls,
      ticketTags,
    },
  };
}

/**
 * Get tickets for list with page-based pagination
 * This replaces cursor-based pagination with traditional page-based approach
 */
export const getTicketsForList = withAuth(async (
  user,
  { tenant },
  filters: ITicketListFilters,
  page: number = 1,
  pageSize: number = 10,
  includeStats = false,
): Promise<{ tickets: ITicketListItem[], totalCount: number, loadedAt: number, metadata: { agentAvatarUrls: Record<string, string | null>, teamAvatarUrls: Record<string, string | null>, ticketTags: Record<string, ITag[]> }, views?: ITicketListViewSummary[], stats?: TicketStats, seatResponsibilityOffered?: boolean, seatHandoffDirection?: TicketHandoffDirection } | TicketActionError> => {
  const {knex: db} = await createTenantKnex();

  return withTransaction(db, async (trx) => {
    try {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view tickets');
      }

      const validatedFilters = cleanFilterValues(
        validateData(ticketListFiltersSchema, filters) as ITicketListFilters
      );

    // Build base query for filtering
    const nowIso = currentInstantIso();
    const asOf = validatedFilters.quickStat?.asOf ?? nowIso;
    const list = await openReadableTicketList(trx, tenant, user, validatedFilters, nowIso);
    const { builder: baseQuery, scopedQuery, authorizationContext, listViews } = list;
    const stats = includeStats === true
      ? await summarizeTicketStats(trx, tenant, user, validatedFilters, list, asOf, nowIso)
      : undefined;

    let totalCount = 0;
    let ticketListItems: ITicketListItem[] = [];
    const normalizedPage = Math.max(1, Number.isFinite(page) ? Math.floor(page) : 1);
    const normalizedPageSize = Math.max(1, Number.isFinite(pageSize) ? Math.floor(pageSize) : 10);
    const offset = (normalizedPage - 1) * normalizedPageSize;
    const scopedBaseQuery = scopedQuery.clone();
    const authSqlResult = applyTicketReadAuthorizationSql(scopedBaseQuery, trx, tenant, authorizationContext);

    if (authSqlResult.supported) {
      // The page total is the same count every list view shows (countReadableTickets).
      const countQuery = countReadableTickets(trx, tenant, { builder: baseQuery, scopedQuery, authorizationContext });

      const pageReadInputsQuery = applyTicketListSort(
        buildTicketListItemsQuery(trx, tenant, scopedBaseQuery.builder, displayAudienceForUser(user), [], bundleChildReadScope(authorizationContext)),
        tenant,
        validatedFilters
      )
        .clearSelect()
        .select(
          't.ticket_id', 't.entered_by', 't.assigned_to', 't.client_id', 't.contact_name_id',
          't.board_id', 't.assigned_team_id', 't.contact_group_id', 't.billing_profile_id',
          trx.raw("jsonb_build_object('watch_list', t.attributes->'watch_list') as attributes")
        )
        .limit(normalizedPageSize)
        .offset(offset);

      const [count, pageReadInputs] = await Promise.all([countQuery, pageReadInputsQuery]);
      const orderedIds = pageReadInputs.map((row: { ticket_id: string }) => row.ticket_id);
      const targets = await decideTicketReadTargetsFromRows(trx, authorizationContext, orderedIds, pageReadInputs);
      const pageTickets = await loadTicketRowsByReadTargets(
        trx, tenant, scopedBaseQuery.builder, displayAudienceForUser(user), targets, orderedIds, bundleChildReadScope(authorizationContext)
      );
      totalCount = count;
      ticketListItems = readableTicketListItemsForTargets(pageTickets, targets);
    } else {
      // The fallback query selects identities only. Authorization inputs are loaded separately, and final
      // display rows are fetched once per effective redaction set through masked SQL projections.
      const orderedCandidateIds = await applyTicketListSort(
        buildTicketListItemsQuery(trx, tenant, baseQuery, displayAudienceForUser(user), [], bundleChildReadScope(authorizationContext)),
        tenant,
        validatedFilters
      ).clearSelect().select('t.ticket_id');
      const candidateIds: string[] = orderedCandidateIds.map((row: { ticket_id: string }) => row.ticket_id);
      const targets = await decideTicketReadTargets(trx, tenant, authorizationContext, candidateIds);
      const allowedIds = new Set(targets.map((target) => target.id));
      const authorizedIds = candidateIds.filter((id) => allowedIds.has(id));
      totalCount = authorizedIds.length;
      const paginatedIds = authorizedIds.slice(
        (page - 1) * pageSize,
        (page - 1) * pageSize + pageSize
      );
      const pageTargets = targets.filter((target) => paginatedIds.includes(target.id));
      const pageTickets = await loadTicketRowsByReadTargets(
        trx, tenant, baseQuery, displayAudienceForUser(user), pageTargets, paginatedIds, bundleChildReadScope(authorizationContext)
      );
      ticketListItems = readableTicketListItemsForTargets(pageTickets, pageTargets);
    }

    const enriched = await enrichTicketListItems(trx, tenant, ticketListItems);
    const views = await summarizeTicketListViews(trx, tenant, user, validatedFilters, listViews, authorizationContext);
    // Responsibility column: asked only of a reader a provider offers it to (a tenant the seat shape is not released for resolves to none, with no query).
    const responsibility = await resolveTicketResponsibility({ tenant, subject: authorizationContext.authorizationSubject });
    // Bulk handoff: the direction this reader may hand tickets over, and the revision each row's handoff must name.
    // Offered on the bulk actions' own terms (an internal user who may update tickets), so the list is the one place
    // that decides the offer: the page's role-permission list is not, since a seat technician's role cannot read it.
    // Asked only once a provider offers a direction, so a tenant the seat shape is not released for pays nothing.
    const offeredHandoff = await resolveTicketHandoff({ tenant, subject: authorizationContext.authorizationSubject });
    const handoff = offeredHandoff && user.user_type === 'internal' && await hasPermission(user, 'ticket', 'update', trx)
      ? offeredHandoff
      : null;
    // One read serves both: the responsibility column and the handoff revisions come from the same statement.
    const reader = responsibility ?? handoff?.provider ?? null;
    if (reader) {
      const states = await reader.readStates(trx, tenant, enriched.tickets.flatMap((ticket) => ticket.ticket_id ? [ticket.ticket_id] : []));
      const handoffStates = handoff && handoff.provider !== reader
        ? await handoff.provider.readStates(trx, tenant, enriched.tickets.flatMap((ticket) => ticket.ticket_id ? [ticket.ticket_id] : []))
        : states;
      for (const ticket of enriched.tickets) {
        const id = ticket.ticket_id;
        if (responsibility) ticket.seat_responsibility = (id && states.get(id)?.responsibility) || null;
        const state = id ? handoffStates.get(id) : undefined;
        if (handoff && state) {
          ticket.seat_responsibility ??= state.responsibility;
          ticket.seat_responsibility_revision = state.revision;
        }
      }
    }
    return {
      tickets: enriched.tickets,
      totalCount,
      // Classification starts at query completion, so an event during a slow
      // request is either represented by this snapshot or remains pending.
      loadedAt: Date.now(),
      metadata: enriched.metadata,
      ...(views ? { views } : {}),
      ...(stats ? { stats } : {}),
      ...(responsibility ? { seatResponsibilityOffered: true } : {}),
      ...(handoff ? { seatHandoffDirection: handoff.direction } : {}),
    };
    } catch (error) {
      const expected = ticketListActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Failed to fetch tickets:', error);
      throw error;
    }
  });
});

/**
 * Get all ticket IDs matching the current filters (no pagination).
 * Used for "select all matching" functionality.
 */
export const getAllMatchingTicketIds = withAuth(async (
  user,
  { tenant },
  filters: ITicketListFilters
): Promise<string[] | TicketActionError> => {
  const {knex: db} = await createTenantKnex();

  return withTransaction(db, async (trx) => {
    try {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view tickets');
      }

      const validatedFilters = cleanFilterValues(
        validateData(ticketListFiltersSchema, filters) as ITicketListFilters
      );

      const { builder: baseQuery, scopedQuery, authorizationContext, listViews } = await openReadableTicketList(trx, tenant, user, validatedFilters);

      const scopedBaseQuery = scopedQuery.clone();
      const authSqlResult = applyTicketReadAuthorizationSql(scopedBaseQuery, trx, tenant, authorizationContext);
      const rows = authSqlResult.supported
        ? await scopedBaseQuery.builder
            .clearSelect()
            .clearOrder()
            .select('t.ticket_id')
        : await filterAuthorizedTickets(
            trx,
            authorizationContext,
            await baseQuery
              .clone()
              .clearSelect()
              .clearOrder()
              .select('t.ticket_id', 't.entered_by', 't.assigned_to', 't.client_id', 't.contact_name_id', 't.board_id', 't.assigned_team_id', 't.contact_group_id', 't.billing_profile_id', trx.raw("jsonb_build_object('watch_list', t.attributes->'watch_list') as attributes"))
          );

      const ticketIds: Array<string | null | undefined> = rows.map((row: { ticket_id?: string | null }) => row.ticket_id);
      return ticketIds.filter((ticketId): ticketId is string => typeof ticketId === 'string' && ticketId.length > 0);
    } catch (error) {
      const expected = ticketListActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Failed to fetch matching ticket IDs:', error);
      throw error;
    }
  });
});

/** Re-authorize explicit ticket ids and retain each ticket's field redactions for readers that forward data. */
export const getTicketReadTargetsByIds = withAuth(async (
  user,
  { tenant },
  ticketIds: string[]
): Promise<Array<{ id: string; redactedFields: string[] }> | TicketActionError> => {
  const ids = Array.from(new Set(ticketIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (ids.length === 0) return [];
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async (trx) => {
    if (!await hasPermission(user, 'ticket', 'read', trx)) {
      throw new Error('Permission denied: Cannot view tickets');
    }
    const context = await createTicketAuthorizationContext(trx, tenant, user as IUserWithRoles);
    return decideTicketReadTargets(trx, tenant, context, ids);
  });
});

/** Counts recovery for changes missed while the tenant live room was
 * unavailable. Returns ids (capped) only for new tickets that passed the same
 * per-record authorization and list-matching set as the list path. */
export const getTicketChangeCounts = withAuth(async (
  user,
  { tenant },
  filters: ITicketListFilters,
  loadedTicketIds: string[],
  since: number,
  boardSince: number = since,
): Promise<{ asOf: number; newCount: number; updatedCount: number; newTicketIds: string[]; boards: Record<string, number>; boardLatestAt: Record<string, string>; loadedChanged: boolean[] } | TicketActionError> => {
  const { knex: db } = await createTenantKnex();
  return withTransaction(db, async trx => {
    try {
      if (!await hasPermission(user, 'ticket', 'read', trx)) throw new Error('Permission denied: Cannot view tickets');
      if (!Number.isFinite(since) || !Number.isFinite(boardSince)) throw new Error('Invalid ticket change cutoff');
      const recoverySince = Math.min(since, boardSince);
      const validated = cleanFilterValues(validateData(ticketListFiltersSchema, filters) as ITicketListFilters);
      const { builder: baseQuery, scopedQuery } = await buildTicketListBaseQuery(trx, tenant, user, validated);
      const context = await createTicketAuthorizationContext(trx, tenant, user as IUserWithRoles);
      const scoped = scopedQuery.clone();
      const authorizedQuery = applyTicketReadAuthorizationSql(scoped, trx, tenant, context);
      const matchingRows = authorizedQuery.supported
        ? await scoped.builder.clone().clearSelect().clearOrder().select('t.ticket_id')
        : await filterAuthorizedTickets(trx, context, await baseQuery.clone().clearSelect().clearOrder()
          .select('t.ticket_id', 't.entered_by', 't.assigned_to', 't.client_id', 't.contact_name_id', 't.board_id', 't.assigned_team_id', 't.contact_group_id', 't.billing_profile_id', 't.attributes'));
      const matching = new Set<string>(matchingRows.map((row: { ticket_id?: string }) => row.ticket_id).filter((id: string | undefined): id is string => Boolean(id)));
      const loaded = new Set(loadedTicketIds.filter((id: string) => typeof id === 'string'));
      const asOf = Date.now();
      const commentRows = await tenantDb(trx, tenant).table('comments')
        .where('created_at', '>', new Date(recoverySince))
        .andWhere('created_at', '<=', new Date(asOf))
        .whereRaw('?', [mainStreamCommentSql(trx, 'comments')])
        .select('ticket_id', 'user_id', 'created_at');
      const activityRows = await tenantDb(trx, tenant).table('ticket_audit_logs')
        .where('occurred_at', '>', new Date(recoverySince))
        .andWhere('occurred_at', '<=', new Date(asOf))
        // Follows a change that is counted itself, and would show it to its own author as someone else's.
        .whereNot('event_type', TICKET_ACTIVITY_EVENT.CONTACT_GROUP_NOTIFIED)
        .select('ticket_id', 'actor_user_id', 'occurred_at');
      const historyByTicket = new Map<string, Array<{ actorUserId: string | null; occurredAt: Date | string }>>();
      const appendHistory = (ticketId: string, entry: { actorUserId: string | null; occurredAt: Date | string }) => {
        const entries = historyByTicket.get(ticketId) ?? [];
        entries.push(entry);
        historyByTicket.set(ticketId, entries);
      };
      for (const comment of commentRows as Array<{ ticket_id: string; user_id?: string | null; created_at?: Date | string | null }>) {
        if (comment.created_at) {
          appendHistory(comment.ticket_id, { actorUserId: comment.user_id ?? null, occurredAt: comment.created_at });
        }
      }
      for (const activity of activityRows as Array<{ ticket_id: string; actor_user_id?: string | null; occurred_at: Date | string }>) {
        appendHistory(activity.ticket_id, { actorUserId: activity.actor_user_id ?? null, occurredAt: activity.occurred_at });
      }
      const changedActivityTicketIds = Array.from(historyByTicket.keys());
      const candidates = await tenantDb(trx, tenant).table('tickets')
        .where(builder => builder.where(query => query.where('updated_at', '>', new Date(recoverySince)).andWhere('updated_at', '<=', new Date(asOf)))
          .orWhereIn('ticket_id', changedActivityTicketIds))
        .select('*');
      const readable = await filterAuthorizedTickets(trx, context, candidates);
      const activityCandidates = readable.map((ticket: { ticket_id: string; updated_at?: Date | string | null; updated_by?: string | null; updated_by_user_id?: string | null; board_id?: string | null }) => {
        const id = ticket.ticket_id;
        const ticketUpdatedAt = ticket.updated_at ? new Date(ticket.updated_at).getTime() : NaN;
        const fallback = ticketUpdatedAt > recoverySince && ticketUpdatedAt <= asOf
          ? { actorUserId: ticket.updated_by ?? ticket.updated_by_user_id ?? null, occurredAt: new Date(ticketUpdatedAt).toISOString() }
          : undefined;
        const history = summarizeTicketActivityHistory({
          entries: historyByTicket.get(id) ?? [], currentUserId: user.user_id, listSince: since, fallback,
        });
        return { ...ticket, ...history };
      });
      // Flags refer only to ids supplied in the loaded page. Recovery returns
      // new ticket ids (capped) only after authorization and list matching.
      const changedLoaded = new Set(activityCandidates.filter(ticket =>
        ticket.latestActivityAt && Date.parse(ticket.latestActivityAt) > since &&
        ticket.listActivityActors?.some(actor => actor !== user.user_id)
      ).map(ticket => ticket.ticket_id));
      return {
        asOf,
        loadedChanged: loadedTicketIds.map(id => changedLoaded.has(id)),
        ...countAuthorizedTicketChanges({
          candidates: activityCandidates,
          matchingTicketIds: matching,
          loadedTicketIds: loaded,
          currentUserId: user.user_id,
          since,
        }),
      };
    } catch (error) {
      const expected = ticketListActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  });
});

/**
 * List rows for an explicit set of ticket ids, in the order the ids were given.
 * The rows pass through the same filter, authorization, and enrichment path as
 * the paginated list, so a caller that already knows which tickets it wants
 * (smart search hydrating a scored batch) renders them with identical columns.
 * Tickets the caller cannot read, or that the filters exclude, are omitted.
 */
export const loadTicketListItemsByIds = withAuth(async (
  user,
  { tenant },
  filters: ITicketListFilters,
  ticketIds: string[],
  callerRedactions?: Record<string, readonly string[]>
): Promise<TicketListRowsWithMetadata | TicketActionError> => {
  const {knex: db} = await createTenantKnex();

  return withTransaction(db, async (trx) => {
    try {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view tickets');
      }

      const requestedIds = Array.from(new Set(ticketIds.filter((id) => typeof id === 'string' && id.length > 0)));
      if (requestedIds.length === 0) {
        return { tickets: [], metadata: { agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: {} } };
      }

      const validatedFilters = cleanFilterValues(
        validateData(ticketListFiltersSchema, filters) as ITicketListFilters
      );

      const { builder: baseQuery, scopedQuery, authorizationContext, listViews } = await openReadableTicketList(trx, tenant, user, validatedFilters);

      const scopedBaseQuery = scopedQuery.clone();
      const authSqlResult = applyTicketReadAuthorizationSql(scopedBaseQuery, trx, tenant, authorizationContext);
      const matchedIds = authSqlResult.supported
        ? await scopedBaseQuery.builder.clone().clearSelect().clearOrder().whereIn('t.ticket_id', requestedIds).select('t.ticket_id')
        : await baseQuery.clone().clearSelect().clearOrder().whereIn('t.ticket_id', requestedIds).select('t.ticket_id');
      const matchingIds = matchedIds.map((row: { ticket_id: string }) => row.ticket_id);
      let targets = await decideTicketReadTargets(trx, tenant, authorizationContext, matchingIds);
      if (callerRedactions) {
        // A supplied map is a complete capability from enumeration; missing metadata fails closed.
        targets = targets.flatMap((target) => {
          const callerFields = callerRedactions[target.id];
          if (!Array.isArray(callerFields)) return [];
          return [{ ...target, redactedFields: [...target.redactedFields, ...callerFields] }];
        });
      }
      const effectiveBase = authSqlResult.supported ? scopedBaseQuery.builder : baseQuery;
      const ordered = await loadTicketRowsByReadTargets(
        trx, tenant, effectiveBase, displayAudienceForUser(user), targets, requestedIds, bundleChildReadScope(authorizationContext)
      );
      return await enrichTicketListItems(trx, tenant, readableTicketListItemsForTargets(ordered, targets));
    } catch (error) {
      const expected = ticketListActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Failed to load ticket list rows by id:', error);
      throw error;
    }
  });
});

/**
 * Resolve the board for a specific set of ticket ids, scoped to what the caller is
 * authorized to see. Used by the list's bulk action bar to determine whether a
 * selection that spans off-page rows (paginate-then-select or select-all-matching)
 * shares a single board, so the Status action can stay enabled. Tickets the caller
 * can't access are simply omitted from the result.
 */
export const getTicketBoardIds = withAuth(async (
  user,
  { tenant },
  ticketIds: string[]
): Promise<Array<{ ticket_id: string; board_id: string | null }> | TicketActionError> => {
  const uniqueIds = Array.from(
    new Set(ticketIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
  );
  if (uniqueIds.length === 0) {
    return [];
  }

  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx) => {
    try {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view tickets');
      }

      const authorizationContext = await createTicketAuthorizationContext(
        trx,
        tenant,
        user as IUserWithRoles
      );

      const boardQuery = tenantDb(trx, tenant).scoped('tickets as t');
      boardQuery.builder
        .whereIn('t.ticket_id', uniqueIds)
        .select('t.ticket_id', 't.board_id');
      const authSqlResult = applyTicketReadAuthorizationSql(boardQuery, trx, tenant, authorizationContext);

      const rows: Array<{ ticket_id?: string | null; board_id?: string | null }> = authSqlResult.supported
        ? await boardQuery.builder
        : await filterAuthorizedTickets(
            trx,
            authorizationContext,
            await tenantScopedTable(trx, 'tickets as t', tenant)
              .whereIn('t.ticket_id', uniqueIds)
              .select('t.ticket_id', 't.entered_by', 't.assigned_to', 't.client_id', 't.contact_name_id', 't.board_id', 't.assigned_team_id', 't.contact_group_id', 't.billing_profile_id', trx.raw("jsonb_build_object('watch_list', t.attributes->'watch_list') as attributes"))
          );

      return rows
        .filter((row: { ticket_id?: string | null }): row is { ticket_id: string; board_id?: string | null } =>
          typeof row.ticket_id === 'string' && row.ticket_id.length > 0)
        .map((row) => ({
          ticket_id: row.ticket_id,
          board_id: row.board_id ?? null,
        }));
    } catch (error) {
      const expected = ticketListActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Failed to fetch ticket board IDs:', error);
      throw error;
    }
  });
});

async function resolveClientTagCatalogClientIds(
  trx: Knex.Transaction, tenant: string, user: IUserWithRoles,
): Promise<string[] | null> {
  if (!await hasPermission(user, 'client', 'read', trx)) return [];

  const scope = await createClientScopeContext(trx, tenant, user);
  const narrowing = await scope.narrowing('client');
  if (!narrowing.narrowed) return null;

  const db = tenantDb(trx, tenant);
  const taggedClientIds = db.table('tag_mappings').where('tagged_type', 'client').select('tagged_id');
  const clients = await narrowing.apply(db.table('clients'))
    .whereIn('client_id', taggedClientIds)
    .select<Array<{ client_id: string }>>('client_id');
  if (clients.length === 0) return [];

  const decide = await createClientAccessDecider(trx, tenant, user);
  const decisions = await Promise.all(clients.map(decide));
  return clients.flatMap(({ client_id }, index) => {
    const { allowed, redactedFields } = decisions[index];
    return allowed && !isClientTagFieldHidden(redactedFields) ? [client_id] : [];
  });
}

/**
 * Get all options needed for ticket forms and filters
 * This consolidates multiple API calls into a single request
 */
export const getTicketFormOptions = withAuth(async (user, { tenant }) => {
  const {knex: db} = await createTenantKnex();

  return withTransaction(db, async (trx) => {
    try {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view ticket options');
      }
      if (!isMspPrincipalUserType(user.user_type)) {
        throw new Error('Permission denied: Ticket form options are available to MSP principals only');
      }

      // A seat technician is offered only the technicians of their own client, never an MSP user.
      const seatAssigneeAudience = await resolveSeatAssigneeAudience(trx, tenant, user);

      // Fetch all options in parallel
      const scopedDb = tenantDb(trx, tenant);
      const ticketTagMappingsQuery = scopedDb.table('tag_mappings as tm')
        .select(trx.raw('1'))
        .whereRaw('?? = ??', ['tm.tag_id', 'td.tag_id']);
      scopedDb.tenantWhereColumn(ticketTagMappingsQuery, 'tm.tenant', 'td.tenant');
      // Tag text is offered only from tickets the caller may read: for a narrowed caller a mapping counts only
      // when its ticket passes the ticket list's own read narrowing (joined, never filtered after the fetch).
      // An unrestricted caller's query is unchanged.
      const readableTickets = await createTicketReadScope(trx, tenant, user as IUserWithRoles);
      if (readableTickets.narrowed) {
        scopedDb.tenantJoin(ticketTagMappingsQuery, 'tickets as t', 'tm.tagged_id', 't.ticket_id');
        ticketTagMappingsQuery.where('tm.tagged_type', 'ticket');
        readableTickets.apply(ticketTagMappingsQuery, 't');
      }

      const seatPeople = await projectedPeopleForCaller(trx, tenant, user, { kinds: ['msp_staff', 'client_technician'] });
      const seatAssignees = seatPeople ? projectedUsers(seatPeople) : null;

      // The filters offer the boards the caller may READ (Add Ticket and an existing ticket's destination ask the
      // authorization layer for their own operation). Statuses and categories belong to a board, so they follow it.
      const readableBoardIds = await resolveOperationBoardIds(trx, { tenant, user: user as IUserWithRoles, action: 'read' });
      const onReadableBoards = <Q extends Knex.QueryBuilder>(query: Q, column: string = 'board_id'): Q =>
        (readableBoardIds === null ? query : query.whereIn(column, readableBoardIds)) as Q;

      const [
        statuses,
        priorities,
        boards,
        categories,
        users,
        tags
      ] = await Promise.all([
      onReadableBoards(tenantScopedTable(trx, 'statuses', tenant)
        .where({
          status_type: 'ticket'  // Changed from item_type to status_type
        }))
        .orderBy('order_number', 'asc')
        .orderBy('name', 'asc'),

      // Fetch only tenant-specific ticket priorities (includes ITIL ones copied to tenant)
      tenantScopedTable(trx, 'priorities', tenant)
        .where({ item_type: 'ticket' })
        .orderBy('order_number', 'asc')
        .orderBy('priority_name', 'asc'),
      
      onReadableBoards(tenantScopedTable(trx, 'boards', tenant), 'board_id')
        .orderBy('board_name', 'asc'),

      // Every category of the boards the caller may read: this list is rendered on the all-boards
      // tab and on a single board's tab alike. R9 keeps one entry per standard category, whichever
      // board's copy it is, and the aliases let a stored filter holding another board's copy be
      // translated rather than dropped.
      onReadableBoards(tenantScopedTable(trx, 'categories', tenant))
        .orderBy('display_order', 'asc')
        .orderBy('category_name', 'asc')
        .then(async (rows) => standardCategoryFilterOptions(
          await attachRetainedCategoryFilterIds(trx, tenant, rows as ITicketCategory[])
        )),
      
      // Assignee and user options are internal staff only: a portal (client) user is never a valid assignee,
      // for any client, whoever is asking. A seat technician is offered the people projection instead of the
      // tenant's staff (MSP staff by name only, and the technicians of their own client).
      seatAssignees
        ? seatAssignees.map((person) => projectedPersonToUser(person, tenant))
        : restrictToSeatAudience(
          tenantScopedTable(trx, 'users', tenant)
            .where('user_type', 'internal')
            .select(...USER_RESPONSE_FIELD_NAMES),
          seatAssigneeAudience
        ).orderBy('first_name', 'asc'),

      // Fetch all unique tags for tickets (with colors, filtering orphans)
      // Use DISTINCT ON for deduplication by tag_text (PostgreSQL-specific but works with Citus)
      scopedDb.table('tag_definitions as td')
        .distinctOn('td.tag_text')
        .select('td.tag_id', 'td.tag_text', 'td.background_color', 'td.text_color')
        .where('td.tagged_type', 'ticket')
        .whereExists(ticketTagMappingsQuery)
        .orderBy('td.tag_text', 'asc')
        .orderBy('td.created_at', 'asc')
    ]);

      // The pickers get the narrow user DTO (no credentials, contact details or directory metadata), marked
      // for assignability so a seat technician's assignee controls still offer only its own client's technicians.
      const safeUsers: TicketFormUserOption[] = markAssignableAgents(
        (users as Array<Record<string, unknown>>).map((row) => toTicketFormUserOption(row)),
        seatAssigneeAudience
      );

      const readableClientIds = await resolveClientTagCatalogClientIds(trx, tenant, user);
      // References keep tags selectable after their last mapping is removed. They identify the
      // referring configuration, so only an unrestricted client reader can use them for client tags.
      const partyTagMappings = scopedDb.table('tag_mappings as tm')
        .select(trx.raw('1'))
        .whereRaw('?? = ??', ['tm.tag_id', 'td.tag_id']);
      scopedDb.tenantWhereColumn(partyTagMappings, 'tm.tenant', 'td.tenant');
      const partyTagRules = scopedDb.table('tag_references as tr')
        .select(trx.raw('1'))
        .whereRaw('?? = ??', ['tr.tag_id', 'td.tag_id']);
      scopedDb.tenantWhereColumn(partyTagRules, 'tr.tenant', 'td.tenant');
      const partyTagRows = await scopedDb.table('tag_definitions as td')
        .select('td.tag_id', 'td.tag_text', 'td.tagged_type', 'td.background_color', 'td.text_color')
        .whereIn('td.tagged_type', ['contact', 'client'])
        .where((builder) => {
          if (readableClientIds === null) {
            builder.whereExists(partyTagMappings).orWhereExists(partyTagRules);
            return;
          }

          builder.where((contactTags) => contactTags.where('td.tagged_type', 'contact')
            .andWhere((eligible) => eligible.whereExists(partyTagMappings).orWhereExists(partyTagRules)));
          if (readableClientIds.length > 0) {
            const readableClientMappings = partyTagMappings.clone()
              .where('tm.tagged_type', 'client')
              .whereRaw('?? = ANY(?::uuid[])', ['tm.tagged_id', readableClientIds]);
            builder.orWhere((clientTags) => clientTags.where('td.tagged_type', 'client').whereExists(readableClientMappings));
          }
        })
        .orderBy('td.tag_text', 'asc')
        .orderBy('td.created_at', 'asc');
      const toPartyTag = (row: any) => ({
        tag_id: row.tag_id,
        tag_text: row.tag_text,
        tagged_id: '',
        tagged_type: row.tagged_type as 'contact' | 'client',
        tenant: tenant,
        background_color: row.background_color,
        text_color: row.text_color,
      });
      const contactTagDefinitions = partyTagRows.filter((row: any) => row.tagged_type === 'contact').map(toPartyTag);
      const clientTagDefinitions = partyTagRows.filter((row: any) => row.tagged_type === 'client').map(toPartyTag);

      // Format options for dropdowns
      const statusOptions = [
        { value: TICKET_STATUS_FILTER_OPEN, label: 'All open statuses' },
        { value: TICKET_STATUS_FILTER_ALL, label: 'All statuses' },
        ...statuses.map((status: any) => ({
          value: status.status_id,
          label: status.name || "",
          className: status.is_closed ? 'bg-gray-200 text-gray-600' : undefined,
          statusName: status.name || "",
          boardId: status.board_id || null,
          isClosed: Boolean(status.is_closed),
        }))
      ];

      const priorityOptions = [
        { value: 'all', label: 'All priorities' },
        ...priorities.map((priority: any) => ({
          value: priority.priority_id,
          label: priority.priority_name,
          color: priority.color
        }))
      ];

      const boardOptions: IBoard[] = boards.filter((board: IBoard) => board.board_id !== undefined);

      const agentOptions = users.map((user: any) => ({
        value: user.user_id,
        label: `${user.first_name} ${user.last_name}`
      }));

      // Use tenant categories directly (includes ITIL ones if copied)

      return {
        statusOptions,
        priorityOptions,
        boardOptions,
        agentOptions,
        categories: categories.categories,
        categoryAliases: categories.aliases,
        // Keep historical selections as ids: the SQL predicate matches both their exact row
        // (if retained as a custom category) and the surviving standard copies. They are not
        // label aliases and must not turn a custom category into a standard display row.
        retainedCategoryIds: Object.keys(categories.retainedAliases),
      users: safeUsers,
        contactTagDefinitions,
        clientTagDefinitions,
        tags: (tags || []).map((tag: any) => ({
          tag_id: tag.tag_id,
          tag_text: tag.tag_text,
          tagged_id: '',
          tagged_type: 'ticket' as const,
          tenant: tenant,
          background_color: tag.background_color,
          text_color: tag.text_color
        }))
      };
    } catch (error) {
      const expected = ticketActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Failed to fetch ticket form options:', error);
      throw error;
    }
  });
});

/**
 * Update ticket with proper caching
 */
/**
 * Core ticket-update logic, executed inside a caller-provided transaction.
 *
 * Public wrappers check coarse `ticket:update` RBAC. This shared boundary also enforces
 * per-record update access for ordinary actors; admitted collaboration and system actors
 * carry their respective explicit authorization contexts.
 */
export interface UpdateTicketInTransactionOptions {
  /** Close despite unmet close rules; honored only with ticket:close_override. */
  overrideCloseRules?: boolean;
  overrideCloseRulesReason?: string | null;
  /** Skip customer-facing ticket notifications for this update operation. */
  suppressContactNotifications?: boolean;
  /** Also skip internal staff notifications; requires suppressContactNotifications. */
  suppressInternalNotifications?: boolean;
  /**
   * Server-internal reason for `suppressContactNotifications`: a customer-visible
   * comment written on this same transaction carries the customer's copy of this
   * update (the composer's "status after posting" picker). It travels on the
   * TICKET_UPDATED payload as the pairing reason; suppression stays in force even
   * if comment emails are disabled. Deliberately absent from every
   * public wrapper's option allowlist: a caller must not be able to claim a comment
   * carries a notification it is not sending.
   */
  contactNotificationCarriedByComment?: boolean;
  /**
   * The comments this same transaction wrote to close the ticket (a resolution, a closing note),
   * whose own comment email is suppressed because the close email carries them. They travel on
   * the TICKET_CLOSED payload, which is how the close email knows whose files, inline images and
   * one-off Cc/Bcc are its own: a later close of the same ticket names its own comments, and a
   * close that wrote nothing names none. Deliberately absent from every public wrapper's option
   * allowlist — a caller must not be able to claim a close wrote a comment it did not write.
   */
  closingCommentIds?: string[];
  /** Automation exemption from close rules (workflow/import/auto-close/portal); audit-logged. */
  bypassCloseRules?: { source: CloseRuleBypassSource };
  /**
   * Sync-mode bundle master status changes that cross the open/closed boundary
   * must choose: true propagates to affected children, false changes the master
   * only, undefined raises BundlePropagationConfirmationRequiredError.
   */
  propagateToChildren?: boolean;
}

export async function updateTicketInTransaction(
  trx: Knex.Transaction,
  user: IUserWithRoles,
  tenant: string,
  id: string,
  data: Partial<ITicket>,
  options?: UpdateTicketInTransactionOptions,
  collaboration?: TicketMutationCollaborationContext,
  authorizationContext?: typeof AUTO_CLOSE_TICKET_AUTHORIZATION,
): Promise<'success'> {
    try {
      // Validate update data
      const validatedData = validateData(ticketUpdateSchema, data);
      assertAllowedTicketUpdateOptions(options, [
        'overrideCloseRules',
        'overrideCloseRulesReason',
        'suppressContactNotifications',
        'suppressInternalNotifications',
        'bypassCloseRules',
        'propagateToChildren',
        'contactNotificationCarriedByComment',
        'closingCommentIds',
      ]);
      const suppressContactNotifications = options?.suppressContactNotifications === true;
      const suppressInternalNotifications = options?.suppressInternalNotifications === true;
      const contactNotificationCarriedByComment =
        suppressContactNotifications && options?.contactNotificationCarriedByComment === true;

      if (suppressInternalNotifications && !suppressContactNotifications) {
        throw new Error('suppressInternalNotifications requires suppressContactNotifications');
      }

    // Co-managed collaborator edits are admitted by the shared-work domain.
    if (authorizationContext !== undefined && authorizationContext !== AUTO_CLOSE_TICKET_AUTHORIZATION) {
      throw new Error('Invalid ticket update authorization context');
    }
    const isSystemActor = authorizationContext === AUTO_CLOSE_TICKET_AUTHORIZATION;
    if (collaboration && (isSystemActor || options?.overrideCloseRules || options?.bypassCloseRules ||
        suppressContactNotifications || suppressInternalNotifications)) {
      throw new Error('Shared ticket edits cannot override closure or notification policy');
    }
    if (!collaboration && !isSystemActor && user.tenant !== tenant) {
      throw new Error('A foreign ticket actor requires a collaboration context');
    }
    const collaborator = collaboration ? await resolveTicketMutationCollaborator(trx, tenant, user, collaboration) : null;
    if (collaboration) {
      const allowed = new Set(['title', 'url', 'status_id', 'priority_id', 'due_date', 'response_state', 'category_id', 'subcategory_id', 'attributes']);
      if (Object.keys(data).some((key) => !allowed.has(key))) throw new Error('Unsupported shared ticket edit fields');
      await collaboration.assertWriteAuthority(trx);
    }

    // Serialize the assignment snapshot with its mutation, including team drops.
    // This also protects shared-edit baselines and the watch_list mirror.
    const currentTicket = await tenantScopedTable(trx, 'tickets', tenant)
      .where({ ticket_id: id })
      .forUpdate()
      .first();

    if (!currentTicket) {
      throw new Error('Ticket not found');
    }

    if (!collaboration && !isSystemActor) {
      // Coarse ticket:update permission is checked by public wrappers, but it
      // does not establish that this principal can mutate this particular row.
      // Keep this gate in the shared action boundary so bulk and other public
      // callers receive the same record-level policy before the update core
      // changes the ticket. It judges the locked row, so the row judged is the
      // row written.
      await authorizeTicketRecordAccess({
        trx,
        tenant,
        user,
        ticketId: id,
        action: 'update',
        ticketRow: currentTicket,
        // A subject scoped to a client and boards (a co-managed seat technician) is also judged by where this
        // write would leave the ticket, so an edit cannot move it, or give it a contact, outside that scope.
        proposed: validatedData,
      });
    }

    if (collaboration) {
      // A shared edit may clear the subcategory and rewrite only the rich-text
      // description inside attributes; the rest of the document (e.g. the watch
      // list) is customer-owned and must be carried over unchanged.
      if ('subcategory_id' in data && data.subcategory_id !== null) throw new Error('Shared ticket edits can only clear the subcategory');
      if ('attributes' in data) {
        const { description: _next, ...nextRest } = (data.attributes ?? {}) as Record<string, unknown>;
        const { description: _current, ...currentRest } = (currentTicket.attributes ?? {}) as Record<string, unknown>;
        if (JSON.stringify(nextRest) !== JSON.stringify(currentRest)) throw new Error('Shared ticket edits can only change the description attribute');
      }
      // A bundle edit must not fan out beyond the ticket admitted by the caller.
      // Refuse before any write; master closes by native callers never reach here.
      if (Object.keys(validatedData).some((key) => (BUNDLE_CHILD_LOCKED_FIELDS as readonly string[]).includes(key))) {
        const bundle = await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
          .where({ master_ticket_id: id }).forShare().first();
        if (bundle?.mode === 'sync_updates') throw new Error('Shared bundle workflow edits require authority for every child ticket');
      }
    }

    // A bundled child's workflow fields are locked only while its master is in
    // sync_updates mode; link_only children manage their own.
    if (currentTicket.master_ticket_id) {
      const masterSettings = await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
        .where({ master_ticket_id: currentTicket.master_ticket_id })
        .first();
      if (isChildWorkflowLocked({ isBundledChild: true, masterSettings })) {
        const lockedFields = new Set<string>(BUNDLE_CHILD_LOCKED_FIELDS);
        const attempted = Object.keys(validatedData).filter((k) => lockedFields.has(k));
        // Setting a team on an unassigned child also changes its locked principal.
        if (validatedData.assigned_team_id && !currentTicket.assigned_to && !attempted.includes('assigned_to')) {
          if (attempted.length === 0) {
            throw new TicketBundleAssignmentLockedError();
          }
          attempted.push('assigned_to');
        }
        if (attempted.length > 0) {
          throw new Error(`This ticket is bundled; workflow fields are locked (${attempted.join(', ')}). Update the master ticket instead.`);
        }
      }
    }

    // Clean up the data before update
    const teamWasSupplied = validatedData.assigned_team_id !== undefined;
    const nextTeamId = validatedData.assigned_team_id ?? null;
    const updateData = { ...validatedData };
    delete updateData.assigned_team_id;

    // `attributes.watch_list` is a derived mirror of `ticket_watchers`, written only by
    // TicketWatcherService (see ticketWatcherActions). A general update ignores what it
    // is given for that key and keeps the stored mirror.
    if ('attributes' in updateData && updateData.attributes !== undefined) {
      (updateData as Record<string, unknown>).attributes = preserveStoredWatchList(
        currentTicket.attributes,
        updateData.attributes
      );
    }

    // Handle null values for category and subcategory
    if ('category_id' in updateData && !updateData.category_id) {
      updateData.category_id = null;
    }
    if ('subcategory_id' in updateData && !updateData.subcategory_id) {
      updateData.subcategory_id = null;
    }

    // Shared edits cannot reach a placement field, and auto-close changes status only.
    if (!collaboration && !isSystemActor) {
      Object.assign(updateData, await assertTicketDestinationAllowed({
        trx, tenant, user, current: currentTicket, proposed: updateData,
      }));
    }

    // R2/R4/R5/R6 in one place, as in ticketActions: Impact × Urgency decides the priority on a
    // board that uses ITIL priorities (by level, D8), a direct priority change clears a stored
    // assessment (D5), one value without the other is refused, the family must fit the board, and
    // the category must be the board's own copy. Runs only when the patch touches one of those
    // fields or the board (D3).
    await prepareTicketFieldPatchOrThrow(trx, tenant, currentTicket, updateData, 'refuse');
    await prepareTicketContactGroupPatch(trx, tenant, currentTicket, updateData);

    // Check if we're updating the assigned_to field
    const isChangingAssignment = 'assigned_to' in updateData &&
                                updateData.assigned_to !== currentTicket.assigned_to;
    const isBoardChange =
      'board_id' in updateData &&
      !!updateData.board_id &&
      updateData.board_id !== currentTicket.board_id;

    if (isBoardChange && !updateData.status_id) {
      throw new Error('Changing the board requires selecting a status for the destination board');
    }

    if (isBoardChange) {
      await assertBoardAcceptsTickets(trx, tenant, updateData.board_id as string);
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
    const newStatus = updateData.status_id
      ? await tenantScopedTable(trx, 'statuses', tenant)
          .where({ status_id: updateData.status_id })
          .first()
      : oldStatus;
    const isClosingTicket = Boolean(newStatus?.is_closed && !oldStatus?.is_closed);

    // Server-owned audit stamp; system actors (auto-close) and co-managed
    // collaborators (not a local user) write NULL explicitly.
    // Kept out of updateData so it does not show up in the audit field diff.
    const ticketStamp = ticketUpdateStamp(trx, isSystemActor || collaborator ? null : user.user_id);
    const actorInfo = isSystemActor
      ? { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM }
      : collaborator
        ? { actorType: TICKET_ACTIVITY_ACTOR.USER, actorReferenceId: collaborator.referenceId }
        : {
            actorType: TICKET_ACTIVITY_ACTOR.USER,
            userId: user.user_id,
            displayName: formatLiveUpdateDisplayName(user),
          };

    // A public resolution comment moves the ticket to awaiting_client just
    // before the UI closes it. Persist the close and response-state reset in
    // the same write so a closed ticket never reloads as awaiting a response.
    const clearsResponseStateOnClose =
      isClosingTicket &&
      (currentTicket.response_state != null || updateData.response_state != null);
    if (clearsResponseStateOnClose) {
      updateData.response_state = null;
    }
    let updatedFields = diffTicketFields(currentTicket, updateData as Record<string, unknown>);

    // Sync-mode bundle masters require an explicit propagation choice before a
    // boundary-crossing status write. Nothing is written when we bail here.
    if (
      typeof updateData.status_id === 'string' &&
      updateData.status_id !== currentTicket.status_id
    ) {
      const propagationPreview: BundleStatusPropagationPreview = await previewBundleStatusPropagation(
        trx,
        tenant,
        id,
        updateData.status_id,
      );
      if (
        propagationPreview.crossesBoundary !== null &&
        propagationPreview.affectedChildren.length > 0 &&
        options?.propagateToChildren === undefined
      ) {
        throw new BundlePropagationConfirmationRequiredError(propagationPreview);
      }
    }

    // Human-work guard: only when this write changes assigned_to (legacy references untouched).
    // The placement the write leaves behind is what scope is judged against, not the stored one.
    const pendingPlacement = { clientId: updateData.client_id, boardId: updateData.board_id };
    if (isChangingAssignment && updateData.assigned_to) {
      await assertActorMayAssign(trx, tenant, user, [updateData.assigned_to]);
      await assertHumanWorkAssignee(trx, tenant, [updateData.assigned_to], { kind: 'ticket', ticketId: id, pending: pendingPlacement });
    }
    // A move that takes the ticket out of a seat arrangement is not refused: releaseSeatTicketOnMove,
    // after the write, clears and drops the seat technicians it strands (F094).

    // Remove resource foreign keys before changing the principal, retaining
    // their roles until the final principal is known.
    let finalizeResourceReassignment = isChangingAssignment
      ? await prepareTicketResourceReassignment(
        trx, tenant, id, currentTicket.assigned_to, updateData.assigned_to,
      )
      : null;

    // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
    const [updatedTicket] = await tenantScopedTable(trx, 'tickets', tenant)
      .where({ ticket_id: id })
      .update({ ...updateData, ...ticketStatusClockPatch(trx, updateData.status_id), ...ticketStamp })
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

    // Keep final event values separate from the fields requested for bundle
    // propagation. A team-only edit must not reassign children unless it fills
    // a missing principal on the master.
    const propagationData = { ...updateData };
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
      if (propagationData.assigned_to !== undefined || updatedTicket.assigned_to !== currentTicket.assigned_to) {
        propagationData.assigned_to = updatedTicket.assigned_to;
      }
      updatedFields = diffTicketFields(currentTicket, updateData as Record<string, unknown>);
    }

    if (finalizeResourceReassignment) {
      await finalizeResourceReassignment(updatedTicket.assigned_to);
      // Settle placement after explicit team resolution and resource finalization. If this release
      // clears the assignee, the one entry must say so: refresh the final assignment.
      const lateRelease = await releaseSeatTicketOnMove(trx, tenant, id, currentTicket, updatedTicket);
      if (lateRelease.assigneeCleared) {
        Object.assign(updatedTicket, await tenantScopedTable(trx, 'tickets', tenant).where({ ticket_id: id }).first());
        updateData.assigned_team_id = updatedTicket.assigned_team_id;
        updateData.assigned_to = updatedTicket.assigned_to;
        updatedFields = diffTicketFields(currentTicket, updateData as Record<string, unknown>);
      }
    }

    // Evaluate close rules against the final assignment after team resolution and
    // resource changes. A refusal rolls back this transaction before publication.
    if ('status_id' in updateData && updateData.status_id && updateData.status_id !== currentTicket.status_id) {
      if (isClosingTicket) {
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
          bypass: options?.bypassCloseRules,
          actor: actorInfo,
          source: isSystemActor ? TICKET_ACTIVITY_SOURCE.SYSTEM : TICKET_ACTIVITY_SOURCE.UI,
        });
      }
    }

    // Emit expanded domain transition events for workflow v2 triggers.
    const occurredAt = new Date().toISOString();
    const workflowCtx = {
      tenantId: tenant,
      actor: isSystemActor
        ? { actorType: 'SYSTEM' as const }
        : collaborator
          ? { actorType: 'COLLABORATOR' as const, actorReference: collaborator }
          : { actorType: 'USER' as const, actorUserId: user.user_id },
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
      actorUserId: isSystemActor || collaborator ? undefined : user.user_id,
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

    if (updateData.contact_group_id !== undefined) {
      Object.assign(structuredChanges, await buildCuratedTicketDiffWithLabels(
        trx, tenant, currentTicket, { contact_group_id: updateData.contact_group_id }
      ));
    }

    // Keep the ticket row's denormalized close flag aligned with the selected status.
    if (updateData.status_id !== undefined && updateData.status_id !== currentTicket.status_id) {
      const nextIsClosed = !!newStatus?.is_closed;
      await tenantScopedTable(trx, 'tickets', tenant)
        .where({ ticket_id: id })
        .update({ is_closed: nextIsClosed });
      updatedTicket.is_closed = nextIsClosed;
    }

    // Record closed_at / closed_by when transitioning to/from closed status.
    // System closes (auto-close engine) leave closed_by null — attribution
    // lives in the audit row instead.
    if (newStatus?.is_closed && !oldStatus?.is_closed) {
      const closedBy = isSystemActor || collaborator ? null : user.user_id;
      await tenantScopedTable(trx, 'tickets', tenant)
        .where({ ticket_id: id })
        .update({ closed_at: occurredAt, closed_by: closedBy });
      updatedTicket.closed_at = occurredAt;
      updatedTicket.closed_by = closedBy;
    } else if (!newStatus?.is_closed && oldStatus?.is_closed) {
      await tenantScopedTable(trx, 'tickets', tenant)
        .where({ ticket_id: id })
        .update({ closed_at: null, closed_by: null });
      updatedTicket.closed_at = null;
      updatedTicket.closed_by = null;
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
        }, isSystemActor
          ? undefined
          : {
              actor: actorInfo,
              source: TICKET_ACTIVITY_SOURCE.UI,
            });
      } catch (error) {
        // A shared edit never half-commits: the collaborator's failure aborts the write.
        if (collaboration) throw error;
        console.error('Failed to auto-apply checklist templates:', error);
      }
    }

    // Domain events use previous/new for collaborators; native producers keep their contract.
    const eventChanges = collaborator ? Object.fromEntries(updatedFields
      .filter((key) => key !== 'updated_by' && key !== 'updated_at')
      .map((key) => [key, { previous: (currentTicket as Record<string, unknown>)[key], new: (updateData as Record<string, unknown>)[key] }])) : structuredChanges;

    // Publish appropriate event based on the update — after the save
    // transaction commits, so subscribers never contend with our row locks.
    if (newStatus?.is_closed && !oldStatus?.is_closed) {
      // Ticket was closed. System closes (auto-close engine) omit user
      // attribution — the v2 ticketClosedEventPayloadSchema treats
      // closedByUserId as optional.
      registerAfterCommit(trx, () =>
        publishWorkflowEvent({
          eventType: 'TICKET_CLOSED',
          payload: buildTicketClosedPayload({
            ticketId: id,
            ...(isSystemActor || collaborator
              ? {}
              : { userId: user.user_id, closedByUserId: user.user_id }),
            closedAt: occurredAt,
            changes: eventChanges,
            // What this close wrote, so the close email carries that resolution's files and
            // images and nothing from a resolution that was posted (and emailed) earlier.
            closingCommentIds: options?.closingCommentIds,
            suppressContactNotifications,
            suppressInternalNotifications,
          }),
          ctx: workflowCtx,
          eventName: 'Ticket Closed',
          fromState: currentTicket.status_id,
          toState: updatedTicket.status_id,
        }),
        `TICKET_CLOSED ticket=${id}`
      );

    } else if (updatedTicket.assigned_to && (
      updatedTicket.assigned_to !== currentTicket.assigned_to ||
      (updatedTicket.assigned_team_id && updatedTicket.assigned_team_id !== currentTicket.assigned_team_id)
    )) {
      // Ticket was assigned - userId should be the user being assigned, not the one making the update
      const newAssigneeId = updatedTicket.assigned_to;
      registerAfterCommit(trx, () =>
        publishWorkflowEvent({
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
        }),
        `TICKET_ASSIGNED ticket=${id}`
      );
    } else {
      // Regular update
      registerAfterCommit(trx, () =>
        publishWorkflowEvent({
          eventType: 'TICKET_UPDATED',
          payload: buildTicketUpdatedPayload({
            ticketId: id,
            ...(collaborator ? {} : { userId: user.user_id, updatedByUserId: user.user_id }),
            changes: eventChanges,
            suppressContactNotifications,
            suppressInternalNotifications,
            ...(contactNotificationCarriedByComment ? { contactNotificationCarriedByComment: true } : {}),
            contactGroupOnly: isContactGroupOnlyChange(updatedFields),
          }),
          ctx: workflowCtx,
          eventName: 'Ticket Updated',
        }),
        `TICKET_UPDATED ticket=${id}`
      );
    }

    // System closes (auto-close engine) skip the live UI update entirely.
    if (!isSystemActor) {
      registerAfterCommit(trx, () =>
        publishTicketUpdate({
          tenantId: tenant,
          ticketId: id,
          updatedFields,
          updatedBy: collaborator
            ? { userId: null, displayName: formatCollaborationActorName(collaborator), actorReference: collaborator }
            : {
                userId: user.user_id,
                displayName: formatLiveUpdateDisplayName(user),
              },
          updatedAt: toIsoTimestamp(updatedTicket.updated_at, occurredAt),
        }),
        `ticket-live-update ticket=${id}`
      );
    }

    // Write a unified activity-timeline row for this update. We pick the
    // most specific event type so the UI can render a tight, human-readable
    // line ("Morgan changed status from New to In Progress") rather than a
    // generic "ticket updated" entry. The curated diff includes resolved
    // labels for IDs where possible.
    // Always record the event's contact suppression. The submission-time comment
    // gate only selects the annotation: disabled comment emails mean a silent
    // action, never a fallback update email. This is not a delivery receipt.
    const contactCopyCarriedByComment = contactNotificationCarriedByComment
      && await contactCommentEmailEnabled(trx, tenant);
    const notificationSuppressionDetails = suppressContactNotifications
      ? {
          notification_suppression: {
            suppress_contact_notifications: true,
            suppress_internal_notifications: suppressInternalNotifications,
            ...(contactCopyCarriedByComment
              ? { contact_notification_carried_by_comment: true }
              : {}),
          },
        }
      : undefined;
    await recordTicketUpdateActivity(trx, {
      tenant,
      ticketId: id,
      before: currentTicket,
      patch: { ...updateData, closed_at: updatedTicket.closed_at, closed_by: updatedTicket.closed_by },
      actor: actorInfo,
      source: isSystemActor ? TICKET_ACTIVITY_SOURCE.SYSTEM : TICKET_ACTIVITY_SOURCE.UI,
      // The entry's time is the stamp this update wrote, so it matches "Last Updated".
      occurredAt: toIsoTimestamp(updatedTicket.updated_at, occurredAt),
      details: notificationSuppressionDetails,
      // Both statuses are already loaded above; do not look them up again.
      statusClosure: {
        wasClosed: oldStatus ? Boolean(oldStatus.is_closed) : null,
        isClosed: newStatus ? Boolean(newStatus.is_closed) : null,
      },
    });

    // Publish response state changes from explicit edits and the automatic
    // open-to-closed reset.
    if ('response_state' in updateData && updateData.response_state !== currentTicket.response_state) {
      registerAfterCommit(trx, () =>
        publishWorkflowEvent({
          eventType: 'TICKET_RESPONSE_STATE_CHANGED',
          payload: buildTicketResponseStateChangedPayload({
            ticketId: id,
            userId: collaborator ? null : user.user_id,
            previousState: currentTicket.response_state || null,
            newState: updateData.response_state || null,
            trigger: clearsResponseStateOnClose ? 'close' : 'manual',
          }),
          ctx: {
            tenantId: tenant,
            occurredAt,
            // Native callers (including trusted auto-close) keep the USER actor they always had.
            actor: collaborator ? workflowCtx.actor : { actorType: 'USER', actorUserId: user.user_id },
          },
        }),
        `TICKET_RESPONSE_STATE_CHANGED ticket=${id}`
      );
    }

    // If this is a bundle master in sync_updates mode, propagate selected
    // workflow updates to children. Boundary-crossing changes are limited to
    // the affected set and record/revert propagation rows; non-boundary changes
    // keep the legacy mirror-to-all-children behaviour. Child closes publish no
    // TICKET_CLOSED of their own — silent or not. The master's TICKET_CLOSED
    // carries the suppression flags, and the close subscriber both emails and
    // (when suppressed) skips child requesters from that single event.
    await propagateBundleMasterStatus(
      trx,
      {
        tenant,
        user: {
          user_id: user.user_id,
          first_name: user.first_name ?? null,
          last_name: user.last_name ?? null,
          username: user.username ?? null,
        },
        isSystemActor,
        source: isSystemActor ? TICKET_ACTIVITY_SOURCE.SYSTEM : TICKET_ACTIVITY_SOURCE.UI,
        previousMasterStatusId: currentTicket.status_id,
        collaborator: Boolean(collaboration),
      },
      id,
      propagationData as Record<string, unknown>,
      {
        propagateToChildren: options?.propagateToChildren,
        suppressContactNotifications,
        suppressInternalNotifications,
      },
    );

    // Revalidate paths to update UI
    revalidatePath(`/msp/tickets/${id}`);
    revalidatePath('/msp/tickets');

    return 'success';
    } catch (error) {
      console.error(error);
      if (error instanceof Error) {
        throw error;
      }
      throw new Error('Ticket update failed with a non-Error exception.');
    }
}

export const updateTicketWithCache = withAuth(async (
  user,
  { tenant },
  id: string,
  data: Partial<ITicket>,
  options?: Pick<
    UpdateTicketInTransactionOptions,
    | 'overrideCloseRules'
    | 'overrideCloseRulesReason'
    | 'suppressContactNotifications'
    | 'suppressInternalNotifications'
    | 'propagateToChildren'
  >,
): Promise<'success' | TicketActionError> => {
  try {
    assertAllowedTicketUpdateOptions(options, [
      'overrideCloseRules',
      'overrideCloseRulesReason',
      'suppressContactNotifications',
      'suppressInternalNotifications',
      'propagateToChildren',
    ]);
    // MSP cached ticket write surface. A client-portal session must not reach it;
    // reject before the permission lookup or any ticket mutation.
    if (user.user_type !== 'internal') {
      return permissionError('Permission denied: operation not available in client portal');
    }

    const { knex: db } = await createTenantKnex();

    return await withTransaction(db, async (trx) => {
      if (!await hasPermission(user, 'ticket', 'update', trx)) {
        throw new Error('Permission denied: Cannot update ticket');
      }

      return updateTicketInTransaction(trx, user as IUserWithRoles, tenant, id, data, options);
    });
  } catch (error) {
    const expected = ticketActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Client-safe wrapper: resolves current user on the server.
 * Use this from Client Components to avoid importing server-only auth modules into the browser bundle.
 * @deprecated With withAuth pattern, you can call updateTicketWithCache directly - it handles auth internally
 */
export async function updateTicketWithCacheForCurrentUser(id: string, data: Partial<ITicket>) {
  return updateTicketWithCache(id, data);
}

/**
 * A non-closing status change the comment carries in the same submit (the
 * composer's "status after posting" picker). Written on the same transaction
 * as the comment via {@link updateTicketInTransaction} so the TICKET_UPDATED
 * email and the comment email commit together — the comment email's status
 * line is always the status this write leaves the ticket on.
 */
export interface AddTicketCommentStatusAfterPostingInput {
  statusId: string;
  suppressContactNotifications?: boolean;
  suppressInternalNotifications?: boolean;
  propagateToChildren?: boolean;
  /** Close despite unmet close rules; honored only with ticket:close_override, as on the status surface. */
  overrideCloseRules?: boolean;
  overrideCloseRulesReason?: string | null;
}

/**
 * Input for {@link addTicketCommentInTransaction}.
 */
export interface AddTicketCommentInput {
  ticketId: string;
  content: string;
  isInternal: boolean;
  isResolution: boolean;
  closesTicket?: boolean;
  notificationSuppression?: Pick<
    UpdateTicketInTransactionOptions,
    'suppressContactNotifications' | 'suppressInternalNotifications'
  >;
  schedule?: ScheduledCommentPublication | null;
  emailRecipients?: CommentEmailRecipientsInput | null;
  /** Who may read this comment. Required for requester-visible staff comments in co-managed workspaces. */
  audienceId?: NativeCommentAudience | null;
  /** The author's organization when the caller admits seat principals (see `NativeCommentAuthor`). */
  audienceAuthor?: ContentAudienceReader | null;
  statusAfterPosting?: AddTicketCommentStatusAfterPostingInput | null;
  /** Time the author logs for this comment; written on the same transaction or not at all. */
  timeEntry?: TicketCommentTimeEntryInput | null;
}

/**
 * Transaction-scoped comment write. Runs on the caller's transaction so the
 * comment and every after-commit hook it registers commit (or roll back) with
 * the caller's work. Throws on failure (never returns a TicketActionError).
 * Callers check tenant-wide RBAC, like updateTicketInTransaction; this function
 * enforces record-level ticket authorization, so a client principal must be
 * linked to a contact that can see the ticket.
 */
export async function addTicketCommentInTransaction(
  trx: Knex.Transaction,
  user: IUserWithRoles,
  tenant: string,
  input: AddTicketCommentInput,
): Promise<IComment> {
  const {
    ticketId,
    content: rawContent,
    isInternal,
    isResolution,
    closesTicket = false,
    notificationSuppression,
    schedule,
    emailRecipients,
    audienceId,
    statusAfterPosting,
    timeEntry,
  } = input;

  // A scheduled comment's status change would land long before the comment is
  // actually published, so the two are never allowed together.
  if (statusAfterPosting && schedule) {
    throw new Error('A status change cannot be scheduled together with the comment');
  }

  // Carrying a status is an MSP ticket write, not part of commenting: the
  // composer's "status after posting" picker exists only on the MSP screens,
  // and the sibling write surfaces refuse a portal session outright
  // (updateTicketWithCache above, updateTicket in ticketActions). Server
  // actions are directly invocable, so the refusal has to live here too -
  // otherwise a portal principal who may comment on a ticket could move it to
  // any status on its board, including the ones the portal's own action
  // refuses as not portal-selectable. The refusal is raised before any write,
  // so nothing - comment included - is left behind.
  if (statusAfterPosting && !isMspPrincipalUserType(user.user_type)) {
    throw new Error('Permission denied: operation not available in client portal');
  }

  // Time rides with the comment under the same two limits, for the same reasons.
  if (timeEntry && schedule) {
    throw new Error('Time cannot be logged together with a scheduled comment');
  }
  if (timeEntry && !isMspPrincipalUserType(user.user_type)) {
    throw new Error('Permission denied: operation not available in client portal');
  }
  const commentTimeEntryWriter = timeEntry ? getCommentTimeEntryWriter() : null;
  if (timeEntry && !commentTimeEntryWriter) {
    throw new Error('No comment time entry writer is registered');
  }

  // comments.author_type is internal|client|unknown: a service user is MSP-side so it is stored
  // as 'internal' (kind is recovered from users.user_type); Comment.insert enforces the
  // internal-only visibility rule for non-interactive authors.
  const authorType: 'internal' | 'client' | 'unknown' =
    isClientUserType(user.user_type) ? 'client' : 'internal';

  if (isInternal && authorType !== 'internal') {
    throw new Error('Only MSP users can create internal comments');
  }

  let scheduledPublishAt: Date | null = null;
  if (schedule) {
    scheduledPublishAt = new Date(schedule.publishAt);
    if (
      authorType !== 'internal' ||
      isInternal ||
      Number.isNaN(scheduledPublishAt.getTime()) ||
      scheduledPublishAt.getTime() <= Date.now() ||
      !schedule.timeZone ||
      schedule.timeZone.length > 64
    ) {
      throw new Error('Only internal MSP users may schedule client-visible comments for a valid future time');
    }
    try {
      Intl.DateTimeFormat(undefined, { timeZone: schedule.timeZone });
    } catch {
      throw new Error('A valid IANA time zone is required for scheduled comments');
    }
  }
  const scheduledPublishAtIso = scheduledPublishAt?.toISOString() ?? null;
  const isScheduled = scheduledPublishAtIso !== null;
  // A scheduled resolution must not close (or suppress the normal comment
  // notification for) a ticket before it is actually published.
  const effectiveClosesTicket = closesTicket && !isScheduled;

  // Verify ticket exists
  const ticket = await tenantScopedTable(trx, 'tickets', tenant)
    .where({
      ticket_id: ticketId
    })
    .first();

  if (!ticket) {
    // Do not let a client principal distinguish "missing" from "not yours".
    throw new Error(isClientUserType(user.user_type) ? 'Permission denied: Cannot access ticket' : 'Ticket not found');
  }

  // A pick that matches the ticket's current status is a no-op, same as the
  // composer's own "do not change status" sentinel.
  const requestedStatusAfterPosting =
    statusAfterPosting && statusAfterPosting.statusId !== ticket.status_id ? statusAfterPosting : null;

  // Honor explicit suppression for public replies as well as internal notes.
  // Pairing suppresses the duplicate status notification independently below.
  const suppressContactNotifications = notificationSuppression?.suppressContactNotifications === true;
  const suppressInternalNotifications = notificationSuppression?.suppressInternalNotifications === true;
  if (
    (suppressInternalNotifications && !suppressContactNotifications)
    || (statusAfterPosting?.suppressInternalNotifications === true
      && statusAfterPosting.suppressContactNotifications !== true)
  ) {
    throw new Error('suppressInternalNotifications requires suppressContactNotifications');
  }

  // Record-level authorization, before any thread/comment/workflow/notification write.
  // Tenant-wide ticket:update RBAC (checked by callers) does not scope a principal to
  // this specific ticket; evaluate the same per-record policy as the sibling actions.
  await authorizeTicketRecordAccess({
    trx,
    tenant,
    user,
    ticketId,
    action: 'update',
    ticketRow: ticket as TicketRecordRow,
  });

  // Canned responses: resolve merge fields once, on this trx, before anything reads the content. Every later
  // use (markdown, insert, bundle mirrors, events) sees only this resolved value. Internal authors only.
  const content = await resolveCommentMergeTokens(trx, tenant, ticketId, user.user_id, authorType, rawContent);

  // Use the centralized utility to convert BlockNote JSON to markdown
  let markdownContent = "";
  try {
    markdownContent = await convertBlockNoteToMarkdown(content);
    console.log("Converted markdown content for optimized comment:", markdownContent);
  } catch (e) {
    console.error("Error converting content to markdown:", e);
    // If conversion fails, use a fallback message
    markdownContent = "[Error converting content to markdown]";
  }

  // Insert comment with markdown_content. comments.thread_id is NOT NULL, so
  // create the thread row first using IDs generated up-front.
  const idsResult = await trx.raw(
    'SELECT gen_random_uuid() AS comment_id, gen_random_uuid() AS thread_id'
  );
  const generatedIds = idsResult.rows?.[0] as { comment_id: string; thread_id: string } | undefined;
  if (!generatedIds?.comment_id || !generatedIds?.thread_id) {
    throw new Error('Database UUID generation did not return comment/thread identifiers.');
  }
  const newCommentId = generatedIds.comment_id;
  const threadId = generatedIds.thread_id;
  const effectiveIsInternal = authorType === 'internal' ? isInternal : false;
  const nowIso = new Date().toISOString();

  // The status this submit leaves behind, when it is one that closes the ticket: the comment and
  // the close then commit together, and it is the CLOSE email that carries the comment (its text,
  // its files, its inline images and its one-off Cc/Bcc) because `closes_ticket` suppresses the
  // comment's own email.
  const statusAfterPostingClosesTicket = Boolean(requestedStatusAfterPosting && effectiveClosesTicket
    && (await tenantScopedTable(trx, 'statuses', tenant)
      .where({ status_id: requestedStatusAfterPosting.statusId })
      .first())?.is_closed);

  // One action, one customer email: a customer-visible comment is the
  // customer's email for this submit, so the paired status-change email is
  // always suppressed for the customer — never the caller's flag. An internal
  // note carries no comment email to the customer, so the caller's flag (the
  // "Don't notify the customer" checkbox) governs the status-change email, the
  // same way it does from the ticket info panel. A close paired with the comment
  // inverts that: the comment email is the suppressed one, so the close email
  // must reach the customer unless the caller silenced this submit outright.
  const statusAfterPostingOptions: UpdateTicketInTransactionOptions | null = requestedStatusAfterPosting
    ? {
        suppressContactNotifications: statusAfterPostingClosesTicket
          ? suppressContactNotifications || requestedStatusAfterPosting.suppressContactNotifications === true
          : !effectiveIsInternal
            ? true
            : requestedStatusAfterPosting.suppressContactNotifications === true,
        suppressInternalNotifications: requestedStatusAfterPosting.suppressInternalNotifications === true,
        ...(!statusAfterPostingClosesTicket && !effectiveIsInternal && !suppressContactNotifications
          ? { contactNotificationCarriedByComment: true }
          : {}),
        ...(statusAfterPostingClosesTicket ? { closingCommentIds: [newCommentId] } : {}),
        ...(requestedStatusAfterPosting.overrideCloseRules
          ? {
              overrideCloseRules: true,
              overrideCloseRulesReason: requestedStatusAfterPosting.overrideCloseRulesReason ?? null,
            }
          : {}),
        propagateToChildren: requestedStatusAfterPosting.propagateToChildren,
      }
    : null;

  // One-off Cc/Bcc for this comment only. Validation rejects internal notes,
  // so the check runs against the effective visibility, not the raw flag.
  const resolvedEmailRecipients = await prepareCommentEmailRecipients(trx, tenant, {
    cc: emailRecipients?.cc,
    bcc: emailRecipients?.bcc,
    isInternal: effectiveIsInternal,
  });

  // Native: `{}` with zero SQL (psa tenants, internal notes, plain authors). Co-managed: fails closed.
  // LEVERAGE: pattern thread-audience-insert — nativeThreadAudience + spread into the comment_threads insert + label the publication payload is repeated at 5 sites (ticketModel, Comment.insert, optimizedTicketActions, ticketActions, TicketService); a single 'insertCommentThread' write path below would own it
  // The author is decided here, once, for every caller (addTicketCommentWithCache, addTicketComment,
  // bulk close resolution, canned responses): a seat technician is refused Private and the legacy
  // internal note. Staff with `seat_reader === false` cost no SQL; client and service principals
  // keep the author their authorType implies.
  const audienceAuthor = input.audienceAuthor !== undefined
    ? input.audienceAuthor
    : await resolveCommentWriteAuthor(trx, tenant, user);
  const threadAudience = await nativeThreadAudience(trx, tenant, {
    isInternal: effectiveIsInternal, authorType, audience: audienceId, author: audienceAuthor, ticketId,
  });

  await tenantDb(trx, tenant).table('comment_threads').insert({
    tenant,
    thread_id: threadId,
    ticket_id: ticketId,
    project_task_id: null,
    root_comment_id: newCommentId,
    is_internal: effectiveIsInternal,
    ...threadAudience,
    reply_count: 0,
    last_activity_at: nowIso,
    created_at: nowIso,
    created_by: user.user_id || null,
  });

  const [newComment] = await tenantDb(trx, tenant).table<IComment>('comments').insert({
    tenant,
    comment_id: newCommentId,
    thread_id: threadId,
    ticket_id: ticketId,
    user_id: user.user_id,
    // Record the author's linked contact when present so the row is a
    // faithful source for downstream copies (bundle mirrors) and author
    // resolution can fall back to the contact map.
    contact_id: user.contact_id ?? null,
    author_type: authorType,
    note: content,
    is_internal: effectiveIsInternal,
    is_resolution: isResolution,
    markdown_content: markdownContent,
    created_at: nowIso,
    ...(isScheduled ? {
      publish_state: 'scheduled',
      scheduled_publish_at: scheduledPublishAtIso,
      scheduled_publish_tz: schedule!.timeZone,
      // A labelled thread's audience must survive to the scheduled dispatch: store the publication
      // intent now (native scheduled comments keep their lazily-built payload; only the origin is stored).
      ...scheduledCommentPublicationColumns(threadAudience.collaboration_audience
        ? buildTicketCommentAddedPayload({
          tenantId: tenant,
          occurredAt: nowIso,
          ticketId,
          commentId: newCommentId,
          userId: user.user_id!,
          comment: { content, author: `${user.first_name} ${user.last_name}`, isInternal, authorType },
          suppressContactNotifications,
          suppressInternalNotifications,
          collaboration_audience: threadAudience.collaboration_audience,
          thread_id: threadId,
        })
        : undefined),
    } : {}),
    // The email subscriber reads metadata.closes_ticket and skips the
    // comment-added email so the close email is the single source of
    // truth when the UI is closing the ticket immediately after.
    ...(effectiveClosesTicket || resolvedEmailRecipients
      ? {
          metadata: {
            ...(effectiveClosesTicket ? { closes_ticket: true } : {}),
            ...(resolvedEmailRecipients ? { email_recipients: resolvedEmailRecipients } : {}),
          },
        }
      : {}),
  }).returning('*');

    await reconcileCommentAttachments(trx, tenant, newComment.comment_id!, user.user_id);

  // Bundle child→master reopen: a public reply on a bundled child can
  // reopen the closed master when reopen_on_child_reply is set. Run before
  // applyCommentResponseState so a freshly reopened sync_updates master
  // transitions cleanly to awaiting_internal.
  if (!isInternal && !isScheduled) {
    await maybeReopenBundleMasterFromChildReply(trx, tenant, ticketId, user.user_id ?? null, {
      suppressContactNotifications,
      suppressInternalNotifications,
    });
  }

  // Update ticket response state based on comment visibility and author (F005-F008)
  if (!isScheduled) {
    await applyCommentResponseState(trx, {
      tenant,
      ticketId,
      authorType,
      isInternal: authorType === 'internal' ? isInternal : false,
      userId: user.user_id ?? null,
    });
  }

  // Before the status write: a board that requires a time entry to close must find this one.
  if (timeEntry && commentTimeEntryWriter) {
    const logged = await commentTimeEntryWriter(trx, {
      tenant,
      actor: user,
      ticketId,
      commentId: newCommentId,
      input: timeEntry,
      notes: commentTimeEntryNotes({
        isInternal: effectiveIsInternal,
        audience: threadAudience.collaboration_audience,
        content,
        workDescription: timeEntry.workDescription,
      }),
    });
    registerAfterCommit(trx, logged.publishEvents, `comment time entry events ticket=${ticketId}`);
  }

  // Status-after-posting: write the status change on this SAME transaction so
  // the TICKET_UPDATED/TICKET_STATUS_CHANGED after-commit hooks and the
  // TICKET_COMMENT_ADDED publication below commit together — the comment
  // email's status line is deterministically the status this leaves behind,
  // never a race against a separate follow-up write.
  if (requestedStatusAfterPosting) {
    await updateTicketInTransaction(
      trx,
      user,
      tenant,
      ticketId,
      { status_id: requestedStatusAfterPosting.statusId },
      statusAfterPostingOptions ?? undefined,
    );
  }

  // If this is a bundle master in sync_updates mode, mirror public comments to children (idempotent).
  if (!isInternal && !isScheduled) {
    const bundleSettings = await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
      .where({ master_ticket_id: ticketId })
      .first();

    if (bundleSettings?.mode === 'sync_updates') {
      const children = await tenantScopedTable(trx, 'tickets', tenant)
        .select('ticket_id')
        .where({ master_ticket_id: ticketId });

      for (const child of children) {
        // The mirror write lives in ticketBundleUtils.mirrorCommentToChild so
        // the sync_updates shape is defined once. Carry the source author
        // (user, contact, author_type) so the mirrored child comment resolves
        // to the real author instead of showing as unknown.
        await mirrorCommentToChild(trx, tenant, {
          sourceComment: {
            comment_id: newCommentId,
            note: content,
            markdown_content: markdownContent,
            user_id: newComment.user_id ?? null,
            contact_id: newComment.contact_id ?? null,
            author_type: newComment.author_type,
          },
          childTicketId: child.ticket_id,
          isResolution,
          closesTicket: effectiveClosesTicket,
        });
      }
    }
  }

  // Publish comment added event after the comment transaction commits.
  if (!isScheduled) await persistCommentPublication(trx, {
      eventType: 'TICKET_COMMENT_ADDED',
      payload: buildTicketCommentAddedPayload({
        tenantId: tenant,
        occurredAt: newComment.created_at ?? new Date().toISOString(),
        ticketId: ticketId,
        commentId: newComment.comment_id!,
        userId: user.user_id!,
        comment: {
          content: content,
          author: `${user.first_name} ${user.last_name}`,
          isInternal,
          authorType,
        },
        suppressContactNotifications,
        suppressInternalNotifications,
        ...(threadAudience.collaboration_audience
          ? { collaboration_audience: threadAudience.collaboration_audience, thread_id: threadId }
          : {}),
      }),
    }, publishStoredWorkflowEvent);

  // Publish workflow v2 ticket message events (additive).
  if (!isScheduled) try {
    const occurredAt = newComment.created_at ?? new Date().toISOString();
    const workflowCtx = {
      tenantId: tenant,
      actor: { actorType: 'USER' as const, actorUserId: user.user_id },
      occurredAt,
      correlationId: newComment.comment_id,
    };

    const events = buildTicketCommunicationWorkflowEvents({
      ticketId,
      messageId: newCommentId,
      visibility: isInternal ? 'internal' : 'public',
      author: { authorType: 'user', authorId: user.user_id },
      channel: 'ui',
      createdAt: occurredAt,
    });

    for (const ev of events) {
      registerAfterCommit(
        trx,
        () => publishTicketCommunicationWorkflowEvent(ev, workflowCtx),
        `${ev.eventType} ticket=${ticketId}`
      );
    }
  } catch (eventError) {
    console.error('[addTicketCommentInTransaction] Failed to build workflow ticket message events:', eventError);
  }

  registerAfterCommit(trx, () =>
    publishTicketUpdate({
      tenantId: tenant,
      ticketId,
      updatedFields: ['comments'],
      updatedBy: {
        userId: user.user_id,
        displayName: formatLiveUpdateDisplayName(user),
      },
      updatedAt: toIsoTimestamp(newComment.created_at, new Date().toISOString()),
    }),
    `ticket-live-update ticket=${ticketId}`
  );

  // Activity-timeline row for the MSP-side "add comment" flow. This path
  // is hit by the ticket detail UI, so source is always 'ui'. Internal
  // notes get a distinct event type for clearer rendering.
  await writeTicketActivity(trx, {
    tenant,
    ticketId,
    eventType: isScheduled
      ? 'TICKET_COMMENT_SCHEDULED'
      : isInternal
      ? TICKET_ACTIVITY_EVENT.INTERNAL_NOTE_ADDED
      : TICKET_ACTIVITY_EVENT.MESSAGE_ADDED,
    entityType: TICKET_ACTIVITY_ENTITY.COMMENT,
    entityId: newComment.comment_id,
    actor: {
      actorType: TICKET_ACTIVITY_ACTOR.USER,
      userId: user.user_id,
      displayName: formatLiveUpdateDisplayName(user),
    },
    source: TICKET_ACTIVITY_SOURCE.UI,
    occurredAt: toIsoTimestamp(newComment.created_at, new Date().toISOString()),
    details: {
      is_internal: !!isInternal,
      is_resolution: !!isResolution,
      ...(isScheduled ? {
        scheduled_publish_at: scheduledPublishAtIso,
        scheduled_publish_tz: schedule!.timeZone,
      } : {}),
    },
  });

  if (scheduledPublishAt && scheduledPublishAtIso && schedule) {
    // Arm only after commit: a worker must never observe a schedule before
    // its comment row is durable. Startup reconciliation repairs an arming
    // failure after the transaction has committed.
    registerAfterCommit(trx, async () => {
      const job = await scheduleBackgroundJobAt(
        SCHEDULED_COMMENT_JOB,
        { tenantId: tenant, ticketId, commentId: newComment.comment_id },
        scheduledPublishAt,
        { singletonKey: `publish-comment:${newComment.comment_id}`, metadata: { scheduledPublishTz: schedule.timeZone } },
      );
      await tenantDb(await getConnection(tenant), tenant).table('comments')
        .where({ comment_id: newComment.comment_id, publish_state: 'scheduled' })
        .update({ schedule_job_id: job.jobId });
    }, `schedule comment publication ${newComment.comment_id}`);
  }

  // Track comment analytics after commit so a rolled-back comment is not counted.
  registerAfterCommit(trx, () => {
    captureAnalytics(isScheduled ? 'ticket_comment_scheduled' : 'ticket_comment_added', {
      is_internal: isInternal,
      is_resolution: isResolution,
      content_length: markdownContent.length,
      has_formatting: content.includes('"type"'), // BlockNote content has type field
    }, user.user_id);
  }, `ticket-comment-analytics ticket=${ticketId}`);

  // Revalidate paths to update UI
  revalidatePath(`/msp/tickets/${ticketId}`);

  return newComment;
}

/**
 * Add comment to ticket with proper caching
 */
export const addTicketCommentWithCache = withAuth(async (
  user,
  { tenant },
  ticketId: string,
  content: string,
  isInternal: boolean,
  isResolution: boolean,
  closesTicket: boolean = false,
  notificationSuppression?: Pick<
    UpdateTicketInTransactionOptions,
    'suppressContactNotifications' | 'suppressInternalNotifications'
  >,
  schedule?: ScheduledCommentPublication | null,
  emailRecipients?: CommentEmailRecipientsInput | null,
  audienceId?: NativeCommentAudience | null,
  statusAfterPosting?: AddTicketCommentStatusAfterPostingInput | null,
  timeEntry?: TicketCommentTimeEntryInput | null,
): Promise<IComment | TicketActionError> => {
  // The catch sits outside the transaction on purpose: an expected error must
  // roll back anything already written instead of committing a half-written comment.
  try {
    const { knex: db } = await createTenantKnex();

    return await withTransaction(db, async (trx) => {
      if (!await hasPermission(user, 'ticket', 'update', trx)) {
        throw new Error('Permission denied: Cannot add comment');
      }

      return addTicketCommentInTransaction(trx, user as IUserWithRoles, tenant, {
        ticketId,
        content,
        isInternal,
        isResolution,
        closesTicket,
        notificationSuppression,
        schedule,
        emailRecipients,
        audienceId,
        statusAfterPosting,
        timeEntry,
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

/**
 * Client-safe wrapper: resolves current user on the server.
 * Use this from Client Components to avoid importing server-only auth modules into the browser bundle.
 * @deprecated With withAuth pattern, you can call addTicketCommentWithCache directly - it handles auth internally
 */
export async function addTicketCommentWithCacheForCurrentUser(
  ticketId: string,
  content: string,
  isInternal: boolean,
  isResolution: boolean,
  closesTicket: boolean = false,
  notificationSuppression?: Pick<
    UpdateTicketInTransactionOptions,
    'suppressContactNotifications' | 'suppressInternalNotifications'
  >,
  schedule?: ScheduledCommentPublication | null,
  emailRecipients?: CommentEmailRecipientsInput | null,
  audienceId?: NativeCommentAudience | null,
  statusAfterPosting?: AddTicketCommentStatusAfterPostingInput | null,
  timeEntry?: TicketCommentTimeEntryInput | null,
): Promise<IComment | TicketActionError> {
  return addTicketCommentWithCache(
    ticketId,
    content,
    isInternal,
    isResolution,
    closesTicket,
    notificationSuppression,
    schedule,
    emailRecipients,
    audienceId,
    statusAfterPosting,
    timeEntry,
  );
}

/**
 * Get consolidated data for the ticket list page including filter options and tickets
 * This reduces multiple network calls by fetching all related data in a single server action
 */
export const getConsolidatedTicketListData = withAuth(async (
  user,
  { tenant },
  filters: ITicketListFilters,
  page: number = 1,
  pageSize: number = 10,
  includeStats = false,
) => {
  try {
    const {knex: db} = await createTenantKnex();

    return await withTransaction(db, async (trx) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        const expected = ticketActionErrorFrom(new Error('Permission denied: Cannot view tickets'));
        if (expected) {
          return expected;
        }
      }

      try {
        // Fetch filter options and tickets in parallel
        const [formOptions, ticketsData] = await Promise.all([
          getTicketFormOptions(),
          getTicketsForList(filters, page, pageSize, includeStats)
        ]);

        if (isTicketActionError(formOptions)) {
          return formOptions;
        }
        if (isTicketActionError(ticketsData)) {
          return ticketsData;
        }

        // Return consolidated data
        return {
          options: formOptions,
          tickets: ticketsData.tickets,
          totalCount: ticketsData.totalCount,
          loadedAt: ticketsData.loadedAt,
          metadata: ticketsData.metadata,
          ...(ticketsData.stats ? { stats: ticketsData.stats } : {}),
          ...(ticketsData.views ? { views: ticketsData.views } : {}),
          ...(ticketsData.seatResponsibilityOffered ? { seatResponsibilityOffered: true } : {}),
          ...(ticketsData.seatHandoffDirection ? { seatHandoffDirection: ticketsData.seatHandoffDirection } : {})
        };
      } catch (error) {
        const expected = ticketListActionErrorFrom(error);
        if (expected) {
          return expected;
        }
        console.error('Failed to fetch consolidated ticket list data:', error);
        throw error;
      }
    });
  } catch (error) {
    const expected = ticketListActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * Fetch tickets with pagination
 * This is used when changing pages or page size
 */
export const fetchTicketsWithPagination = withAuth(async (
  user,
  { tenant },
  filters: ITicketListFilters,
  page: number = 1,
  pageSize: number = 10,
  includeStats = false,
) => {
  const {knex: db} = await createTenantKnex();

  return withTransaction(db, async (trx) => {
    try {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view tickets');
      }

      const result = await getTicketsForList(filters, page, pageSize, includeStats);
      if (isTicketActionError(result)) {
        return result;
      }

      return result;
    } catch (error) {
      const expected = ticketListActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Failed to fetch tickets:', error);
      throw error;
    }
  });
});

/**
 * Fetch bundle children for a given master ticket.
 * Used by the ticket list when in "bundled" view and expanding a master inline.
 */
export const fetchBundleChildrenForMaster = withAuth(async (
  user,
  { tenant },
  masterTicketId: string
): Promise<TicketListRowsWithMetadata | TicketActionError> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx) => {
    try {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot view tickets');
      }

      const authorizationContext = await createTicketAuthorizationContext(
        trx,
        tenant,
        user as IUserWithRoles
      );

      // Children are narrowed by the ticket read SQL, not filtered afterwards.
      const authorizedRows = await selectTicketsReadableBy<any>(trx, tenant, authorizationContext, (scoped) => {
      const childrenQuery = scoped.builder;
      tenantLeftJoin(trx, tenant, childrenQuery, 'tickets as mt', 't.master_ticket_id', 'mt.ticket_id');
      tenantLeftJoin(trx, tenant, childrenQuery, 'statuses as s', 't.status_id', 's.status_id');
      tenantLeftJoin(trx, tenant, childrenQuery, 'priorities as p', 't.priority_id', 'p.priority_id', {
        on: (join) => join.andOnVal('p.item_type', '=', 'ticket'),
      });
      tenantLeftJoin(trx, tenant, childrenQuery, 'boards as c', 't.board_id', 'c.board_id');
      tenantLeftJoin(trx, tenant, childrenQuery, 'categories as cat', 't.category_id', 'cat.category_id');
      tenantLeftJoin(trx, tenant, childrenQuery, 'clients as comp', 't.client_id', 'comp.client_id');
      tenantLeftJoin(trx, tenant, childrenQuery, 'contacts as cn', 't.contact_name_id', 'cn.contact_name_id');
      tenantLeftJoin(trx, tenant, childrenQuery, 'client_portal_visibility_groups as tcg', 't.contact_group_id', 'tcg.group_id');
      tenantLeftJoin(trx, tenant, childrenQuery, 'users as u', 't.entered_by', 'u.user_id');
      tenantLeftJoin(trx, tenant, childrenQuery, 'users as au', 't.assigned_to', 'au.user_id');
      tenantLeftJoin(trx, tenant, childrenQuery, 'teams as tm', 't.assigned_team_id', 'tm.team_id');

      return childrenQuery
        .select(
          't.*',
          's.name as status_name',
          'p.priority_name',
          'p.color as priority_color',
          'c.board_name',
          'cat.category_name',
          'comp.client_name as client_name',
          'cn.full_name as contact_name',
          'tcg.name as contact_group_name',
          displayTagsForEntityQuery(trx, tenant, displayAudienceForUser(user), 'contact', 't.contact_name_id').as('contact_tags'),
          displayTagsForEntityQuery(trx, tenant, displayAudienceForUser(user), 'client', 't.client_id').as('client_tags'),
          trx.raw("CONCAT(u.first_name, ' ', u.last_name) as entered_by_name"),
          trx.raw("CONCAT(au.first_name, ' ', au.last_name) as assigned_to_name"),
          'tm.team_name as assigned_team_name',
          'mt.ticket_number as bundle_master_ticket_number'
        )
        .where({ 't.master_ticket_id': masterTicketId })
        .orderBy('t.updated_at', 'desc');
      });

      // The projection runs on the mapped row, so a display default is never emitted in place of a redacted field.
      const mapped = authorizedRows.flatMap(({ ticket, redactedFields }): ITicketListItem[] => {
        const {
          status_id,
          priority_id,
          board_id,
          category_id,
          entered_by,
          status_name,
          priority_name,
          priority_color,
          board_name,
          category_name,
          client_name,
          contact_name,
          entered_by_name,
          assigned_to_name,
          assigned_team_name,
          bundle_master_ticket_number,
          ...rest
        } = ticket;

        const item: ITicketListItem = {
          ...rest,
          status_id: status_id || null,
          priority_id: priority_id || null,
          board_id: board_id || null,
          category_id: category_id || null,
          entered_by: entered_by || null,
          status_name: status_name || 'Unknown',
          priority_name: priority_name || 'Unknown',
          priority_color: priority_color || '#6B7280',
          board_name: board_name || 'Unknown',
          category_name: category_name || 'Unknown',
          client_name: client_name || 'Unknown',
          contact_name: contact_name || null,
          entered_by_name: entered_by_name || 'Unknown',
          assigned_to_name: assigned_to_name || 'Unknown',
          assigned_team_name: assigned_team_name || null,
          // Children are not masters; keep these fields stable for the list UI.
          bundle_child_count: 0,
          bundle_distinct_client_count: 0,
          bundle_master_ticket_number: bundle_master_ticket_number ?? null,
        };
        const readable = projectReadableTicketRecord(item, redactedFields);
        return readable ? [readable] : [];
      });

      // Same enrichment as the list page: avatars, logos, ticket tags and chip tags, so an expanded
      // bundle child renders exactly like a top-level row.
      return await enrichTicketListItems(trx, tenant, mapped);
    } catch (error) {
      const expected = ticketListActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      console.error('Failed to fetch bundle children:', error);
      throw error;
    }
  });
});

/**
 * Legacy wrapper for cursor-based pagination - kept for backward compatibility
 * @deprecated Use getTicketsForList with page-based pagination instead
 */
export const getTicketsForListWithCursor = withAuth(async (
  _user,
  _ctx,
  filters: ITicketListFilters,
  cursor?: string,
  limit: number = 50
): Promise<{ tickets: ITicketListItem[], nextCursor: string | null } | TicketActionError> => {
  // For backward compatibility, we'll use page 1 with the specified limit
  // This doesn't support cursor pagination anymore, but prevents breaking existing code
  const result = await getTicketsForList(filters, 1, limit);
  if (isTicketActionError(result)) {
    return result;
  }

  return {
    tickets: result.tickets,
    nextCursor: null // No more cursor-based pagination
  };
});

/**
 * Get the previous and next ticket IDs relative to the current ticket,
 * using the same filters and sort order as the ticket list.
 * Used for prev/next navigation on the ticket detail page.
 */
export const getAdjacentTicketIds = withAuth(async (
  user,
  { tenant },
  currentTicketId: string,
  filters: ITicketListFilters
): Promise<{
  prevTicketId: string | null;
  nextTicketId: string | null;
  prevTicketNumber: string | null;
  nextTicketNumber: string | null;
  currentPosition: number;
  totalCount: number;
}> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx) => {
    if (!await hasPermission(user, 'ticket', 'read', trx)) {
      throw new Error('Permission denied: Cannot view tickets');
    }

    const validatedFilters = cleanFilterValues(
      validateData(ticketListFiltersSchema, filters) as ITicketListFilters
    );

    const { builder: baseQuery, scopedQuery, authorizationContext, listViews } = await openReadableTicketList(trx, tenant, user, validatedFilters);
    const scopedBaseQuery = scopedQuery.clone();
    const authSqlResult = applyTicketReadAuthorizationSql(scopedBaseQuery, trx, tenant, authorizationContext);

    if (authSqlResult.supported) {
      const sortOrderBy = getTicketListSortOrderByClause(tenant, validatedFilters);
      const innerQuery = scopedBaseQuery.builder
        .clone()
        .clearSelect()
        .clearOrder()
        .select(
          't.ticket_id',
          't.ticket_number',
          trx.raw(`LAG(t.ticket_id) OVER (ORDER BY ${sortOrderBy.sql}) as prev_ticket_id`, sortOrderBy.bindings),
          trx.raw(`LAG(t.ticket_number) OVER (ORDER BY ${sortOrderBy.sql}) as prev_ticket_number`, sortOrderBy.bindings),
          trx.raw(`LEAD(t.ticket_id) OVER (ORDER BY ${sortOrderBy.sql}) as next_ticket_id`, sortOrderBy.bindings),
          trx.raw(`LEAD(t.ticket_number) OVER (ORDER BY ${sortOrderBy.sql}) as next_ticket_number`, sortOrderBy.bindings),
          trx.raw(`ROW_NUMBER() OVER (ORDER BY ${sortOrderBy.sql}) as rn`, sortOrderBy.bindings),
          trx.raw('COUNT(*) OVER () as total_count')
        );

      const results = await trx
        .select('*')
        .from(innerQuery.as('windowed'))
        .where('ticket_id', currentTicketId);

      if (results.length === 0) {
        const countRow = await scopedBaseQuery.builder
          .clone()
          .clearSelect()
          .clearOrder()
          .countDistinct<{ count: string | number }[]>({ count: 't.ticket_id' })
          .first();

        return {
          prevTicketId: null,
          nextTicketId: null,
          prevTicketNumber: null,
          nextTicketNumber: null,
          currentPosition: 0,
          totalCount: Number((countRow as { count?: string | number } | undefined)?.count ?? 0),
        };
      }

      const row = results[0];
      return {
        prevTicketId: row.prev_ticket_id ?? null,
        nextTicketId: row.next_ticket_id ?? null,
        prevTicketNumber: row.prev_ticket_number ?? null,
        nextTicketNumber: row.next_ticket_number ?? null,
        currentPosition: Number.parseInt(String(row.rn), 10),
        totalCount: Number.parseInt(String(row.total_count), 10),
      };
    }

    const orderedRows = await applyTicketListSort(
      baseQuery.clone().clearSelect().select('t.ticket_id', 't.ticket_number', 't.entered_by', 't.assigned_to', 't.client_id', 't.contact_name_id', 't.board_id', 't.assigned_team_id', 't.contact_group_id', 't.billing_profile_id', 't.attributes'),
      tenant,
      validatedFilters
    );
    const authorizedRows = await filterAuthorizedTickets(trx, authorizationContext, orderedRows);
    const currentIndex = authorizedRows.findIndex((row) => row.ticket_id === currentTicketId);

    if (currentIndex === -1) {
      return {
        prevTicketId: null,
        nextTicketId: null,
        prevTicketNumber: null,
        nextTicketNumber: null,
        currentPosition: 0,
        totalCount: authorizedRows.length,
      };
    }

    const prevRow = currentIndex > 0 ? authorizedRows[currentIndex - 1] : null;
    const nextRow = currentIndex < authorizedRows.length - 1 ? authorizedRows[currentIndex + 1] : null;

    return {
      prevTicketId: prevRow?.ticket_id ?? null,
      nextTicketId: nextRow?.ticket_id ?? null,
      prevTicketNumber: prevRow?.ticket_number ?? null,
      nextTicketNumber: nextRow?.ticket_number ?? null,
      currentPosition: currentIndex + 1,
      totalCount: authorizedRows.length,
    };
  });
});
