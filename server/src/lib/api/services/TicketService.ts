import { convertBlockNoteToMarkdown } from '@alga-psa/formatting/blocknoteUtils';
import { ticketOriginSearch } from '@alga-psa/shared/lib/tickets/originSearch';
import { assertTicketCreateAllowed, assertTicketUpdateAllowed } from '@alga-psa/tickets/lib/ticketCreateAuthorization';
import { subjectFromServiceContext } from './serviceContextSubject';
import { isClientUserType, isMspPrincipalUserType } from '@alga-psa/types';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import {
  createPredicateGuard,
  createRestTicketRecordDecider,
  type PredicateGuard,
} from '../controllers/authorizationKernel';
import { assertHumanWorkAssignee } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import { assertActorMayAssign } from '@alga-psa/shared/lib/humanWork/seatAssigneeAudience';
import { HumanWorkOwnerRequiredError } from '@alga-psa/shared/lib/humanWork/HumanWorkOwnerRequiredError';
import { publishStoredWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { publishTicketTransitionsAfterCommit, silentTicketCreation, ticketCreatedPublishedByCaller } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import {
  buildApiTicketCreatedPayload,
  buildTicketClosedPayload,
  buildTicketCommentAddedPayload,
  buildTicketMergedPayload,
  buildTicketSplitPayload,
  buildTicketTeamAssignedPayload,
  buildTicketUpdatedPayload,
} from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { persistCommentPublication } from '@shared/lib/ticketCommentAttachments';
import { admitInternalReaderAudienceSql, nativeReplyAudience, nativeThreadAudience, resolveCommentWriteAuthor } from '@alga-psa/shared/lib/commentAudience';
import { applyCommentResponseState, publishResponseStateChange, resolveCommentAuthor } from '@alga-psa/shared/lib/tickets/responseState';
/**
 * Ticket Service
 * Business logic for ticket-related operations
 */

import { reconcileCommentAttachments, canReadCommentAttachment, filterReadableCommentAttachments, canWriteAttachmentTicket, withdrawCommentAttachments } from '@shared/lib/ticketCommentAttachments';
import { Knex } from 'knex';
import {
  BaseService, ServiceContext, ListResult, withTransaction, tenantDb, type TenantScopedQuery, registerAfterCommit, withViaPrincipal, stampViaPrincipalRow, recordTicketAssigneeChange, releaseSeatTicketOnMove } from '@alga-psa/db';
import { scheduleJobAt as scheduleBackgroundJobAt, cancelScheduledJob } from '@alga-psa/core';
import {
  assertAllTicketsAllowed,
  authorizeTicketRecordSet,
  filterAllowedTickets,
  runAuthorizedTicketWatcherWrite,
  TICKET_AUTHORIZATION_COLUMNS,
  TicketWatcherPermissionError,
  TicketWatcherTicketNotFoundError,
  type TicketRecordRow,
} from '@alga-psa/tickets/lib/ticketRecordAuthorization';
import { loadReadableAssetById } from '@alga-psa/authorization/assetReadAuthorization';
import { buildTicketReadSqlNarrower } from '@alga-psa/authorization/ticketReadAuthorization';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { RequestLocalAuthorizationCache, resolveDefaultBuiltinRelationshipRules } from '@alga-psa/authorization/kernel';
import { createRecordProjectionPolicy, TICKET_RECORD_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { getAuthorizationKernel } from 'server/src/lib/authorization/kernel';
import { applyTicketVisibilityFilter, type ContactVisibilityContext } from '@alga-psa/tickets/lib';
import { displayTagKey, loadDisplayTagsForEntities } from '@alga-psa/tags/lib/loadDisplayTags';
import { displayAudienceForUser } from '@alga-psa/tags/lib/tagDisplayRules';
import { getClientContactVisibilityContext } from '@alga-psa/tickets/lib/clientPortalVisibility.server';
import { ITicket, ITicketWithDetails } from 'server/src/interfaces/ticket.interfaces';
import type { IUserWithRoles as TicketServiceUser } from '@alga-psa/types';
import { authorizeTicketRecordAccess, authorizeTicketRecordAccessConcealed } from '@alga-psa/tickets/lib/ticketRecordAuthorization';
import { IDocument } from 'server/src/interfaces/document.interface';
import { ITicketMaterial } from 'server/src/interfaces/material.interfaces';
import { TICKET_ORIGINS, type IExternalEntityLink } from '@alga-psa/types';
import {
  attachChildrenToBundle,
  maybeReopenBundleMasterFromChildReply,
  planBundlePropagation,
  propagateBundleMasterStatus,
  revertBundlePropagationForChild,
  revertBundlePropagationsForMaster,
  changeBundleSettings,
  type BundleAfterCommitPublication,
  type BundleAttachFailure,
} from '@alga-psa/tickets/actions/ticketBundleUtils';
import { findPriorityBoardTypeProblem } from '@alga-psa/tickets/lib/ticketFieldReferences';
import { sameCategoryOrStandardCopy } from '@alga-psa/shared/lib/ticketQuery/ticketQuerySchema';
import {
  isBoardFieldRuleError,
  prepareTicketFieldPatch,
} from '@alga-psa/shared/lib/tickets/boardFieldRules';
import {
  BUNDLE_PROPAGATION_AUTHORITY_MESSAGE,
  BundlePropagationConfirmationRequiredError,
  type BundlePropagationChild,
  type BundlePropagationUnaffectedChild,
} from '@alga-psa/tickets/lib/ticketBundlePropagation';
import {
  BundleConcurrentModificationError,
  type ClosedMasterChoice,
} from '@alga-psa/tickets/lib/ticketBundlePolicy';
import { BUNDLE_CHILD_LOCKED_FIELDS, isChildWorkflowLocked } from '@alga-psa/tickets/lib/bundleWorkflowLock';
import { deleteTicketChildRecords } from '@alga-psa/tickets/lib/deleteTicketChildRecords';
import {
  ticketLatestActivitySql,
} from '@alga-psa/tickets/actions/ticketListSortSql';
import { enforceTicketCloseRules, TicketCloseValidationError } from '@alga-psa/tickets/lib/validateTicketClosure';
import { prepareTicketResourceReassignment } from '@alga-psa/db/reassignTicketResources';
import {
  TicketResourceError,
  addTicketResourceCore,
  getTicketResourcesCore,
  publishTicketResourceEvent,
  removeTicketResourceCore,
} from '@alga-psa/shared/services/tickets/ticketResourceCore';
import {
  TeamAssignmentError,
  applyTicketTeamColumnChange,
  dropTicketTeamOnUnassignment,
  assignTeamToTicketCore,
  removeTeamFromTicketCore,
  type RemoveTeamFromTicketOptions,
} from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { publishNonCatalogWorkflowEvent, publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import type { BuiltWorkflowPayload, WorkflowCatalogEventType } from '@alga-psa/event-schemas';
import { publishBundleAfterCommitPublication } from '@alga-psa/tickets/lib/ticketBundlePublication';
import {
  persistExternalLinksForCreate,
  publishExternalLinkEvent,
} from '@alga-psa/tickets/actions/externalLinks/externalLinkPersistence';
import { NotFoundError, ValidationError, ConflictError, ForbiddenError, UnprocessableEntityError } from '../middleware/apiMiddleware';
import { locationAddressSql } from './locationAddressSql';
import { inboundSenderLabel, retainedCommentAuthorLabel } from './ticketCommentAuthor';
import { hasPermission } from '../../auth/rbac';
import { TicketModel, CreateTicketInput, HISTORICAL_TICKET_ERROR_PREFIX } from '@shared/models/ticketModel';
import { historicalTimestamp } from '@shared/lib/tickets/historicalTimestamp';
import { historicalCommentViolation } from '@shared/lib/tickets/historicalComment';
import { auditCloseRulesBypassIfGated } from '@alga-psa/shared/lib/ticketCloseRules';
import { preserveStoredWatchList } from '@shared/lib/tickets/watchList';
import {
  TicketWatcherError,
  TicketWatcherService,
  type TicketWatcher,
  type TicketWatcherWriteResult,
} from '@shared/services/tickets/ticketWatcherService';
import { resolveAssetTicketContactOptions } from '@alga-psa/shared/models/assetTicketContactModel';
import { resolveAssetBillingProfileIdForClient } from '@alga-psa/shared/models/assetBillingProfileModel';
import {
  assetIdForBillingProfileInheritance,
  dedupeTicketAssetIds,
} from '@alga-psa/shared/models/ticketAssetLinkModel';
import { ticketStatusClockPatch } from '@shared/lib/ticketStatusClock';
import {
  CommentEmailRecipientsError,
  prepareCommentEmailRecipients,
  readCommentEmailRecipients,
  stripCommentBccFromMetadata,
} from '@shared/lib/tickets/commentEmailRecipients';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  buildCuratedTicketDiffWithLabels,
  hasCuratedChanges,
  writeTicketActivity,
} from '@alga-psa/shared/lib/ticketActivity';
import { ServerAnalyticsTracker } from '@alga-psa/analytics';
// Event types no longer needed as we create objects directly
import {
  historicalTimestampSchema,
  CreateTicketData,
  UpdateTicketData,
  TicketFilterData,
  CreateTicketCommentData,
  CreateTicketMaterialData,
  UpdateTicketCommentData,
  TicketSearchData,
  CreateTicketFromAssetData,
  AddTicketAgentData,
  AddTicketWatcherData,
  UpdateTicketWatcherData,
  TicketAgentsResponse,
  AssignTicketTeamData,
  RemoveTicketTeamData
} from '../schemas/ticket';
import { ListOptions } from '../controllers/types';
import { analytics } from '../../analytics/posthog';
import { AnalyticsEvents } from '../../analytics/events';
import { renderTicketDescriptionHtml, renderTicketRichTextHtml } from './ticketRichRender';
import { getClientLogoUrl, getContactAvatarUrl, getUserAvatarUrl } from '@alga-psa/formatting/avatarUtils';
import { aggregateReactions } from '@alga-psa/types';
import { StorageService } from '@alga-psa/storage/StorageService';
import { generatePreviewsForDocument } from '@alga-psa/documents/lib/documentPreviewGenerator';
import { attachDocument } from './documents/attachDocument';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { addMaterial, listMaterials, InsufficientStockError, MaterialValidationError } from '@alga-psa/inventory/lib';
import { v4 as uuidv4 } from 'uuid';
// import { performanceTracker } from '../../analytics/performanceTracking';

const TICKET_MOBILE_LIST_FIELDS = [
  'ticket_id',
  'ticket_number',
  'title',
  'status_id',
  'status_name',
  'status_is_closed',
  'priority_name',
  'assigned_to_name',
  'client_name',
  'contact_name',
  'updated_at',
  'entered_at',
  'closed_at',
  'tags',
  // Chip tags for the requester and client (tag display rules, viewer audience),
  // the same `contact_tags` / `client_tags` the web ticket list rows carry.
  'contact_tags',
  'client_tags',
  'master_ticket_id',
  'bundle_master_ticket_number',
  'bundle_child_count',
];

const TICKET_LIST_FIELD_ALLOWLIST = new Set<string>([
  ...TICKET_MOBILE_LIST_FIELDS,
  'mobile_list',
  // Selectable on its own; deliberately not part of the mobile_list preset, so
  // that payload (and its cost) is unchanged for existing mobile callers.
  'latest_activity_at',
]);

/**
 * The sort keys `GET /api/v1/tickets` accepts, mapped to the physical ORDER BY
 * term under this service's own join aliases (comp/stat/pri, not the web list's
 * comp/s/p). This is an allowlist on purpose: the query schema only checks that
 * `sort` is a string, so before this map an unknown value reached
 * `orderBy('t.<value>')` and surfaced as a 500 from Postgres instead of a 400.
 *
 * `latest_activity_at` carries no fixed SQL — the expression depends on the
 * tenant and on whether the caller is a client-portal contact (see
 * ticketLatestActivitySql).
 */
type TicketApiSortSpec = { column?: string; activity?: true };

const TICKET_LIST_API_SORT_SQL: Record<string, TicketApiSortSpec> = {
  ticket_number: { column: 't.ticket_number' },
  title: { column: 't.title' },
  entered_at: { column: 't.entered_at' },
  updated_at: { column: 't.updated_at' },
  closed_at: { column: 't.closed_at' },
  due_date: { column: 't.due_date' },
  client_name: { column: 'comp.client_name' },
  status_name: { column: 'stat.name' },
  priority_name: { column: 'pri.priority_name' },
  latest_activity_at: { activity: true },
};

/** Long-standing API alias: tickets have no created_at column. */
const TICKET_LIST_API_SORT_ALIASES: Record<string, string> = {
  created_at: 'entered_at',
};

export const TICKET_LIST_API_SORT_KEYS = Object.keys(TICKET_LIST_API_SORT_SQL).sort();

export function resolveTicketListApiSort(sort: string): { field: string; spec: TicketApiSortSpec } {
  const field = TICKET_LIST_API_SORT_ALIASES[sort] ?? sort;
  const spec = TICKET_LIST_API_SORT_SQL[field];
  if (!spec) {
    throw new ValidationError(
      `Unknown sort field: ${sort}. Supported values: ${[
        ...TICKET_LIST_API_SORT_KEYS,
        ...Object.keys(TICKET_LIST_API_SORT_ALIASES),
      ]
        .sort()
        .join(', ')}`
    );
  }
  return { field, spec };
}

type TicketNotificationSuppressionInput = {
  suppressContactNotifications?: boolean;
  suppressInternalNotifications?: boolean;
};

function resolveTicketNotificationSuppression(input: TicketNotificationSuppressionInput): {
  suppressContactNotifications: boolean;
  suppressInternalNotifications: boolean;
} {
  const suppressContactNotifications = input.suppressContactNotifications === true;
  const suppressInternalNotifications = input.suppressInternalNotifications === true;

  if (suppressInternalNotifications && !suppressContactNotifications) {
    throw new ValidationError('Validation failed', [
      {
        path: ['suppressInternalNotifications'],
        message: 'suppressInternalNotifications requires suppressContactNotifications',
      },
    ]);
  }

  return { suppressContactNotifications, suppressInternalNotifications };
}

/** The team rule's refusals, as the API reports them: a missing lead is the caller's input, not a fault. */
function mapTicketTeamAssignmentError(error: unknown): unknown {
  if (!(error instanceof TeamAssignmentError)) {
    return error;
  }

  switch (error.kind) {
    case 'ticket_not_found':
      return new NotFoundError('Ticket not found');
    case 'team_not_found':
      return new NotFoundError('Team not found');
    case 'team_lead_missing':
      return new ValidationError('The selected team does not have a team lead');
    default:
      return error;
  }
}

/** Exported for the writers-create tests: the model's refusals must answer 400, not 500. */
export function throwTicketModelCreateApiError(error: unknown): never {
  // The team rule runs inside the create funnel, so a create refuses for it too.
  const teamRefusal = mapTicketTeamAssignmentError(error);
  if (teamRefusal !== error) {
    throw teamRefusal;
  }

  if (!(error instanceof Error)) {
    throw error;
  }

  // R6: the create funnel refuses a priority or category that does not fit the board, naming the
  // field it refused, so the API answers 400 against that field.
  if (isBoardFieldRuleError(error)) {
    throw new ValidationError('Validation failed', [{ path: [error.field], message: error.message }]);
  }

  const message = error.message;
  const historicalMatch = message.match(
    new RegExp(`^${HISTORICAL_TICKET_ERROR_PREFIX} \\[(\\w+)\\]:\\s*(.*)$`, 's')
  );
  if (historicalMatch) {
    throw new ValidationError('Validation failed', [
      { path: [historicalMatch[1]], message: historicalMatch[2] },
    ]);
  }
  if (message.startsWith('Input validation failed:')) {
    throw new ValidationError('Validation failed', [
      { path: [], message: message.replace(/^Input validation failed:\s*/, '') },
    ]);
  }

  if (message.startsWith('Invalid location:')) {
    throw new ValidationError('Validation failed', [
      { path: ['location_id'], message },
    ]);
  }

  if (message.startsWith('Invalid category combination:')) {
    throw new ValidationError('Validation failed', [
      { path: ['subcategory_id'], message },
    ]);
  }

  if (message.startsWith('Invalid status:')) {
    throw new ValidationError('Validation failed', [
      { path: ['status_id'], message },
    ]);
  }

  if (message === 'No default ticket status configured for the selected board') {
    throw new ConflictError('No default ticket status configured for the selected board');
  }

  if (message === 'Validation failed: status_id is required') {
    throw new ValidationError('Validation failed', [
      { path: ['status_id'], message: 'status_id is required' },
    ]);
  }

  if (message === 'Validation failed: priority_id is required for all tickets') {
    throw new ValidationError('Validation failed', [
      { path: ['priority_id'], message: 'priority_id is required for all tickets' },
    ]);
  }

  throw error;
}

function applyDefaultContactPhoneJoin(
  query: Knex.QueryBuilder,
  knex: Knex,
  tenant: string,
  ticketAlias = 't',
  contactAlias = 'cont',
  phoneAlias = 'cpn_default'
): Knex.QueryBuilder {
  const scopedDb = tenantDb(knex, tenant);
  scopedDb.tenantJoin(query, `contacts as ${contactAlias}`, `${ticketAlias}.contact_name_id`, `${contactAlias}.contact_name_id`, { type: 'left' });
  scopedDb.tenantJoinFirstMatching(query, 'contact_phone_numbers', phoneAlias, `${contactAlias}.contact_name_id`, 'contact_name_id', {
    type: 'left',
    rootTenantColumn: `${contactAlias}.tenant`,
    where: (childQuery, alias) => childQuery.where(`${alias}.is_default`, true),
    orderBy: [
      { column: 'updated_at', order: 'desc' },
      { column: 'created_at', order: 'desc' },
      { column: 'contact_phone_number_id', order: 'desc' },
    ],
  });
  return query;
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

/**
 * `authorize` runs inside the write transaction, on the locked ticket row, before any write.
 * Throwing from it aborts the update and rolls the transaction back.
 */
export interface UpdateTicketOptions {
  authorize?: (ticket: Record<string, any>, trx: Knex.Transaction) => Promise<void>;
  /**
   * Authorizes `ticket:update` on every child in the planned propagation write set
   * inside the transaction before any master or child write occurs.
   */
  authorizeBundleChildren?: (
    writeSet: ReadonlyArray<{ ticket_id: string }>,
    trx: Knex.Transaction
  ) => Promise<void>;
  honorSuppliedClosure?: boolean;
}

export interface BundleMutationOptions {
  authorizeTickets?: (trx: Knex.Transaction, ticketIds: readonly string[]) => Promise<void>;
}

export interface GetBundleOptions {
  /**
   * Pre-resolved SQL read-narrowing applier:
   * - `function`: narrows seed, master, and child queries in SQL before selecting rows.
   * - `null`: forces per-row kernel + projection fallback (redactions or SQL-unsupported policies).
   * - `undefined`: resolved from `context` inside `getBundle`.
   */
  applyAuthorization?: ((query: TenantScopedQuery, alias?: string) => void) | null;
}

/** Non-enumerable mark indicating `TicketService.getBundle` already enforced record authorization & projection. */
const BUNDLE_VIEW_AUTHORIZED_MARK = Symbol.for('alga.ticketService.bundleViewAuthorized');

/** Historical timestamps require the same MSP permission as the owning API write. */
async function validateHistoricalTimestampWrite(
  field: 'entered_at' | 'created_at',
  value: unknown,
  action: 'create' | 'update',
  context: ServiceContext,
  knex: Knex,
): Promise<string> {
  const user = context.user ? { ...context.user, tenant: context.tenant } : null;
  if (user?.user_type !== 'internal'
    || !(await hasPermission(user, 'ticket', action, knex))) {
    throw new ForbiddenError(`Historical ${field} requires an internal user with ticket:${action} permission`);
  }
  const parsed = historicalTimestampSchema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError('Validation failed', parsed.error.issues.map((issue) => ({
      ...issue, path: [field, ...issue.path],
    })));
  }
  return parsed.data;
}

export type BundleMode = 'link_only' | 'sync_updates';

export interface BundleMemberTicket {
  ticket_id: string;
  ticket_number: string | null;
  title: string | null;
  status_id: string | null;
  client_id: string | null;
}

export interface BundleView {
  role: 'master' | 'child' | 'standalone';
  master_ticket_id: string | null;
  master: Partial<BundleMemberTicket> | null;
  children: Array<Partial<BundleMemberTicket>>;
  settings: { mode: BundleMode; reopen_on_child_reply: boolean } | null;
}

export type TicketDocumentVariant = 'thumbnail' | 'preview';

// Same job the web composer arms; publishScheduledCommentHandler flips the row
// to 'published' and dispatches the withheld TICKET_COMMENT_ADDED event.
const SCHEDULED_COMMENT_JOB = 'publish-scheduled-comment';

type ScheduledCommentPublication = { publishAt: Date; timeZone: string };

function resolveScheduledCommentPublication(
  data: { scheduled_publish_at?: string; scheduled_publish_tz?: string },
  isInternal: boolean,
): ScheduledCommentPublication | null {
  if (!data.scheduled_publish_at) return null;
  const publishAt = new Date(data.scheduled_publish_at);
  if (Number.isNaN(publishAt.getTime()) || publishAt.getTime() <= Date.now()) {
    throw new ValidationError('Validation failed', [
      { path: ['scheduled_publish_at'], message: 'Scheduled publication time must be in the future' },
    ]);
  }
  if (isInternal) {
    throw new ValidationError('Validation failed', [
      { path: ['scheduled_publish_at'], message: 'Only client-visible comments can be scheduled' },
    ]);
  }
  if (!data.scheduled_publish_tz) {
    throw new ValidationError('Validation failed', [
      { path: ['scheduled_publish_tz'], message: 'A valid IANA time zone is required for scheduled comments' },
    ]);
  }
  return { publishAt, timeZone: data.scheduled_publish_tz };
}

function isPreviewableMime(mimeType: string | null | undefined): boolean {
  const mime = (mimeType ?? '').toLowerCase();
  return mime.startsWith('image/') || mime === 'application/pdf' || mime.startsWith('video/');
}

/**
 * tickets.closed_by has no foreign key, so a caller-supplied value must be checked
 * against the tenant's users or any UUID (including another tenant's) would be stored.
 */
async function assertClosedByIsTenantUser(trx: Knex.Transaction, tenant: string, closedBy: string): Promise<void> {
  const user = await tenantScopedTable(trx, 'users', tenant).where({ user_id: closedBy }).first('user_id');
  if (!user) {
    throw new ValidationError('Validation failed', [
      { path: ['closed_by'], message: 'closed_by must be a user in this tenant' },
    ]);
  }
}

/** The request is made as a service principal itself (not acting as a human). */
function isBareServicePrincipal(context: ServiceContext): boolean {
  return (context.user as { user_type?: string } | undefined)?.user_type === 'service' && !context.viaPrincipalUserId;
}

const TICKET_FILTER_RESPONSE_FIELD: Readonly<Record<string, string>> = {
  title: 'title', ticket_number: 'ticket_number', board_id: 'board_id', client_id: 'client_id', location_id: 'location_id',
  contact_name_id: 'contact_name_id', status_id: 'status_id', status_ids: 'status_id', category_id: 'category_id',
  subcategory_id: 'subcategory_id', entered_by: 'entered_by', assigned_to: 'assigned_to', priority_id: 'priority_id',
  is_open: 'status_is_closed', is_closed: 'status_is_closed', response_state: 'response_state',
  has_assignment: 'assigned_to', client_name: 'client_name', contact_name: 'contact_name', board_name: 'board_name',
  category_name: 'category_name', priority_name: 'priority_name', status_name: 'status_name',
  entered_from: 'entered_at', entered_to: 'entered_at', created_from: 'entered_at', created_to: 'entered_at',
  closed_from: 'closed_at', closed_to: 'closed_at', updated_from: 'updated_at', updated_to: 'updated_at',
  master_ticket_id: 'master_ticket_id', bundle_view: 'master_ticket_id',
};

/**
 * The reader a comment-audience check is made for: the verified user row when the transport
 * loaded it for this user, otherwise the bare id (which is always checked against the seat tables).
 */
function audienceReader(context: ServiceContext): string | TicketServiceUser {
  const user = context.user as TicketServiceUser | undefined;
  return user && user.user_id === context.userId ? user : context.userId;
}

export class TicketService extends BaseService<ITicket> {
  constructor() {
    super({
      tableName: 'tickets',
      primaryKey: 'ticket_id',
      tenantColumn: 'tenant',
      searchableFields: ['title', 'ticket_number'],
      defaultSort: 'entered_at',
      defaultOrder: 'desc'
    });
  }

  private ticketResourceAuthorization(context: ServiceContext, trx: Knex.Transaction) {
    const user = context.user as TicketServiceUser | undefined;
    if (!user || user.user_id !== context.userId || !user.user_type) {
      throw new ForbiddenError('Ticket resource operations require a verified user authorization context');
    }
    return {
      kind: 'user' as const,
      authorizeTicket: async (ticketId: string, action: 'read' | 'update') => {
        try {
          return await authorizeTicketRecordAccess({ trx, tenant: context.tenant, user, ticketId, action });
        } catch (error) {
          if (error instanceof Error && error.message === 'Ticket not found') {
            throw new NotFoundError('Ticket not found');
          }
          if (error instanceof Error && error.message.startsWith('Permission denied')) {
            throw new ForbiddenError(error.message);
          }
          throw error;
        }
      },
    };
  }

  /**
   * Resolve the portal visibility context for a client-portal API subject, or
   * return null for internal contexts (which keep the current tenant-scoped
   * behavior). The resolved client ID is cross-checked against the context
   * user's derived client scope; any missing, malformed, or mismatched
   * relationship fails closed instead of falling back to tenant-wide access.
   */
  private async resolveClientTicketVisibility(
    context: ServiceContext
  ): Promise<ContactVisibilityContext | null> {
    // Client path only for a real client user; missing/undefined user_type and service stay on the MSP path.
    if (!isClientUserType(context.user?.user_type)) {
      return null;
    }

    const contactId = context.user?.contact_id;
    const expectedClientId = context.user?.clientId;
    if (!contactId || !expectedClientId) {
      throw new ForbiddenError('Permission denied: client scope is unavailable');
    }

    const { knex } = await this.getKnex();
    let visibility: ContactVisibilityContext;
    try {
      visibility = await getClientContactVisibilityContext(
        knex as Knex.Transaction,
        context.tenant,
        contactId
      );
    } catch (error) {
      console.error(`Failed to resolve client ticket visibility for contact ${contactId}:`, error);
      throw new ForbiddenError('Permission denied: client visibility is unavailable');
    }

    if (visibility.clientId !== expectedClientId) {
      throw new ForbiddenError('Permission denied: client scope mismatch');
    }

    return visibility;
  }

  private applyClientTicketScope(
    query: Knex.QueryBuilder,
    visibility: ContactVisibilityContext
  ): Knex.QueryBuilder {
    query = query.where('t.client_id', visibility.clientId);
    return applyTicketVisibilityFilter(query, visibility, {
      boardColumn: 't.board_id',
      contactColumn: 't.contact_name_id',
      billingProfileColumn: 't.billing_profile_id',
      watchListColumn: 't.attributes',
    });
  }

  /**
   * Delete a ticket and all of its dependent rows.
   *
   * BaseService.delete() issues a bare `DELETE FROM tickets`, which both trips
   * the foreign keys on child tables (CitusDB has no ON DELETE CASCADE) and
   * would let the API force-delete a ticket that still has blocking records
   * such as time entries. We override it to run the same dependency validation
   * and child-row cleanup as the MSP server-action delete path: deletion is
   * refused (409) when blocking dependencies exist, otherwise the dependent
   * rows are cleaned up before the ticket is removed.
   */
  async delete(id: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();
    const user = context.user as TicketServiceUser | undefined;
    if (!user) {
      throw new ForbiddenError('Authenticated user context is required to delete tickets');
    }

    const authorizeDelete = async (trx: Knex | Knex.Transaction, tenant: string) => {
      try {
        await authorizeTicketRecordAccessConcealed({
          trx,
          tenant,
          user,
          ticketId: id,
          action: 'delete',
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Ticket not found') {
          throw new NotFoundError('Ticket not found');
        }
        if (error instanceof Error && error.message.startsWith('Permission denied')) {
          if (isClientUserType(user.user_type)) throw new NotFoundError('Ticket not found');
          throw new ForbiddenError('Permission denied: Cannot delete ticket');
        }
        throw error;
      }
    };

    await authorizeDelete(knex, context.tenant);

    const result = await deleteEntityWithValidation(
      'ticket',
      id,
      knex,
      context.tenant,
      async (trx, tenant) => {
        await authorizeDelete(trx, tenant);

        const ticket = await tenantScopedTable(trx, 'tickets', tenant)
          .where({ ticket_id: id })
          .first();

        if (!ticket) {
          throw new NotFoundError('Ticket not found');
        }

        await deleteTicketChildRecords(trx, id, tenant, ticket);

        await tenantScopedTable(trx, 'tickets', tenant)
          .where({ ticket_id: id })
          .delete();
      }
    );

    if (!result.deleted) {
      throw new ConflictError(
        result.message || 'Ticket cannot be deleted while dependent records exist',
        {
          code: result.code,
          dependencies: result.dependencies,
          alternatives: result.alternatives,
        }
      );
    }

    // Mirror the MSP server-action delete path: notify downstream consumers
    // (e.g. the search indexer removes the ticket from the index) once the
    // delete has committed. Publishing is best-effort and never fails the request.
    await this.safePublishNonCatalogEvent('TICKET_DELETED', context, {
      ticketId: id,
      userId: context.userId,
    });
  }

  /**
   * List tickets with enhanced filtering and related data
   */
  async list(options: ListOptions, context: ServiceContext): Promise<ListResult<ITicket>> {
    const { knex } = await this.getKnex();
    
    const {
      page = 1,
      limit = 25,
      filters = {} as TicketFilterData,
      sort,
      order,
      fields
    } = options;

    const selectedFields = this.normalizeTicketListFields(fields);

    // Build base query with all necessary joins
    const scopedDb = tenantDb(knex, context.tenant);
    const dataScopedQuery = scopedDb.scoped('tickets as t');
    const countScopedQuery = scopedDb.scoped('tickets as t');
    let dataQuery = dataScopedQuery.builder;
    let countQuery = countScopedQuery.builder;

    // A hidden response field cannot be probed through the matching set or total.
    const predicateGuard = await createPredicateGuard(knex, context, 'ticket');
    const clientVisibility = await this.resolveClientTicketVisibility(context);
    dataQuery = this.applyTicketFilters(dataQuery, filters, knex, context.tenant, predicateGuard, Boolean(clientVisibility));
    countQuery = this.applyTicketFilters(countQuery, filters, knex, context.tenant, predicateGuard, Boolean(clientVisibility));

    // Client-portal scope: same-client AND visibility-board predicates on both
    // the data and count builders, before limit/offset. Kept separate from the
    // controller-supplied kernel predicate (an OR-group), never merged into it.
    if (clientVisibility) {
      dataQuery = this.applyClientTicketScope(dataQuery, clientVisibility);
      countQuery = this.applyClientTicketScope(countQuery, clientVisibility);
    }

    // Push row-level read authorization into SQL (when the caller provides it)
    // so both the page and the total count reflect only authorized rows.
    if (options.applyAuthorization) {
      options.applyAuthorization(dataScopedQuery.withBuilder(dataQuery));
      options.applyAuthorization(countScopedQuery.withBuilder(countQuery));
    }

    // Apply sorting. Unknown keys are rejected here (400) rather than
    // interpolated into `t.<key>` and failing as a database error (500).
    const sortField = sort || this.defaultSort;
    const sortDirection = (order || this.defaultOrder) === 'asc' ? 'asc' : 'desc';
    const { field: mappedSortField, spec: sortSpec } = resolveTicketListApiSort(sortField);

    // Client-portal callers must not be able to read the timing of internal
    // notes off this column, nor have them reorder the portal list.
    const latestActivity = ticketLatestActivitySql(context.tenant, {
      publicOnly: Boolean(clientVisibility),
    });

    const wants = (field: string) => Boolean(selectedFields && selectedFields.includes(field));

    const needsClients = !selectedFields || wants('client_name') || mappedSortField === 'client_name';
    const needsContacts = !selectedFields || wants('contact_name');
    const needsStatuses = !selectedFields || wants('status_name') || wants('status_is_closed') || mappedSortField === 'status_name';
    const needsPriorities = !selectedFields || wants('priority_name') || mappedSortField === 'priority_name';
    const needsAssignedUser = !selectedFields || wants('assigned_to_name');
    const needsBundleMaster = !selectedFields || wants('bundle_master_ticket_number');
    const needsBundleChildCount = !selectedFields || wants('bundle_child_count');

    // Correlated on t.tenant so the count stays inside the ticket's shard.
    const bundleChildCountSelect = knex.raw(
      '(SELECT COUNT(*)::int FROM tickets tc WHERE tc.tenant = t.tenant AND tc.master_ticket_id = t.ticket_id) AS bundle_child_count'
    );

    if (needsBundleMaster) {
      dataQuery = scopedDb.tenantJoin(dataQuery, 'tickets as mt', 't.master_ticket_id', 'mt.ticket_id', { type: 'left' });
    }

    if (needsClients) {
      dataQuery = scopedDb.tenantJoin(dataQuery, 'clients as comp', 't.client_id', 'comp.client_id', { type: 'left' });
    }

    if (needsContacts) {
      dataQuery = scopedDb.tenantJoin(dataQuery, 'contacts as cont', 't.contact_name_id', 'cont.contact_name_id', { type: 'left' });
    }

    if (needsStatuses) {
      dataQuery = scopedDb.tenantJoin(dataQuery, 'statuses as stat', 't.status_id', 'stat.status_id', { type: 'left' });
    }

    if (needsPriorities) {
      dataQuery = scopedDb.tenantJoin(dataQuery, 'priorities as pri', 't.priority_id', 'pri.priority_id', { type: 'left' });
    }

    if (needsAssignedUser) {
      dataQuery = scopedDb.tenantJoin(dataQuery, 'users as assigned_user', 't.assigned_to', 'assigned_user.user_id', { type: 'left' });
    }

    // Order by the allowlisted term, then ticket_id desc so pages stay stable
    // across a tie (parity with applyTicketListSort on the web list).
    if (sortSpec.activity) {
      dataQuery = dataQuery.orderByRaw(`${latestActivity.sql} ${sortDirection}`, latestActivity.bindings);
    } else {
      dataQuery = dataQuery.orderBy(sortSpec.column!, sortDirection);
    }
    dataQuery = dataQuery.orderBy('t.ticket_id', 'desc');

    // Apply pagination
    const offset = (page - 1) * limit;
    dataQuery = dataQuery.limit(limit).offset(offset);

    // Select fields
    if (!selectedFields) {
      // Full payload (backward-compatible default)
      dataQuery = scopedDb.tenantJoin(dataQuery, 'categories as cat', 't.category_id', 'cat.category_id', { type: 'left' });
      dataQuery = scopedDb.tenantJoin(dataQuery, 'categories as subcat', 't.subcategory_id', 'subcat.category_id', { type: 'left' });
      dataQuery = scopedDb.tenantJoin(dataQuery, 'boards as board', 't.board_id', 'board.board_id', { type: 'left' });
      dataQuery = scopedDb.tenantJoin(dataQuery, 'users as entered_user', 't.entered_by', 'entered_user.user_id', { type: 'left' });
      dataQuery = dataQuery
        .select(
          't.*',
          'pri.itil_priority_level as itil_priority_level',
          'comp.client_name',
          'cont.full_name as contact_name',
          'stat.name as status_name',
          'stat.is_closed as status_is_closed',
          'pri.priority_name',
          'cat.category_name',
          'subcat.category_name as subcategory_name',
          'board.board_name as board_name',
          'mt.ticket_number as bundle_master_ticket_number',
          bundleChildCountSelect,
          knex.raw(`CASE 
            WHEN entered_user.first_name IS NOT NULL AND entered_user.last_name IS NOT NULL 
            THEN CONCAT(entered_user.first_name, ' ', entered_user.last_name) 
            ELSE NULL 
          END as entered_by_name`),
          knex.raw(`CASE 
            WHEN assigned_user.first_name IS NOT NULL AND assigned_user.last_name IS NOT NULL 
            THEN CONCAT(assigned_user.first_name, ' ', assigned_user.last_name) 
            ELSE NULL 
          END as assigned_to_name`),
          // Same expression the latest_activity_at sort orders by, so the
          // reported value is exactly the one the ordering used.
          knex.raw(`${latestActivity.sql} as latest_activity_at`, latestActivity.bindings),
        );
    } else {
      const selectParts: any[] = [];

      if (selectedFields.includes('ticket_id')) selectParts.push('t.ticket_id');
      if (selectedFields.includes('ticket_number')) selectParts.push('t.ticket_number');
      if (selectedFields.includes('title')) selectParts.push('t.title');
      if (selectedFields.includes('status_id')) selectParts.push('t.status_id');
      if (selectedFields.includes('client_name')) selectParts.push('comp.client_name');
      if (selectedFields.includes('contact_name')) selectParts.push('cont.full_name as contact_name');
      if (selectedFields.includes('status_name')) selectParts.push('stat.name as status_name');
      if (selectedFields.includes('status_is_closed')) selectParts.push('stat.is_closed as status_is_closed');
      if (selectedFields.includes('priority_name')) selectParts.push('pri.priority_name');
      if (selectedFields.includes('updated_at')) selectParts.push('t.updated_at');
      if (selectedFields.includes('entered_at')) selectParts.push('t.entered_at');
      if (selectedFields.includes('closed_at')) selectParts.push('t.closed_at');
      if (selectedFields.includes('master_ticket_id')) selectParts.push('t.master_ticket_id');
      // The requester's id keys the contact chip lookup (client_id already rides along below).
      if (selectedFields.includes('contact_tags')) selectParts.push('t.contact_name_id');
      if (selectedFields.includes('latest_activity_at')) {
        selectParts.push(knex.raw(`${latestActivity.sql} as latest_activity_at`, latestActivity.bindings));
      }
      if (needsBundleMaster) selectParts.push('mt.ticket_number as bundle_master_ticket_number');
      if (needsBundleChildCount) selectParts.push(bundleChildCountSelect);

      if (selectedFields.includes('assigned_to_name')) {
        selectParts.push(
          knex.raw(`CASE
            WHEN assigned_user.first_name IS NOT NULL AND assigned_user.last_name IS NOT NULL
            THEN CONCAT(assigned_user.first_name, ' ', assigned_user.last_name)
            ELSE NULL
          END as assigned_to_name`),
        );
      }

      // Authorization-aware pagination builds its record context from these
      // columns, so they ride along with any field selection.
      const authColumns = ['t.ticket_id', 't.status_id', 't.entered_by', 't.assigned_to', 't.client_id', 't.board_id', 't.assigned_team_id'];
      const plainSelects = new Set(selectParts.filter((p): p is string => typeof p === 'string'));
      for (const column of authColumns) {
        if (!plainSelects.has(column)) selectParts.push(column);
      }

      dataQuery = dataQuery.select(selectParts);
    }

    // Execute queries
    const [tickets, [{ count }]] = await Promise.all([
      dataQuery,
      countQuery.count('* as count')
    ]);

    // GREATEST() comes back as a Date; the list contract is an ISO string
    // (same normalization as mapTicketListItems on the web list).
    for (const ticket of tickets as Array<Record<string, unknown>>) {
      if (ticket.latest_activity_at instanceof Date) {
        ticket.latest_activity_at = ticket.latest_activity_at.toISOString();
      }
    }

    if (wants('tags')) {
      await this.attachTicketTags(knex, context.tenant, tickets as Array<Record<string, unknown>>);
    }
    if (wants('contact_tags') || wants('client_tags')) {
      await this.attachPartyDisplayTags(knex, context, tickets as Array<Record<string, unknown>>, {
        contact: wants('contact_tags'),
        client: wants('client_tags'),
      });
    }

    return {
      data: tickets as ITicket[],
      total: parseInt(count as string)
    };
  }

  /**
   * Chip tags for each ticket's requester (`contact_tags`) and client (`client_tags`): the entity's
   * tags restricted to the caller audience's display rules, in rule order. One query per entity
   * type for the whole page; a ticket without that party, or with no ruled tags, gets [].
   */
  private async attachPartyDisplayTags(
    knex: Knex,
    context: ServiceContext,
    tickets: Array<Record<string, unknown>>,
    which: { contact: boolean; client: boolean }
  ): Promise<void> {
    const idOf = (ticket: Record<string, unknown>, column: string): string | null =>
      typeof ticket[column] === 'string' ? (ticket[column] as string) : null;
    const refs: Array<{ taggedType: 'contact' | 'client'; ids: Array<string | null> }> = [];
    if (which.contact) refs.push({ taggedType: 'contact', ids: tickets.map((t) => idOf(t, 'contact_name_id')) });
    if (which.client) refs.push({ taggedType: 'client', ids: tickets.map((t) => idOf(t, 'client_id')) });

    const byKey = tickets.length > 0
      ? await loadDisplayTagsForEntities(knex, context.tenant, displayAudienceForUser(context.user), refs)
      : new Map();

    for (const ticket of tickets) {
      if (which.contact) {
        const id = idOf(ticket, 'contact_name_id');
        ticket.contact_tags = (id && byKey.get(displayTagKey('contact', id))) || [];
      }
      if (which.client) {
        const id = idOf(ticket, 'client_id');
        ticket.client_tags = (id && byKey.get(displayTagKey('client', id))) || [];
      }
    }
  }

  private async attachTicketTags(
    knex: Knex,
    tenant: string,
    tickets: Array<Record<string, unknown>>
  ): Promise<void> {
    const ticketIds = tickets
      .map((t) => t.ticket_id)
      .filter((id): id is string => typeof id === 'string');

    for (const ticket of tickets) {
      ticket.tags = [];
    }
    if (ticketIds.length === 0) return;

    const scopedDb = tenantDb(knex, tenant);
    const rowsQuery = tenantScopedTable(knex, 'tag_mappings as tm', tenant);
    scopedDb.tenantJoin(rowsQuery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
    const rows = await rowsQuery
      .where('tm.tagged_type', 'ticket')
      .whereIn('tm.tagged_id', ticketIds)
      .select(
        'tm.mapping_id as tag_id',
        'tm.tagged_id',
        'td.tag_text',
        'td.background_color',
        'td.text_color'
      )
      .orderBy('td.tag_text', 'asc');

    const byTicket = new Map<string, Array<Record<string, unknown>>>();
    for (const row of rows) {
      const list = byTicket.get(row.tagged_id) ?? [];
      list.push({
        tag_id: row.tag_id,
        tag_text: row.tag_text,
        background_color: row.background_color,
        text_color: row.text_color,
      });
      byTicket.set(row.tagged_id, list);
    }

    for (const ticket of tickets) {
      ticket.tags = byTicket.get(ticket.ticket_id as string) ?? [];
    }
  }

  private normalizeTicketListFields(fields?: string[]): string[] | null {
    if (!fields || fields.length === 0) return null;
    let requested = fields.map((f) => f.trim()).filter(Boolean);

    if (requested.includes('mobile_list')) {
      requested = [...TICKET_MOBILE_LIST_FIELDS];
    }

    const unknown = requested.filter((f) => !TICKET_LIST_FIELD_ALLOWLIST.has(f));
    if (unknown.length > 0) {
      throw new ValidationError(`Unknown fields requested: ${unknown.join(', ')}`);
    }

    return Array.from(new Set(requested));
  }

  /**
   * Get ticket by ID with all related data
   */
  async getById(id: string, context: ServiceContext): Promise<ITicket | null> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(id);

    const scopedDb = tenantDb(knex, context.tenant);
    const ticketQuery = tenantScopedTable(knex, 'tickets as t', context.tenant);
    const clientVisibility = await this.resolveClientTicketVisibility(context);
    if (clientVisibility) {
      this.applyClientTicketScope(ticketQuery, clientVisibility);
    }
    scopedDb.tenantJoin(ticketQuery, 'clients as comp', 't.client_id', 'comp.client_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'client_locations as cl', 't.client_id', 'cl.client_id', {
      type: 'left',
      on(join) {
        // The default branch is single-row by ux_client_locations_default_per_client;
        // the explicit location branch joins the tenant-qualified primary key.
        join.andOn(function() {
          this.on('t.location_id', '=', 'cl.location_id')
              .orOn(function() {
                this.onNull('t.location_id')
                    .andOn('cl.is_default', '=', knex.raw('true'));
              });
        });
      },
    });
    applyDefaultContactPhoneJoin(ticketQuery, knex, context.tenant);
    scopedDb.tenantJoin(ticketQuery, 'statuses as stat', 't.status_id', 'stat.status_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'priorities as pri', 't.priority_id', 'pri.priority_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'categories as cat', 't.category_id', 'cat.category_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'categories as subcat', 't.subcategory_id', 'subcat.category_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'users as assigned_user', 't.assigned_to', 'assigned_user.user_id', { type: 'left' });
    scopedDb.tenantJoin(ticketQuery, 'tickets as mt', 't.master_ticket_id', 'mt.ticket_id', { type: 'left' });
    const ticket = await ticketQuery
      .select(
        't.*',
        'pri.itil_priority_level as itil_priority_level',
        'mt.ticket_number as bundle_master_ticket_number',
        knex.raw(
          '(SELECT COUNT(*)::int FROM tickets tc WHERE tc.tenant = t.tenant AND tc.master_ticket_id = t.ticket_id) AS bundle_child_count'
        ),
        'comp.client_name',
        'cl.location_name as location_name',
        // One-line postal address for map links; the name alone is a poor geocoding query.
        knex.raw(`${locationAddressSql('cl')} as location_address`),
        'cl.email as client_email',
        'cl.phone as client_phone',
        'cont.full_name as contact_name',
        'cont.email as contact_email',
        'cpn_default.phone_number as contact_phone',
        'stat.name as status_name',
        'stat.is_closed as status_is_closed',
        'pri.priority_name',
        'cat.category_name',
        'subcat.category_name as subcategory_name',
        knex.raw(`CASE 
          WHEN assigned_user.first_name IS NOT NULL AND assigned_user.last_name IS NOT NULL 
          THEN CONCAT(assigned_user.first_name, ' ', assigned_user.last_name) 
          ELSE NULL 
        END as assigned_to_name`)
      )
      .where({ 't.ticket_id': id })
      .first();

    if (!ticket) {
      return null;
    }

    const [documents, contactAvatarUrl, clientLogoUrl] = await Promise.all([
      this.getTicketDocuments(id, context),
      ticket.contact_name_id ? getContactAvatarUrl(ticket.contact_name_id, context.tenant) : Promise.resolve(null),
      ticket.client_id ? getClientLogoUrl(ticket.client_id, context.tenant) : Promise.resolve(null),
      this.attachPartyDisplayTags(knex, context, [ticket], { contact: true, client: true }),
    ]);

    return {
      ...this.withDescriptionHtml(ticket as ITicketWithDetails),
      documents,
      contact_avatar_url: contactAvatarUrl,
      client_logo_url: clientLogoUrl,
    } as ITicketWithDetails;
  }

  async getTicketDocuments(ticketId: string, context: ServiceContext): Promise<IDocument[]> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    const scopedDb = tenantDb(knex, context.tenant);
    const documentQuery = tenantScopedTable(knex, 'documents as d', context.tenant);
    scopedDb.tenantJoin(documentQuery, 'document_associations as da', 'd.document_id', 'da.document_id');
    scopedDb.tenantJoin(documentQuery, 'users as u', 'd.created_by', 'u.user_id', { type: 'left' });
    scopedDb.tenantJoin(documentQuery, 'document_types as dt', 'd.type_id', 'dt.type_id', { type: 'left' });

    const clientVisibility = await this.resolveClientTicketVisibility(context);
    if (clientVisibility) {
      // Client-portal contacts only ever receive client-visible documents.
      documentQuery.where('d.is_client_visible', true);
    }

    const documents = await documentQuery
      .leftJoin('shared_document_types as sdt', 'd.shared_type_id', 'sdt.type_id')
      .where({
        'da.entity_id': ticketId,
        'da.entity_type': 'ticket'
      })
      .select(
        'd.*',
        'da.association_id',
        'da.created_at as association_created_at',
        knex.raw("CONCAT(u.first_name, ' ', u.last_name) as created_by_full_name"),
        knex.raw('COALESCE(dt.type_name, sdt.type_name) as type_name'),
        knex.raw('COALESCE(dt.icon, sdt.icon) as type_icon')
      )
      .orderBy('d.updated_at', 'desc');

    return filterReadableCommentAttachments(knex, context.tenant, audienceReader(context), documents) as Promise<IDocument[]>;
  }

  /**
   * List assets linked to a ticket (asset_associations -> assets).
   */
  async getTicketAssets(ticketId: string, context: ServiceContext): Promise<any[]> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    const scopedDb = tenantDb(knex, context.tenant);
    const assetQuery = tenantScopedTable(knex, 'asset_associations as aa', context.tenant);
    scopedDb.tenantJoin(assetQuery, 'assets as a', 'aa.asset_id', 'a.asset_id');
    scopedDb.tenantJoin(assetQuery, 'clients as c', 'a.client_id', 'c.client_id', { type: 'left' });
    const assets = await assetQuery
      .where({
        'aa.entity_id': ticketId,
        'aa.entity_type': 'ticket'
      })
      .select(
        'a.*',
        'c.client_name',
        'aa.relationship_type',
        'aa.notes as association_notes',
        'aa.created_at as linked_at'
      )
      .orderBy('aa.created_at', 'desc');

    return assets;
  }

  /**
   * Link an asset to a ticket by inserting an asset_associations row
   * (entity_type='ticket'). Same table getTicketAssets and the asset detail UI
   * read, so the link is visible from both sides.
   */
  async linkAsset(
    ticketId: string,
    data: { asset_id: string; relationship_type?: string; notes?: string },
    context: ServiceContext
  ): Promise<any> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    const ticket = await tenantScopedTable(knex, 'tickets', context.tenant)
      .where({ ticket_id: ticketId })
      .first();
    if (!ticket) {
      throw new NotFoundError('Ticket not found');
    }

    const asset = await tenantScopedTable(knex, 'assets', context.tenant)
      .where({ asset_id: data.asset_id })
      .first();
    if (!asset) {
      throw new NotFoundError('Asset not found');
    }

    const existing = await tenantScopedTable(knex, 'asset_associations', context.tenant)
      .where({
        asset_id: data.asset_id,
        entity_id: ticketId,
        entity_type: 'ticket'
      })
      .first();
    if (existing) {
      throw new ConflictError('Asset is already linked to this ticket');
    }

    const [created] = await tenantScopedTable(knex, 'asset_associations', context.tenant)
      .insert({
        tenant: context.tenant,
        asset_id: data.asset_id,
        entity_id: ticketId,
        entity_type: 'ticket',
        relationship_type: data.relationship_type || 'affected',
        notes: data.notes ?? null,
        created_by: context.userId,
        created_at: new Date().toISOString()
      })
      .returning('*');

    return created;
  }

  /**
   * Remove the asset_associations row linking an asset to a ticket.
   */
  async unlinkAsset(ticketId: string, assetId: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    const deleted = await tenantScopedTable(knex, 'asset_associations', context.tenant)
      .where({
        asset_id: assetId,
        entity_id: ticketId,
        entity_type: 'ticket'
      })
      .del();

    if (!deleted) {
      throw new NotFoundError('Asset-ticket association not found');
    }
  }

  /**
   * List a ticket's primary agent (tickets.assigned_to) and its additional
   * agents (ticket_resources).
   */
  async getTicketAgents(ticketId: string, context: ServiceContext): Promise<TicketAgentsResponse> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    return withTransaction(knex, async (trx) => {
      if (!context.user || !(await hasPermission(context.user, 'ticket', 'read', trx))) {
        throw new ForbiddenError('Permission denied: Cannot view ticket resources');
      }
      const authorization = this.ticketResourceAuthorization(context, trx);
      const resources = await getTicketResourcesCore(trx, context.tenant, ticketId, authorization);
      const ticket = await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: ticketId })
        .first();
      if (!ticket) {
        throw new NotFoundError('Ticket not found');
      }

      return this.buildTicketAgentsResponse(trx, context, ticket, resources);
    });
  }

  /**
   * Add an additional agent to a ticket. A ticket with no primary agent
   * promotes the user to primary instead, matching the UI behaviour.
   */
  async addTicketAgent(
    ticketId: string,
    data: AddTicketAgentData,
    context: ServiceContext
  ): Promise<TicketAgentsResponse> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);
    const notificationSuppression = resolveTicketNotificationSuppression(data);

    const { response, event } = await withTransaction(knex, async (trx) => {
      if (!context.user || !(await hasPermission(context.user, 'ticket', 'update', trx))) {
        throw new ForbiddenError('Permission denied: Cannot update ticket resources');
      }
      const authorization = this.ticketResourceAuthorization(context, trx);
      await authorization.authorizeTicket(ticketId, 'update');
      const agentUser = await tenantScopedTable(trx, 'users', context.tenant)
        .where({ user_id: data.user_id })
        .first();
      if (!agentUser) {
        throw new NotFoundError('User not found');
      }

      let added;
      try {
        added = await addTicketResourceCore(
          trx,
          context.tenant,
          context.userId,
          ticketId,
          data.user_id,
          data.role ?? 'support',
          authorization,
          notificationSuppression,
          'api',
        );
      } catch (error) {
        if (error instanceof TicketResourceError) {
          throw error.kind === 'conflict'
            ? new ConflictError('User is already an additional agent on this ticket')
            : new NotFoundError('Ticket not found');
        }
        throw error;
      }

      const ticket = await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: ticketId })
        .first();
      const resources = await getTicketResourcesCore(trx, context.tenant, ticketId, authorization);
      return {
        response: await this.buildTicketAgentsResponse(trx, context, ticket, resources),
        event: added.event,
      };
    });

    // Emit after the transaction commits so subscribers can see the data.
    await publishTicketResourceEvent(event);

    return response;
  }

  /** List a ticket's watchers (persistent copy-on-updates recipients). */
  async listWatchers(ticketId: string, context: ServiceContext): Promise<TicketWatcher[]> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);
    try {
      return await withTransaction(knex, (trx) =>
        TicketWatcherService.list(trx, context.tenant, ticketId));
    } catch (error) {
      throw this.mapTicketWatcherError(error);
    }
  }

  /** Idempotent add by contact_id, user_id or bare email. */
  async addWatcher(ticketId: string, data: AddTicketWatcherData, context: ServiceContext): Promise<TicketWatcher[]> {
    return this.writeWatchers(ticketId, data.silent, context, (trx) =>
      TicketWatcherService.add(trx, context.tenant, ticketId, {
        contact_id: data.contact_id,
        user_id: data.user_id,
        email: data.email,
        name: data.name,
        active: data.active,
        source: 'manual',
      }, context.userId));
  }

  async setWatcherActive(
    ticketId: string,
    data: UpdateTicketWatcherData,
    context: ServiceContext
  ): Promise<TicketWatcher[]> {
    return this.writeWatchers(ticketId, data.silent, context, (trx) =>
      TicketWatcherService.setActive(trx, context.tenant, ticketId, data.email, data.active, context.userId));
  }

  async removeWatcher(
    ticketId: string,
    email: string,
    silent: boolean | undefined,
    context: ServiceContext
  ): Promise<TicketWatcher[]> {
    return this.writeWatchers(ticketId, silent, context, (trx) =>
      TicketWatcherService.remove(trx, context.tenant, ticketId, email, context.userId));
  }

  /**
   * Watcher writes run in one transaction (ticket row lock, table write, mirror
   * sync). A real change publishes TICKET_UPDATED after commit, the same event
   * the UI watcher save produces; `silent` sets both suppression flags on that
   * event (the suppressContactNotifications / suppressInternalNotifications
   * mechanism) and is never stored.
   *
   * What the event does: it carries empty `changes`. The email subscriber's
   * accumulator skips updates with no changes, so no watcher/agent/contact email
   * is sent for the watch-list change itself; the internal-notification subscriber
   * still creates the generic 'ticket updated' in-app notification for assigned
   * agents and the client-portal contact unless `silent` suppresses it. The new
   * watcher is copied on later updates, not on this one.
   */
  private async writeWatchers(
    ticketId: string,
    silent: boolean | undefined,
    context: ServiceContext,
    write: (trx: Knex.Transaction) => Promise<TicketWatcherWriteResult>
  ): Promise<TicketWatcher[]> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    let result: TicketWatcherWriteResult;
    try {
      const subject = await resolveAuthorizationSubject(knex, {
        tenant: context.tenant,
        user: context.user ?? { user_id: context.userId },
        apiKeyId: context.apiKeyId,
      });
      const kernel = await getAuthorizationKernel();
      result = await withTransaction(knex, (trx) =>
        runAuthorizedTicketWatcherWrite({
          trx,
          tenant: context.tenant,
          ticketId,
          principal: { subject, kernel },
          write,
        }));
    } catch (error) {
      throw this.mapTicketWatcherError(error);
    }

    if (result.changed) {
      await this.safePublishEvent('TICKET_UPDATED', context, buildTicketUpdatedPayload({
        ticketId,
        updatedByUserId: context.userId,
        changes: {},
        suppressContactNotifications: silent === true,
        suppressInternalNotifications: silent === true,
      }));
    }
    return result.watchers;
  }

  private mapTicketWatcherError(error: unknown): unknown {
    if (error instanceof TicketWatcherPermissionError) {
      return new ForbiddenError(error.message);
    }
    if (error instanceof TicketWatcherTicketNotFoundError) {
      return new NotFoundError(error.message);
    }
    if (!(error instanceof TicketWatcherError)) {
      return error;
    }
    switch (error.kind) {
      case 'ticket_not_found':
      case 'watcher_not_found':
        return new NotFoundError(error.message);
      default:
        // Unknown / other-tenant contact or user, no email, malformed email.
        return new UnprocessableEntityError(error.message);
    }
  }

  /**
   * Remove an additional agent from a ticket by user id. The primary agent is
   * changed through the assignment endpoint, not here.
   */
  async removeTicketAgent(ticketId: string, userId: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    await withTransaction(knex, async (trx) => {
      if (!context.user || !(await hasPermission(context.user, 'ticket', 'update', trx))) {
        throw new ForbiddenError('Permission denied: Cannot update ticket resources');
      }
      const authorization = this.ticketResourceAuthorization(context, trx);
      await authorization.authorizeTicket(ticketId, 'update');
      const resource = await tenantScopedTable(trx, 'ticket_resources', context.tenant)
        .where({ ticket_id: ticketId, additional_user_id: userId })
        .first();
      if (!resource) {
        throw new NotFoundError('Additional agent not found on this ticket');
      }

      await removeTicketResourceCore(trx, context.tenant, context.userId, resource.assignment_id, authorization, 'api');
    });
  }

  /**
   * Assign a team to a ticket: sets assigned_team_id, resolves the primary
   * agent (existing one, else the team lead) and adds the team's active members
   * as additional agents.
   */
  async assignTeam(ticketId: string, data: AssignTicketTeamData, context: ServiceContext): Promise<ITicket> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);
    const notificationSuppression = resolveTicketNotificationSuppression(data);

    const { ticket, assignedTo } = await withTransaction(knex, async (trx) => {
      let resolvedAssignedTo: string;
      try {
        resolvedAssignedTo = await assignTeamToTicketCore(
          trx,
          context.tenant,
          context.userId,
          ticketId,
          data.team_id
        );
      } catch (error) {
        throw mapTicketTeamAssignmentError(error);
      }

      const updated = await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: ticketId })
        .first();

      return { ticket: updated as ITicket, assignedTo: resolvedAssignedTo };
    });

    await this.safePublishEvent('TICKET_ASSIGNED', context, buildTicketTeamAssignedPayload({
      ticketId,
      assignedToUserId: assignedTo,
      assignedByUserId: context.userId,
      teamId: data.team_id,
      ...notificationSuppression,
    }));

    return this.withDescriptionHtml(ticket);
  }

  /**
   * Clear a ticket's team assignment, optionally pruning the additional agents
   * the team assignment created.
   */
  async removeTeam(ticketId: string, data: RemoveTicketTeamData, context: ServiceContext): Promise<ITicket> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    const options: RemoveTeamFromTicketOptions = {
      mode: data.mode,
      keepUserIds: data.keep_user_ids,
    };

    return withTransaction(knex, async (trx) => {
      try {
        await removeTeamFromTicketCore(trx, context.tenant, context.userId, ticketId, options);
      } catch (error) {
        throw mapTicketTeamAssignmentError(error);
      }

      const updated = await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: ticketId })
        .first();

      return this.withDescriptionHtml(updated as ITicket);
    });
  }

  private async buildTicketAgentsResponse(
    trx: Knex.Transaction,
    context: ServiceContext,
    ticket: Record<string, any>,
    resources: Array<Record<string, any>>
  ): Promise<TicketAgentsResponse> {
    const userIds = Array.from(new Set<string>([
      ...(ticket.assigned_to ? [ticket.assigned_to as string] : []),
      ...resources.map((resource) => resource.additional_user_id as string).filter(Boolean),
    ]));

    const users = userIds.length
      ? await tenantScopedTable(trx, 'users', context.tenant)
        .whereIn('user_id', userIds)
        .select('user_id', 'first_name', 'last_name', 'email')
      : [];
    const usersById = new Map<string, any>(users.map((user: any) => [user.user_id, user]));

    const toAgent = (userId: string) => {
      const user = usersById.get(userId);
      return {
        user_id: userId,
        first_name: user?.first_name ?? null,
        last_name: user?.last_name ?? null,
        email: user?.email ?? null,
      };
    };

    return {
      ticket_id: ticket.ticket_id as string,
      primary_agent: ticket.assigned_to ? toAgent(ticket.assigned_to as string) : null,
      additional_agents: resources.map((resource) => ({
        ...toAgent(resource.additional_user_id as string),
        assignment_id: resource.assignment_id as string,
        role: resource.role ?? null,
        assigned_at: resource.assigned_at ?? null,
      })),
    };
  }

  async uploadTicketDocument(
    ticketId: string,
    file: File,
    context: ServiceContext,
    { commentAttachmentDraft = false, isClientVisible = false }: { commentAttachmentDraft?: boolean; isClientVisible?: boolean } = {},
  ): Promise<IDocument> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    const existingTicket = await tenantScopedTable(knex, 'tickets', context.tenant)
      .select('ticket_id')
      .where({ ticket_id: ticketId })
      .first();

    if (!existingTicket) {
      throw new NotFoundError('Ticket not found');
    }

    if (!file) {
      throw new ValidationError('File is required', [
        { path: ['file'], message: 'file is required' },
      ]);
    }

    if (commentAttachmentDraft && !await canWriteAttachmentTicket(knex, context.tenant, context.userId, ticketId)) throw new NotFoundError('Ticket not found');

    // Validation, storage, the transaction, rollback cleanup, previews and events all
    // live in the shared upload core; the draft branch is a ticket-adapter option.
    return attachDocument({
      knex,
      tenant: context.tenant,
      actorUserId: context.userId,
      viaPrincipalUserId: context.viaPrincipalUserId,
      target: { entityType: 'ticket', entityId: ticketId },
      file: {
        fileName: file.name,
        mimeType: file.type || 'application/octet-stream',
        // The part is streamed into the ingest; no whole-file copy of it.
        body: Readable.fromWeb(file.stream() as unknown as NodeReadableStream<Uint8Array>),
      },
      source: 'multipart',
      options: { commentAttachmentDraft, isClientVisible },
      permissionContext: context,
      loadDocument: (documentId) => this.getDocumentById(documentId, context),
    });
  }

  async downloadTicketDocument(
    ticketId: string,
    documentId: string,
    context: ServiceContext
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string }> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    // Verify the document belongs to this ticket and tenant
    const scopedDb = tenantDb(knex, context.tenant);
    const docQuery = tenantScopedTable(knex, 'documents as d', context.tenant);
    scopedDb.tenantJoin(docQuery, 'document_associations as da', 'd.document_id', 'da.document_id');

    const clientVisibility = await this.resolveClientTicketVisibility(context);
    if (clientVisibility) {
      // A client-portal context may only download client-visible documents.
      docQuery.where('d.is_client_visible', true);
    }

    const doc = await docQuery
      .where({
        'da.entity_id': ticketId,
        'da.entity_type': 'ticket',
        'd.document_id': documentId,
      })
      .select('d.file_id', 'd.document_name', 'd.mime_type')
      .first();

    if (!doc || !doc.file_id || !await canReadCommentAttachment(knex, context.tenant, audienceReader(context), documentId)) {
      throw new NotFoundError('Document not found');
    }

    const result = await StorageService.downloadFile(doc.file_id);
    return {
      buffer: result.buffer,
      fileName: doc.document_name || result.metadata.original_name,
      mimeType: doc.mime_type || result.metadata.mime_type,
    };
  }

  /**
   * Serve the cached thumbnail (200x200) or preview (800x600) image for a
   * ticket document. Images and PDFs uploaded before previews existed get
   * their previews generated on first request and persisted.
   */
  async downloadTicketDocumentVariant(
    ticketId: string,
    documentId: string,
    variant: TicketDocumentVariant,
    context: ServiceContext
  ): Promise<{ buffer: Buffer; fileId: string; mimeType: string | null }> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    const scopedDb = tenantDb(knex, context.tenant);
    const docQuery = tenantScopedTable(knex, 'documents as d', context.tenant);
    scopedDb.tenantJoin(docQuery, 'document_associations as da', 'd.document_id', 'da.document_id');

    const clientVisibility = await this.resolveClientTicketVisibility(context);
    if (clientVisibility) {
      docQuery.where('d.is_client_visible', true);
    }

    const doc = await docQuery
      .where({
        'da.entity_id': ticketId,
        'da.entity_type': 'ticket',
        'd.document_id': documentId,
      })
      .select('d.*')
      .first() as IDocument | undefined;

    if (!doc || !doc.file_id || !await canReadCommentAttachment(knex, context.tenant, audienceReader(context), documentId)) {
      throw new NotFoundError('Document not found');
    }

    const column = variant === 'thumbnail' ? 'thumbnail_file_id' : 'preview_file_id';
    let fileId = doc[column] ?? null;

    if (!fileId && !doc.preview_generated_at && isPreviewableMime(doc.mime_type)) {
      // Lazy backfill for documents that predate previews: inline because this response needs the
      // image. Reads from storage; the request never holds the original in memory.
      try {
        const generated = await generatePreviewsForDocument(doc.document_id);
        fileId = generated[column] ?? null;
      } catch (error) {
        console.error(`[TicketService] Preview backfill failed for document ${doc.document_id}:`, error);
      }
    }

    if (!fileId) {
      throw new NotFoundError(`Document ${variant} not available`);
    }

    const result = await StorageService.downloadFile(fileId);
    return {
      buffer: result.buffer,
      fileId,
      mimeType: result.metadata.mime_type ?? null,
    };
  }

  async deleteTicketDocument(
    ticketId: string,
    documentId: string,
    context: ServiceContext
  ): Promise<void> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    const scopedDb = tenantDb(knex, context.tenant);
    const docQuery = tenantScopedTable(knex, 'documents as d', context.tenant);
    scopedDb.tenantJoin(docQuery, 'document_associations as da', 'd.document_id', 'da.document_id');
    const doc = await docQuery
      .where({
        'da.entity_id': ticketId,
        'da.entity_type': 'ticket',
        'd.document_id': documentId,
      })
      .select('d.document_id', 'd.file_id', 'da.association_id')
      .first();

    if (!doc) {
      throw new NotFoundError('Document not found');
    }

    await withTransaction(knex, async (trx) => {
      await tenantScopedTable(trx, 'document_associations', context.tenant)
        .where({ association_id: doc.association_id })
        .del();

      // Only delete the document itself if no other associations remain
      const remaining = await tenantScopedTable(trx, 'document_associations', context.tenant)
        .where({ document_id: documentId })
        .count('* as count')
        .first();

      if (!remaining || Number(remaining.count) === 0) {
        await tenantScopedTable(trx, 'documents', context.tenant)
          .where({ document_id: documentId })
          .del();
      }

      await writeTicketActivity(trx, {
        tenant: context.tenant,
        ticketId,
        eventType: TICKET_ACTIVITY_EVENT.DOCUMENT_REMOVED,
        entityType: TICKET_ACTIVITY_ENTITY.DOCUMENT,
        entityId: documentId,
        actor: {
          actorType: TICKET_ACTIVITY_ACTOR.USER,
          userId: context.userId, viaPrincipalUserId: context.viaPrincipalUserId ?? null,
        },
        source: TICKET_ACTIVITY_SOURCE.API,
        details: {
          association_id: doc.association_id,
        },
      });
    });
  }

  async getTicketMaterials(ticketId: string, context: ServiceContext): Promise<ITicketMaterial[]> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    // Same core read path as the MSP UI: joins the product, contract_name and the delivered
    // asset's ownership, and adds is_serialized / quantity_locked.
    const rows = await listMaterials(knex, context.tenant, 'ticket', ticketId);
    // Catalog unit cost is not part of the REST shape (also covers the POST response, which reloads through here).
    // rate is bigint; the pg driver can hand it back as a string, and the documented REST shape is a number.
    // LEVERAGE: pattern rest-material-cost-strip — same strip + rate coercion as ProjectService.getProjectMaterials; a shared REST projection of listMaterials rows would own it.
    return rows.map(({ catalog_unit_cost: _cost, catalog_cost_currency: _costCurrency, ...material }: any) =>
      ({ ...material, rate: Number(material.rate) })) as ITicketMaterial[];
  }

  async addTicketMaterial(
    ticketId: string,
    data: CreateTicketMaterialData,
    context: ServiceContext,
  ): Promise<ITicketMaterial> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    // Delegates to the canonical materials service (F048/F051) so the API path has
    // full parity with the MSP UI: stock consumption for tracked products, serialized
    // unit delivery + asset creation, and the negative-stock guard.
    let created: { ticket_material_id?: string };
    try {
      created = (await addMaterial(
        knex,
        context.tenant,
        {
          parent_type: 'ticket',
          parent_id: ticketId,
          service_id: data.service_id,
          quantity: data.quantity,
          rate: data.rate,
          currency_code: data.currency_code,
          description: data.description ?? null,
          unit_id: data.unit_id ?? null,
          // Omitted billing_mode lets the core default to 'billable'; the core owns the rules.
          billing_mode: data.billing_mode,
          contract_id: data.contract_id ?? null,
          asset_ownership: data.asset_ownership ?? null,
        },
        context.userId ?? null,
      )) as { ticket_material_id?: string };
    } catch (error) {
      const name = (error as Error)?.name;
      if (error instanceof MaterialValidationError || name === 'MaterialValidationError') {
        const e = error as MaterialValidationError;
        if (e.path === 'ticket_id') {
          throw new NotFoundError('Ticket not found');
        }
        throw new ValidationError('Validation failed', [
          { path: [e.path], message: e.message },
        ]);
      }
      // B1: the REST path never passes allow_reserved_override — that is an interactive
      // confirm — so stock reserved or held for sales orders is a clean refusal here.
      if (error instanceof InsufficientStockError || name === 'InsufficientStockError') {
        throw new ValidationError('Validation failed', [
          { path: ['quantity'], message: (error as Error).message },
        ]);
      }
      throw error;
    }

    const material = await this.getTicketMaterialById(
      ticketId,
      created.ticket_material_id as string,
      context,
    );

    if (!material) {
      throw new Error('Created material could not be loaded');
    }

    return material;
  }

  private async getDocumentById(documentId: string, context: ServiceContext): Promise<IDocument | null> {
    const { knex } = await this.getKnex();

    const scopedDb = tenantDb(knex, context.tenant);
    const documentQuery = tenantScopedTable(knex, 'documents as d', context.tenant);
    scopedDb.tenantJoin(documentQuery, 'users as u', 'd.created_by', 'u.user_id', { type: 'left' });
    scopedDb.tenantJoin(documentQuery, 'document_types as dt', 'd.type_id', 'dt.type_id', { type: 'left' });
    const document = await documentQuery
      .leftJoin('shared_document_types as sdt', 'd.shared_type_id', 'sdt.type_id')
      .where({
        'd.document_id': documentId,
      })
      .select(
        'd.*',
        knex.raw("CONCAT(u.first_name, ' ', u.last_name) as created_by_full_name"),
        knex.raw('COALESCE(dt.type_name, sdt.type_name) as type_name'),
        knex.raw('COALESCE(dt.icon, sdt.icon) as type_icon')
      )
      .first();

    return (document as IDocument | undefined) ?? null;
  }

  private async getTicketMaterialById(
    ticketId: string,
    ticketMaterialId: string,
    context: ServiceContext,
  ): Promise<ITicketMaterial | null> {
    const materials = await this.getTicketMaterials(ticketId, context);
    return materials.find((material) => material.ticket_material_id === ticketMaterialId) ?? null;
  }

  private assertValidTicketId(id: string): void {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(id)) {
      throw new ValidationError('Invalid ticket ID format');
    }
  }

  /**
   * Every named asset must exist in this tenant. Called inside the create
   * transaction so an unknown id rolls the ticket back instead of leaving one
   * with a missing device.
   */
  private async assertAssetsBelongToTenant(
    assetIds: string[],
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    if (assetIds.length === 0) return;
    const found = await tenantScopedTable(trx, 'assets', context.tenant)
      .whereIn('asset_id', assetIds)
      .pluck('asset_id');
    const known = new Set(found as string[]);
    const missing = assetIds.filter((assetId) => !known.has(assetId));
    if (missing.length > 0) {
      throw new ValidationError('Validation failed', missing.map((assetId) => ({
        path: ['asset_ids'],
        message: `asset_id ${assetId} was not found`,
      })));
    }
  }

  /**
   * Create new ticket
    // Override for BaseService compatibility  
    async create(data: Partial<ITicket>, context: ServiceContext): Promise<ITicket>;
    async create(data: CreateTicketData, context: ServiceContext): Promise<ITicket>;
    async create(data: CreateTicketData | Partial<ITicket>, context: ServiceContext): Promise<ITicket> {
      // Ensure we have required fields for CreateTicketData
      if (!data.client_id || !data.title || !data.board_id || !data.status_id || !data.priority_id) {
        throw new ValidationError('Required ticket fields missing: client_id, title, board_id, status_id, priority_id');
      }
      return this.createTicket(data as CreateTicketData, context);
    }
  
    private async createTicket(data: CreateTicketData, context: ServiceContext): Promise<ITicket> {
   */
    // Override for BaseService compatibility  
    async create(data: Partial<ITicket>, context: ServiceContext): Promise<ITicket>;
    async create(data: CreateTicketData, context: ServiceContext): Promise<ITicket>;
    async create(data: CreateTicketData | Partial<ITicket>, context: ServiceContext): Promise<ITicket> {
      // Ensure we have required fields for CreateTicketData
      if (!data.client_id || !data.title || !data.board_id || !data.status_id || !data.priority_id) {
        throw new ValidationError('Required ticket fields missing: client_id, title, board_id, status_id, priority_id');
      }
      return this.createTicket(data as CreateTicketData, context);
    }
  
    private async createTicket(data: CreateTicketData, context: ServiceContext): Promise<ITicket> {
      // Supplying entered_at marks the ticket as a historical import: it is created
      // silently (no TICKET_CREATED, no SLA, no notifications/webhooks/workflows).
      const isHistorical = data.entered_at !== undefined;
      if (isHistorical && context.user?.user_type !== 'internal') {
        throw new ForbiddenError('Only MSP users can import historical tickets (entered_at)');
      }

      const { knex } = await this.getKnex();

      // Request options, never `tickets` columns: the explicit CreateTicketInput
      // mapping below keeps them out of the insert.
      const { suppressContactNotifications, suppressInternalNotifications } =
        resolveTicketNotificationSuppression(data);

      if (isHistorical) {
        await validateHistoricalTimestampWrite('entered_at', data.entered_at, 'create', context, knex);
      }

      const { fullTicket, externalLinks } = await withTransaction(knex, async (trx) => {
        // Same create gate as the MSP ticket actions: the candidate ticket must be one the caller's scope includes.
        await assertTicketCreateAllowed(trx, context.tenant, subjectFromServiceContext(context), data);

        // Validate status belongs to the specified board before proceeding
        const statusBelongsToBoard = await TicketModel.validateStatusBelongsToBoard(
          data.status_id,
          data.board_id,
          context.tenant,
          trx
        );
        if (!statusBelongsToBoard.valid) {
          throw new ValidationError('Validation failed', [
            { path: ['status_id'], message: `status_id ${data.status_id} does not belong to board_id ${data.board_id}` }
          ]);
        }

        if (isHistorical && data.closed_by) {
          await assertClosedByIsTenantUser(trx, context.tenant, data.closed_by);
        }
        const priorityProblem = await findPriorityBoardTypeProblem(trx, context.tenant, data.board_id, data.priority_id);
        if (priorityProblem) {
          throw new ValidationError('Validation failed', [{ path: ['priority_id'], message: priorityProblem.message }]);
        }
        // Devices named on the create request. Validated before the insert so a
        // bad asset id rolls back with no ticket written at all.
        const assetIds = dedupeTicketAssetIds(data.asset_ids);
        await this.assertAssetsBelongToTenant(assetIds, context, trx);

        // The first named device lends its billing profile, exactly like the
        // from-asset dialog and the web create (one shared rule, so the phone
        // and the API cannot disagree).
        const billingProfileSourceAssetId = assetIdForBillingProfileInheritance(assetIds);
        const inheritedBillingProfileId = billingProfileSourceAssetId
          ? await resolveAssetBillingProfileIdForClient(trx, context.tenant, billingProfileSourceAssetId, data.client_id)
          : null;

        // Convert API data format to TicketModel input format
        const createTicketInput: CreateTicketInput = {
          title: data.title,
          url: data.url,
          board_id: data.board_id,
          client_id: data.client_id,
          location_id: data.location_id,
          billing_profile_id: inheritedBillingProfileId ?? undefined,
          contact_id: data.contact_name_id, // Maps to contact_name_id in database
          status_id: data.status_id,
          category_id: data.category_id,
          subcategory_id: data.subcategory_id,
          entered_by: context.userId,
          assigned_to: data.assigned_to,
          assigned_team_id: data.assigned_team_id,
          priority_id: data.priority_id,
          severity_id: data.severity_id,
          urgency_id: data.urgency_id,
          impact_id: data.impact_id,
          attributes: data.attributes,
          source: isHistorical ? 'api_import' : 'api',
          ticket_origin: TICKET_ORIGINS.API,
          ...(isHistorical
            ? {
                historical: {
                  entered_at: data.entered_at as string,
                  closed_at: data.closed_at,
                  closed_by: data.closed_at ? (data.closed_by ?? context.userId) : undefined,
                },
              }
            : {}),
        };

        // Publish after the transaction commits so notification subscribers can
        // read the newly-created ticket on their own connections.
        const analyticsTracker = new ServerAnalyticsTracker();

        await assertActorMayAssign(trx, context.tenant, context.userId, [createTicketInput.assigned_to]);

        // Use shared TicketModel with retry logic and analytics
        const ticketResult = await TicketModel.createTicketWithRetry(
          createTicketInput,
          context.tenant,
          trx,
          {}, // validation options
          isHistorical
            ? silentTicketCreation('API historical ticket import')
            : ticketCreatedPublishedByCaller('TicketService publishes TICKET_CREATED after the transaction commits'),
          analyticsTracker,
          context.userId,
          3 // max retries
        ).catch(throwTicketModelCreateApiError);

        // Handle tags if provided (API service specific functionality)
        if (data.tags && data.tags.length > 0) {
          await this.handleTags(ticketResult.ticket_id, data.tags, context, trx);
        }

        // Link the named devices in the same transaction as the insert, into the
        // same asset_associations table the from-asset path and
        // POST /tickets/{id}/assets write.
        if (assetIds.length > 0) {
          const linkedAt = new Date().toISOString();
          await tenantScopedTable(trx, 'asset_associations', context.tenant).insert(
            assetIds.map((assetId) => ({
              tenant: context.tenant,
              asset_id: assetId,
              entity_id: ticketResult.ticket_id,
              entity_type: 'ticket',
              relationship_type: 'affected',
              created_by: context.userId,
              created_at: linkedAt,
            }))
          );
        }

        // Persist ticket-level external links in the same transaction so a bot's
        // create-with-links is atomic. Any invalid link — a second origin, a
        // duplicate external record, or an unusable destination — throws and
        // rolls back the whole ticket create.
        const externalLinks = await persistExternalLinksForCreate(
          trx,
          context.tenant,
          ticketResult.ticket_id,
          data.external_links ?? null,
          context.userId ? { type: 'user', userId: context.userId } : { type: 'system' },
        );

        await stampViaPrincipalRow(trx, context, 'tickets', { ticket_id: ticketResult.ticket_id }, 'entered_via_principal_id');

        // Get the full ticket data for return
        const fullTicket = await tenantScopedTable(trx, 'tickets', context.tenant)
          .where({ ticket_id: ticketResult.ticket_id })
          .first();

        if (!fullTicket) {
          throw new Error('Created ticket could not be reloaded after insert.');
        }

        // Add tags to returned object if provided (temporary until proper tag system)
        if (data.tags && data.tags.length > 0) {
          (fullTicket as any).tags = data.tags;
        }

        // Activity-timeline row for REST API ticket creation.
        await writeTicketActivity(trx, {
          tenant: context.tenant,
          ticketId: ticketResult.ticket_id,
          eventType: TICKET_ACTIVITY_EVENT.CREATED,
          entityType: TICKET_ACTIVITY_ENTITY.TICKET,
          entityId: ticketResult.ticket_id,
          actor: {
            actorType: TICKET_ACTIVITY_ACTOR.API,
            userId: context.userId,
            viaPrincipalUserId: context.viaPrincipalUserId ?? null,
          },
          source: TICKET_ACTIVITY_SOURCE.API,
          // A historical ticket's timeline starts when it was originally opened.
          ...(isHistorical ? { occurredAt: fullTicket.entered_at as string | Date } : {}),
          details: {
            title: fullTicket.title,
            board_id: fullTicket.board_id,
            status_id: fullTicket.status_id,
            priority_id: fullTicket.priority_id,
            assigned_to: fullTicket.assigned_to,
            client_id: fullTicket.client_id,
            ticket_origin: TICKET_ORIGINS.API,
            ...(isHistorical ? { historical_import: true } : {}),
            // Same annotation used for notification-suppressed live creations.
            ...(suppressContactNotifications
              ? { notification_suppression: {
                    suppress_contact_notifications: true,
                    suppress_internal_notifications: suppressInternalNotifications,
                  } }
              : {}),
          },
        });

        // A ticket imported already closed never passes through the close-rule
        // gates; record the bypass on boards that have gates enabled.
        // LEVERAGE: pattern historical-import-close-bypass-activity — same "imported closed => audit CLOSE_RULES_BYPASSED" as the CSV import (ticketImportActions.ts)
        if (isHistorical && fullTicket.is_closed) {
          await auditCloseRulesBypassIfGated(
            trx,
            context.tenant,
            ticketResult.ticket_id,
            fullTicket.board_id,
            'api_import',
            { actorType: TICKET_ACTIVITY_ACTOR.API, userId: context.userId },
            TICKET_ACTIVITY_SOURCE.API,
          );
        }

        return { fullTicket, externalLinks };
      });

      // Historical imports are silent: no TICKET_CREATED (SLA, notifications,
      // webhooks, workflows). Live creations retain notification suppression.
      if (!isHistorical) {
        await this.safePublishEvent('TICKET_CREATED', context, buildApiTicketCreatedPayload({
          ticketId: fullTicket.ticket_id,
          userId: context.userId,
          createdAt: fullTicket.entered_at
            ? new Date(fullTicket.entered_at as unknown as string).toISOString()
            : new Date().toISOString(),
          boardId: fullTicket.board_id,
          priorityId: fullTicket.priority_id,
          clientId: fullTicket.client_id,
          dueDate: fullTicket.due_date ?? null,
          ticketOrigin: fullTicket.ticket_origin,
          externalLinks,
          suppressContactNotifications,
          suppressInternalNotifications,
        }));
      }

      // Post-commit: announce each inline ticket link so subscribers see the
      // same events as links added through the dedicated endpoint. Publishing
      // here (not inside the transaction) means a rollback emits nothing.
      for (const link of externalLinks) {
        await publishExternalLinkEvent('TICKET_EXTERNAL_LINK_ADDED', context.tenant, link, context.userId ?? null);
      }

      return fullTicket;
    }


  /**
   * Update ticket
   *
   * `options.honorSuppliedClosure` is the status endpoint's opt-in (plan D4): only
   * then does a caller-supplied closed_at / closed_by replace now / context.userId
   * on an open -> closed crossing. Generic update always derives closure.
   */
  async update(id: string, data: UpdateTicketData, context: ServiceContext, options: UpdateTicketOptions = {}): Promise<ITicket> {
    const { knex } = await this.getKnex();
    const enteredAt = data.entered_at === undefined ? undefined
      : await validateHistoricalTimestampWrite('entered_at', data.entered_at, 'update', context, knex);

    return withTransaction(knex, async (trx) => {
      // Get current ticket for event comparison
      // An update that carries `attributes` re-writes the stored watch_list mirror, so it
      // takes the same row lock as watcher writes (TicketWatcherService).
      const currentTicketQuery = tenantScopedTable(trx, 'tickets', context.tenant).where({ ticket_id: id });
      // A caller-supplied authorization hook also needs the lock, so the decision is made
      // against the exact row the write will modify.
      if ((data as any).attributes !== undefined || options.authorize) {
        currentTicketQuery.forUpdate();
      }
      const currentTicket = await currentTicketQuery.first();

      if (!currentTicket) {
        throw new NotFoundError('Ticket not found');
      }

      // Authorize against the locked row, before any write (including assigned_to /
      // ticket_resources). A throw here rolls the transaction back untouched.
      if (options.authorize) {
        await options.authorize(currentTicket as Record<string, any>, trx);
      }
      // A subject scoped to a client and boards (a co-managed seat technician) must also be allowed where this
      // write would leave the ticket; the hook above judges the stored row only.
      await assertTicketUpdateAllowed(trx, context.tenant, subjectFromServiceContext(context), currentTicket as any, data as any);

      if (enteredAt !== undefined) {
        // Preserve the chronology enforced when historical comments and closes are created.
        const firstComment = await tenantScopedTable(trx, 'comments', context.tenant)
          .where({ ticket_id: id }).orderBy('created_at', 'asc').first('created_at');
        const enteredTime = Date.parse(enteredAt);
        if ((currentTicket.closed_at && enteredTime > new Date(currentTicket.closed_at).getTime())
          || (firstComment && enteredTime > new Date(firstComment.created_at).getTime())) {
          throw new ValidationError('Validation failed', [
            { path: ['entered_at'], message: 'entered_at must not be after the ticket closure or its earliest comment' },
          ]);
        }
      }

      // Remove undefined values from data object
      const teamWasSupplied = data.assigned_team_id !== undefined;
      const nextTeamId = data.assigned_team_id ?? null;
      const cleanedData = { ...data };
      delete cleanedData.assigned_team_id;
      Object.keys(cleanedData).forEach(key => {
        if ((cleanedData as any)[key] === undefined) {
          delete (cleanedData as any)[key];
        }
      });

      // Close-rule override flags are request options, not ticket columns.
      const overrideCloseRules = (cleanedData as any).override_close_rules === true;
      const overrideCloseRulesReason = (cleanedData as any).override_close_rules_reason ?? null;
      const { suppressContactNotifications, suppressInternalNotifications } =
        resolveTicketNotificationSuppression(cleanedData as TicketNotificationSuppressionInput);
      delete (cleanedData as any).override_close_rules;
      delete (cleanedData as any).override_close_rules_reason;
      delete (cleanedData as any).suppressContactNotifications;
      delete (cleanedData as any).suppressInternalNotifications;
      // Create-only field: never a `tickets` column, so it must not reach the
      // UPDATE statement. Inline links are written by the create paths only.
      delete (cleanedData as any).external_links;
      // `attributes.watch_list` is a derived mirror of `ticket_watchers`, written only
      // by TicketWatcherService. A generic update ignores whatever it sends for that
      // key and keeps the stored mirror (use /tickets/{id}/watchers instead).
      if ((cleanedData as any).attributes !== undefined) {
        (cleanedData as any).attributes = preserveStoredWatchList(
          (currentTicket as any).attributes,
          (cleanedData as any).attributes
        );
      }

      // A bundled child's workflow fields are locked only while its master is
      // in sync_updates mode (the master pushes status, assignment and priority
      // down, so a direct write would be overwritten or contradict it). A
      // link_only child manages its own workflow fields. Same rule as the
      // in-app update action: bundleWorkflowLock.
      const masterSettings = currentTicket.master_ticket_id
        ? await tenantScopedTable(trx, 'ticket_bundle_settings', context.tenant)
            .where({ master_ticket_id: currentTicket.master_ticket_id })
            .first()
        : null;
      if (isChildWorkflowLocked({ isBundledChild: Boolean(currentTicket.master_ticket_id), masterSettings })) {
        const attempted = BUNDLE_CHILD_LOCKED_FIELDS.filter(
          (field) => ((cleanedData as Record<string, unknown>)[field] !== undefined
            && (cleanedData as Record<string, unknown>)[field] !== (currentTicket as Record<string, unknown>)[field])
            // A successful team assignment fills a missing principal with its lead.
            || (field === 'assigned_to' && Boolean(nextTeamId) && !currentTicket.assigned_to)
        );
        if (attempted.length > 0) {
          throw new ValidationError('Validation failed', attempted.map((field) => ({
            path: [field],
            message: `This ticket is bundled; workflow fields are locked (${attempted.join(', ')}). Update the master ticket instead.`,
          })));
        }
      }

      // Sync-mode bundle propagation choice: a request option, not a column.
      const propagateToChildren =
        typeof (cleanedData as any).propagateToChildren === 'boolean'
          ? ((cleanedData as any).propagateToChildren as boolean)
          : undefined;
      delete (cleanedData as any).propagateToChildren;

      const isBoardChange =
        cleanedData.board_id !== undefined &&
        cleanedData.board_id !== currentTicket.board_id;

      if (isBoardChange && !cleanedData.status_id) {
        throw new ValidationError('Validation failed', [
          { path: ['status_id'], message: 'Changing the board requires selecting a status for the destination board' }
        ]);
      }

      // R2/R4/R5/R6 through the one shared rule: the priority's family must fit the board, Impact
      // and Urgency decide it on an ITIL board (and a direct priority change clears them, D5), and
      // the category must be the board's own — another ITIL board's copy of a standard category is
      // translated to this board's. Checked only where this patch touches those fields or the
      // board, so an unrelated API edit still saves on a ticket that already breaks a rule (D3).
      const fieldProblems = await prepareTicketFieldPatch(
        trx,
        context.tenant,
        currentTicket,
        cleanedData as Record<string, unknown>,
      );
      if (fieldProblems.length > 0) {
        throw new ValidationError(
          'Validation failed',
          fieldProblems.map((problem) => ({ path: [problem.field], message: problem.message })),
        );
      }

      if (cleanedData.status_id && cleanedData.status_id !== currentTicket.status_id) {
        const effectiveBoardId = cleanedData.board_id ?? currentTicket.board_id;
        const statusResult = effectiveBoardId
          ? await TicketModel.validateStatusBelongsToBoard(
            cleanedData.status_id,
            effectiveBoardId,
            context.tenant,
            trx
          )
          : {
            valid: false,
            error: 'Invalid status: board_id is required when selecting a ticket status'
          };

        if (!statusResult.valid) {
          throw new ValidationError('Validation failed', [
            { path: ['status_id'], message: statusResult.error || 'Status not found' }
          ]);
        }
      }
      
      const statusChanged =
        !!cleanedData.status_id && cleanedData.status_id !== currentTicket.status_id;

      // Resolve the old/new status rows once, up front. The statuses table is
      // not mutated by this method, so hoisting these reads above the write is
      // safe; it lets the denormalized close fields be folded into the same
      // UPDATE that produces the returned row. Mirrors the "keep is_closed in
      // sync" handling in updateTicketWithCache / ticketBundleUtils.
      const nextStatus = statusChanged
        ? await tenantScopedTable(trx, 'statuses', context.tenant)
          .where({ status_id: cleanedData.status_id })
          .first()
        : null;
      const previousStatus = statusChanged
        ? await tenantScopedTable(trx, 'statuses', context.tenant)
          .where({ status_id: currentTicket.status_id })
          .first()
        : null;

      // Preflight sync-mode bundle propagation BEFORE writing the master row:
      // locks affected children in deterministic ticket_id order, authorizes
      // ticket:update on the complete planned write set, and requires an
      // explicit propagation choice before a boundary-crossing status write.
      // Nothing is written and no publications queue when we bail here.
      const authorizeBundleChildren = this.resolveBundlePropagationAuthorizer(context, options, trx);
      const projectPreviewChildren = (preview: {
        affectedChildren: BundlePropagationChild[];
        unaffectedChildren: BundlePropagationUnaffectedChild[];
      }) => this.projectBundleConfirmationPreviewChildren(trx, context, preview);

      let preflightPlanMode: 'link_only' | 'sync_updates' | undefined;
      if (typeof planBundlePropagation === 'function') {
        const preflightPlan = await planBundlePropagation(
          trx,
          context.tenant,
          id,
          cleanedData as Record<string, unknown>,
          currentTicket.status_id,
          { lock: true }
        );
        preflightPlanMode = preflightPlan.mode;
        if (preflightPlan.mode === 'sync_updates') {
          if (preflightPlan.crossesBoundary === null) {
            if (preflightPlan.writeSet.length > 0 && authorizeBundleChildren) {
              await authorizeBundleChildren(preflightPlan.writeSet);
            }
          } else if (preflightPlan.writeSet.length > 0) {
            if (propagateToChildren !== false && authorizeBundleChildren) {
              await authorizeBundleChildren(preflightPlan.writeSet);
            }
            if (propagateToChildren === undefined) {
              const projected = await projectPreviewChildren({
                affectedChildren: preflightPlan.writeSet.map((child) => ({
                  ticket_id: child.ticket_id,
                  ticket_number: child.ticket_number,
                  title: child.title,
                  is_closed: child.is_closed,
                })),
                unaffectedChildren: preflightPlan.unaffectedChildren,
              });
              throw new BundlePropagationConfirmationRequiredError({
                mode: preflightPlan.mode,
                masterTicketId: id,
                newStatusId: preflightPlan.nextStatusId as string,
                crossesBoundary: preflightPlan.crossesBoundary,
                affectedChildren: projected.affectedChildren,
                unaffectedChildren: projected.unaffectedChildren,
              });
            }
          }
        }
      }

      const updateData: Record<string, unknown> = {
        ...cleanedData,
        updated_by: context.userId,
        updated_at: knex.raw('now()')
      };

      // Fold the denormalized close fields into the same write whose result is
      // returned, so the response cannot report a stale is_closed / closed_at.
      // Derived values are applied after the spread so they win when the status
      // crosses the closed boundary; a caller-supplied closed_by / closed_at
      // still applies on a status change that does not cross it.
      // LEVERAGE: pattern close-denormalization — the same set-or-clear
      // is_closed/closed_at/closed_by shape is duplicated in
      // optimizedTicketActions.updateTicketWithCache and
      // ticketBundleUtils.maybeReopenBundleMasterFromChildReply.
      let closedAt: Date | null = null;
      if (statusChanged) {
        updateData.is_closed = !!nextStatus?.is_closed;
        if (nextStatus?.is_closed && !previousStatus?.is_closed) {
          // Only with the status endpoint's opt-in does a caller-supplied closed_at /
          // closed_by win over now / the caller, so a backfilled close keeps its real
          // date. Otherwise closure is derived (contract T048). Events fire either way.
          const suppliedClosedAt = options.honorSuppliedClosure
            ? (cleanedData as { closed_at?: string }).closed_at
            : undefined;
          const suppliedClosedBy = options.honorSuppliedClosure
            ? (cleanedData as { closed_by?: string }).closed_by
            : undefined;
          closedAt = suppliedClosedAt ? new Date(suppliedClosedAt) : new Date();
          const effectiveEnteredAt = enteredAt ?? currentTicket.entered_at;
          if (
            suppliedClosedAt
            && effectiveEnteredAt
            && closedAt.getTime() < new Date(effectiveEnteredAt).getTime()
          ) {
            throw new ValidationError('Validation failed', [
              { path: ['closed_at'], message: 'closed_at must not be before the ticket entered_at' },
            ]);
          }
          if (suppliedClosedBy) {
            await assertClosedByIsTenantUser(trx, context.tenant, suppliedClosedBy);
          }
          updateData.closed_at = closedAt;
          updateData.closed_by = suppliedClosedBy ?? context.userId;
        } else if (!nextStatus?.is_closed && previousStatus?.is_closed) {
          updateData.closed_at = null;
          updateData.closed_by = null;
        }
      }

      // Closing clears the response state in the same write, matching the UI
      // close path, so a closed ticket never reads as awaiting a response.
      const clearsResponseStateOnClose = Boolean(
        statusChanged
        && nextStatus?.is_closed
        && !previousStatus?.is_closed
        && currentTicket.response_state
      );
      if (clearsResponseStateOnClose) {
        updateData.response_state = null;
      }

      // Changing the primary assignee requires clearing the ticket_resources
      // rows that reference the old one, then re-keying them afterwards.
      const isChangingAssignment =
        'assigned_to' in cleanedData &&
        cleanedData.assigned_to !== undefined &&
        cleanedData.assigned_to !== currentTicket.assigned_to;
      // Human-work guard: only when this write changes assigned_to (legacy references untouched).
      if (isChangingAssignment && (cleanedData as { assigned_to?: string | null }).assigned_to) {
        await assertActorMayAssign(trx, context.tenant, context.userId, [(cleanedData as { assigned_to?: string | null }).assigned_to]);
        await assertHumanWorkAssignee(trx, context.tenant, [(cleanedData as { assigned_to?: string | null }).assigned_to], {
          kind: 'ticket',
          ticketId: id,
          pending: { clientId: (cleanedData as { client_id?: string }).client_id, boardId: (cleanedData as { board_id?: string }).board_id },
        });
      }
      // A move that takes the ticket out of a seat arrangement is not refused: releaseSeatTicketOnMove,
      // after the write, clears and drops the seat technicians it strands (F094).
      let finalizeResourceReassignment = isChangingAssignment
        ? await prepareTicketResourceReassignment(
          trx,
          context.tenant,
          id,
          currentTicket.assigned_to,
          (cleanedData as { assigned_to?: string | null }).assigned_to
        )
        : null;

      // Update ticket
      // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
      const [ticket] = await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: id })
        .update({ ...updateData, ...ticketStatusClockPatch(trx, updateData.status_id as string | null | undefined) })
        .returning('*');

      // Retain detached resources until a temporarily null principal is resolved.
      if (finalizeResourceReassignment && (ticket.assigned_to || !teamWasSupplied)) {
        await finalizeResourceReassignment(ticket.assigned_to);
        finalizeResourceReassignment = null;
      }

      if (isChangingAssignment) {
        // LEVERAGE: pattern ticket-assignee-write — every tickets.assigned_to change advances the seat work revision in its transaction
        await recordTicketAssigneeChange(trx, context.tenant, id);
      }

      // LEVERAGE: pattern ticket-placement-write — every tickets.client_id / tickets.board_id change settles the seat work state in its transaction
      const placementRelease = finalizeResourceReassignment ? { assigneeCleared: false } : await releaseSeatTicketOnMove(trx, context.tenant, id, currentTicket, ticket);
      if (placementRelease.assigneeCleared) {
        ticket.assigned_to = null;
      }

      // Event snapshots include the resolved principal; child propagation only
      // receives an implicit principal when team enforcement actually changes it.
      const propagationData = { ...cleanedData };
      const teamDropped = await dropTicketTeamOnUnassignment(trx, context.tenant, context.userId, id, currentTicket.assigned_to, ticket.assigned_to, teamWasSupplied);
      if (teamWasSupplied) {
        await applyTicketTeamColumnChange(trx, context.tenant, context.userId, id, {
          currentTeamId: currentTicket.assigned_team_id ?? null,
          nextTeamId,
        }).catch((error) => { throw mapTicketTeamAssignmentError(error); });
      }
      if (teamWasSupplied || teamDropped || placementRelease.assigneeCleared) {
        Object.assign(ticket, await tenantScopedTable(trx, 'tickets', context.tenant).where({ ticket_id: id }).first());
        cleanedData.assigned_team_id = ticket.assigned_team_id;
        cleanedData.assigned_to = ticket.assigned_to;
        if (propagationData.assigned_to !== undefined || ticket.assigned_to !== currentTicket.assigned_to) {
          propagationData.assigned_to = ticket.assigned_to;
        }
      }

      if (finalizeResourceReassignment) {
        await finalizeResourceReassignment(ticket.assigned_to);
        // Settle placement after explicit team resolution and resource finalization.
        await releaseSeatTicketOnMove(trx, context.tenant, id, currentTicket, ticket);
      }

      // Evaluate close rules against the final assignment after team resolution and
      // resource changes. A refusal rolls back this transaction before publication.
      if (statusChanged) {
        if (nextStatus?.is_closed && !previousStatus?.is_closed) {
          try {
            await enforceTicketCloseRules(trx, context.tenant, {
              ticket: {
                ticket_id: id,
                board_id: ticket.board_id ?? null,
                category_id: ticket.category_id ?? null,
                subcategory_id: ticket.subcategory_id ?? null,
                priority_id: ticket.priority_id ?? null,
                assigned_to: ticket.assigned_to ?? null,
              },
              override: overrideCloseRules
                ? {
                    requested: true,
                    reason: overrideCloseRulesReason,
                    user: { user_id: context.userId, user_type: 'internal', tenant: context.tenant },
                  }
                : undefined,
              actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: context.userId, viaPrincipalUserId: context.viaPrincipalUserId ?? null },
              source: TICKET_ACTIVITY_SOURCE.API,
            });
          } catch (error) {
            if (error instanceof TicketCloseValidationError) {
              throw new ValidationError(
                'Ticket close rules not satisfied',
                error.failures.map((f) => ({
                  path: ['status_id'],
                  rule: f.rule,
                  message: f.message,
                  ...(f.meta ?? {}),
                }))
              );
            }
            throw error;
          }
        }
      }

      if (clearsResponseStateOnClose) {
        publishResponseStateChange(trx, {
          tenant: context.tenant,
          ticketId: id,
          userId: context.userId ?? null,
          previousState: currentTicket.response_state,
          newState: null,
          trigger: 'close',
        });
      }

      // Handle tags if provided
      if (data.tags) {
        await this.handleTags(id, data.tags, context, trx);
      }

      // Sync-mode bundle propagation (FR5): REST shares the single propagation
      // engine with the server-action path. main's older inline
      // propagateBundleMasterUpdate ran first and mirrored every synced field
      // (including is_closed) to all children unconditionally, which made the
      // engine's affected-set derivation observe children as already closed and
      // silently skip the confirmation/ledger. The engine below is the
      // authority. Boundary-crossing choices were gated above.
      // The service context carries only a userId, but the propagation audit
      // row stores the acting user's display name. Resolve the name fields in
      // the same transaction (mirrors the comment-author lookup below) so the
      // persisted actor_display_name is the real name, not "Unknown User".
      const propagationActor = await tenantScopedTable(trx, 'users', context.tenant)
        .select('first_name', 'last_name', 'username')
        .where({ user_id: context.userId })
        .first();

      await propagateBundleMasterStatus(
        trx,
        {
          tenant: context.tenant,
          user: {
            user_id: context.userId,
            first_name: propagationActor?.first_name ?? null,
            last_name: propagationActor?.last_name ?? null,
            username: propagationActor?.username ?? null,
          },
          source: TICKET_ACTIVITY_SOURCE.API,
          previousMasterStatusId: currentTicket.status_id,
          authorizeChildren: authorizeBundleChildren,
          projectPreviewChildren,
        },
        id,
        propagationData as Record<string, unknown>,
        {
          propagateToChildren,
          suppressContactNotifications,
          suppressInternalNotifications,
          ...(preflightPlanMode ? { preflightMode: preflightPlanMode } : {}),
        }
      );

      // A sync_updates child can no longer be reopened through this REST path:
      // the BUNDLE_CHILD_LOCKED_FIELDS gate above rejects any change to its
      // status_id/assigned_to/priority_id, so the propagation ledger cannot
      // disagree with tickets.is_closed via this surface. (The former
      // independent-close revert hook is intentionally gone; only bundle
      // detach/remove reverts rows now.)

      // Publish appropriate events
      if (statusChanged) {
        if (nextStatus?.is_closed) {
          await this.safePublishEvent('TICKET_CLOSED', context, buildTicketClosedPayload({
            ticketId: ticket.ticket_id,
            closedByUserId: (ticket.closed_by as string | null | undefined) ?? context.userId,
            closedAt: (closedAt ?? new Date()).toISOString(),
            suppressContactNotifications,
            suppressInternalNotifications,
          }));
        }
      }

      // Transition events (TICKET_STATUS_CHANGED etc.), published after commit.
      await publishTicketTransitionsAfterCommit(trx, {
        tenant: context.tenant,
        // Only a request that applies a team announces the assignment, so an
        // ordinary reassignment publishes what it always published. TICKET_UPDATED
        // below is still the one message the client and the staff receive.
        ...(nextTeamId
          ? {
            publishAssignment: true,
            assignmentPayloadExtras: { suppressContactNotifications: true, suppressInternalNotifications: true },
          }
          : {}),
        before: {
          ticketId: id,
          statusId: currentTicket.status_id,
          priorityId: currentTicket.priority_id ?? null,
          assignedTo: currentTicket.assigned_to ?? null,
          assignedTeamId: currentTicket.assigned_team_id ?? null,
          boardId: currentTicket.board_id,
          escalated: currentTicket.escalated,
        },
        after: {
          ticketId: id,
          statusId: ticket.status_id,
          priorityId: ticket.priority_id ?? null,
          assignedTo: ticket.assigned_to ?? null,
          assignedTeamId: ticket.assigned_team_id ?? null,
          boardId: ticket.board_id,
          escalated: ticket.escalated,
        },
        actorUserId: context.userId,
        statusChangedPayloadExtras: { suppressContactNotifications, suppressInternalNotifications },
      });

      const structuredChanges: Record<string, { old: unknown; new: unknown }> = {};
      const trackedChangeFields: Array<keyof ITicket> = [
        'title',
        'url',
        'status_id',
        'priority_id',
        'assigned_to',
        'assigned_team_id',
        'board_id',
        'category_id',
        'subcategory_id',
        'due_date',
      ];
      for (const field of trackedChangeFields) {
        const nextValue = (cleanedData as Record<string, unknown>)[field as string];
        const previousValue = (currentTicket as Record<string, unknown>)[field as string];
        if (nextValue !== undefined && nextValue !== previousValue) {
          structuredChanges[field as string] = {
            old: previousValue,
            new: nextValue,
          };
        }
      }

      // A date-only correction is historical bookkeeping, not a live ticket update.
      if (enteredAt === undefined || Object.keys(cleanedData).some((field) => field !== 'entered_at')) {
        const updatedPayload = buildTicketUpdatedPayload({
          ticketId: ticket.ticket_id,
          updatedByUserId: context.userId,
          changes: structuredChanges,
          suppressContactNotifications,
          suppressInternalNotifications,
        });
        // Notification subscribers read routing/resources on another connection.
        // They must see the committed row before assignment delivery is deduplicated.
        registerAfterCommit(trx, () => this.safePublishEvent('TICKET_UPDATED', context, updatedPayload),
          `TICKET_UPDATED ticket=${ticket.ticket_id}`);
      }

      // Activity-timeline row for REST API updates. Uses curated diff so
      // only user-meaningful field changes produce a timeline entry; no-op
      // updates result in no row.
      const curated = await buildCuratedTicketDiffWithLabels(
        trx,
        context.tenant,
        currentTicket,
        cleanedData as Record<string, unknown>,
      );
      if (hasCuratedChanges(curated)) {
        const changedKeys = Object.keys(curated);
        let activityEventType: string = TICKET_ACTIVITY_EVENT.UPDATED;
        if (changedKeys.length === 1) {
          const key = changedKeys[0];
          if (key === 'status_id') activityEventType = TICKET_ACTIVITY_EVENT.STATUS_CHANGED;
          else if (key === 'priority_id') activityEventType = TICKET_ACTIVITY_EVENT.PRIORITY_CHANGED;
          else if (key === 'assigned_to') {
            activityEventType =
              (cleanedData as Record<string, unknown>).assigned_to == null
                ? TICKET_ACTIVITY_EVENT.UNASSIGNED
                : TICKET_ACTIVITY_EVENT.ASSIGNED;
          } else if (key === 'board_id') activityEventType = TICKET_ACTIVITY_EVENT.BOARD_MOVED;
          else if (key === 'response_state') activityEventType = TICKET_ACTIVITY_EVENT.RESPONSE_STATE_CHANGED;
        }

        await writeTicketActivity(trx, {
          tenant: context.tenant,
          ticketId: id,
          eventType: activityEventType,
          entityType: TICKET_ACTIVITY_ENTITY.TICKET,
          entityId: id,
          actor: {
            actorType: TICKET_ACTIVITY_ACTOR.USER,
            userId: context.userId, viaPrincipalUserId: context.viaPrincipalUserId ?? null,
          },
          source: TICKET_ACTIVITY_SOURCE.API,
          changes: curated,
        });
      }

      return this.withDescriptionHtml(ticket as ITicket);
    });
  }

  private withDescriptionHtml<T extends ITicket>(ticket: T): T & { description_html: string } {
    return {
      ...ticket,
      description_html: renderTicketDescriptionHtml(ticket.attributes),
    };
  }

  /**
   * Create ticket from asset
   */
  async createFromAsset(data: CreateTicketFromAssetData, context: ServiceContext): Promise<ITicket> {
    const { knex } = await this.getKnex();

    // Request options, never `tickets` columns: the model input mapping below
    // is explicit, so they never reach the insert.
    const { suppressContactNotifications, suppressInternalNotifications } =
      resolveTicketNotificationSuppression(data);

    const fullTicket = await withTransaction(knex, async (trx) => {
      // Load and authorize the asset by record-level read inside the same transaction
      // as ticket + association creation. Missing and unreadable assets both produce
      // the identical 404 NotFoundError.
      const readableAsset = await loadReadableAssetById(
        trx,
        context.tenant,
        {
          user_id: context.userId,
          user_type: (context.user?.user_type as 'internal' | 'client' | 'service' | undefined) ?? 'internal',
          client_id: context.user?.client_id ?? null,
          apiKeyId: context.apiKeyId ?? null,
          role_ids: (context.user as { role_ids?: string[] } | undefined)?.role_ids,
          roles: (context.user as { roles?: Array<{ role_id?: string } | string> } | undefined)?.roles,
        },
        data.asset_id,
      );

      if (!readableAsset) {
        throw new NotFoundError('Asset not found');
      }

      // Derive client_id strictly from the authorized asset (never trust a conflicting
      // caller-supplied client_id). Only fall back to data.client_id if the asset itself
      // is unassociated with any client.
      const derivedClientId = readableAsset.client_id ?? data.client_id;

      // Caller-supplied billing_profile_id is accepted only when it belongs to the
      // authorized asset's client; conflicting cross-client values are ignored so the
      // model inherits the authorized asset's billing profile.
      let effectiveBillingProfileId: string | null = data.billing_profile_id ?? null;
      if (effectiveBillingProfileId && derivedClientId) {
        const profile = await tenantScopedTable(trx, 'client_billing_profiles', context.tenant)
          .where({ billing_profile_id: effectiveBillingProfileId })
          .first('client_id');
        if (!profile || profile.client_id !== derivedClientId) {
          effectiveBillingProfileId = null;
        }
      }

      // Caller-supplied contact_name_id is accepted only when it belongs to the
      // authorized asset's client; conflicting cross-client values are ignored so
      // contact derivation falls back to the authorized asset's own contact.
      let contactNameId = data.contact_name_id ?? null;
      if (contactNameId && derivedClientId) {
        const contact = await tenantScopedTable(trx, 'contacts', context.tenant)
          .where({ contact_name_id: contactNameId })
          .first('client_id');
        if (!contact || contact.client_id !== derivedClientId) {
          contactNameId = null;
        }
      }

      // A caller-supplied billing profile (or governed seat technician placement) is
      // validated against the asset-derived client, never an untrusted supplied client.
      await assertTicketCreateAllowed(trx, context.tenant, subjectFromServiceContext(context), {
        client_id: derivedClientId,
        board_id: data.board_id,
        contact_name_id: contactNameId,
        billing_profile_id: effectiveBillingProfileId,
        entered_by: context.userId,
      });

      // Validate status belongs to the specified board
      const statusBelongsToBoard = await TicketModel.validateStatusBelongsToBoard(
        data.status_id,
        data.board_id,
        context.tenant,
        trx
      );
      if (!statusBelongsToBoard.valid) {
        throw new ValidationError('Validation failed', [
          { path: ['status_id'], message: `status_id ${data.status_id} does not belong to board_id ${data.board_id}` }
        ]);
      }

      const assetPriorityProblem = await findPriorityBoardTypeProblem(trx, context.tenant, data.board_id, data.priority_id);
      if (assetPriorityProblem) {
        throw new ValidationError('Validation failed', [{ path: ['priority_id'], message: assetPriorityProblem.message }]);
      }

      // Publish after the transaction commits so notification subscribers can
      // read the newly-created ticket on their own connections.
      const analyticsTracker = new ServerAnalyticsTracker();

      // FR-E8: a caller that named nobody (or supplied a conflicting contact)
      // gets the asset's person when the asset names exactly one — its
      // assignee, or a shared workspace with a single user. Several users stay
      // ambiguous and the ticket keeps no contact.
      if (!contactNameId) {
        const options = await resolveAssetTicketContactOptions(trx, context.tenant, data.asset_id);
        if (options.length === 1) contactNameId = options[0].contact_name_id;
      }

      // Use shared TicketModel for asset ticket creation
      const ticketResult = await TicketModel.createTicketFromAsset(
        {
          title: data.title,
          description: data.description || '',
          priority_id: data.priority_id,
          status_id: data.status_id,
          board_id: data.board_id,
          asset_id: data.asset_id,
          client_id: derivedClientId,
          contact_name_id: contactNameId,
          // FR-F2: null lets the model inherit the authorized asset's profile.
          billing_profile_id: effectiveBillingProfileId
        },
        context.userId,
        context.tenant,
        trx,
        ticketCreatedPublishedByCaller('TicketService publishes TICKET_CREATED after the transaction commits'),
        analyticsTracker
      ).catch(throwTicketModelCreateApiError);

      // Link the asset to the new ticket in asset_associations — the same table
      // the UI and the ticket/asset association endpoints read. (The shared model
      // only records created_from_asset in the ticket attributes.)
      await tenantScopedTable(trx, 'asset_associations', context.tenant).insert({
        tenant: context.tenant,
        asset_id: data.asset_id,
        entity_id: ticketResult.ticket_id,
        entity_type: 'ticket',
        relationship_type: 'affected',
        created_by: context.userId,
        created_at: new Date().toISOString()
      });

      // Get the full ticket data for return
      const fullTicket = await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: ticketResult.ticket_id })
        .first();

      if (!fullTicket) {
        throw new Error('Created ticket could not be reloaded after insert.');
      }

      return fullTicket as ITicket;
    });

    await this.safePublishEvent('TICKET_CREATED', context, buildApiTicketCreatedPayload({
      ticketId: fullTicket.ticket_id!,
      userId: context.userId,
      createdAt: fullTicket.entered_at
        ? new Date(fullTicket.entered_at as unknown as string).toISOString()
        : new Date().toISOString(),
      boardId: fullTicket.board_id,
      priorityId: fullTicket.priority_id,
      clientId: fullTicket.client_id,
      suppressContactNotifications,
      suppressInternalNotifications,
    }));

    return fullTicket;
  }

  /**
   * Get ticket comments
   */
  async getTicketComments(
    ticketId: string,
    context: ServiceContext,
    options?: { limit?: number; offset?: number; order?: 'asc' | 'desc'; contentFormat?: 'full' | 'markdown' }
  ): Promise<any[]> {
    const { knex } = await this.getKnex();

    const scopedDb = tenantDb(knex, context.tenant);
    const commentsQuery = tenantScopedTable(knex, 'comments as tc', context.tenant);
    scopedDb.tenantJoin(commentsQuery, 'users as u', 'tc.user_id', 'u.user_id', { type: 'left' });
    scopedDb.tenantJoin(commentsQuery, 'contacts as c', 'tc.contact_id', 'c.contact_name_id', { type: 'left' });
    // Client-portal comments carry only user_id; the user's contact names them when the user row has no name.
    scopedDb.tenantJoin(commentsQuery, 'contacts as uc', 'u.contact_id', 'uc.contact_name_id', { type: 'left' });

    const clientVisibility = await this.resolveClientTicketVisibility(context);
    if (clientVisibility) {
      // Client-portal contacts never see internal comments or internal
      // threads; this mirrors client-tickets.ts. The visibility filter runs
      // before pagination so short pages cannot leak hidden rows.
      scopedDb.tenantJoin(commentsQuery, 'comment_threads as ct', 'tc.thread_id', 'ct.thread_id', { type: 'left' });
      commentsQuery
        .where('tc.is_internal', false)
        // This filter deliberately precedes offset/limit below. A scheduled
        // public comment must be indistinguishable from no comment to clients.
        .where('tc.publish_state', 'published')
        .where(function (this: Knex.QueryBuilder) {
          this.whereNull('ct.is_internal')
            .orWhere('ct.is_internal', false);
        });
    } else if (context.userId) {
      // An internal reader sees only the audiences their organization may: MSP staff all of them, a seat technician never a private note.
      const audience = admitInternalReaderAudienceSql(knex, context.tenant, audienceReader(context));
      if (audience) commentsQuery.whereRaw('?', [audience.commentVisible('tc.comment_id')]);
    }

    const comments = await commentsQuery
      .select(
        'tc.*',
        // pg's Date parser truncates the precision needed to reorder history.
        knex.raw(`to_char(?? AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ??`, ['tc.created_at', 'created_at']),
        knex.raw(`COALESCE(
          NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
          NULLIF(TRIM(uc.full_name), ''),
          NULLIF(TRIM(u.email), '')
        ) as created_by_name`),
        'c.contact_name_id as author_contact_id',
        'c.full_name as author_contact_name',
        'c.email as author_contact_email'
      )
      .where({
        'tc.ticket_id': ticketId,
      })
      .orderBy('tc.created_at', options?.order ?? 'asc')
      .modify((query) => {
        if (options?.offset !== undefined) query.offset(options.offset);
        if (options?.limit !== undefined) query.limit(options.limit);
      });

    // Batch-fetch avatar URLs for all unique user IDs
    const userIds = [...new Set(comments.map(c => c.user_id).filter(Boolean))] as string[];
    const avatarMap: Record<string, string | null> = {};
    await Promise.all(
      userIds.map(async (uid) => {
        try {
          avatarMap[uid] = await getUserAvatarUrl(uid, context.tenant);
        // write-admission: exempt — avatar URL read, never a write
        } catch {
          avatarMap[uid] = null;
        }
      })
    );

    // Batch-fetch reactions for all comments
    const commentIds = comments.map(c => c.comment_id).filter(Boolean) as string[];
    let reactionsMap: Record<string, any[]> = {};
    let reactionUserNames: Record<string, string> = {};
    if (commentIds.length > 0) {
      const reactionRows = await tenantScopedTable(knex, 'comment_reactions', context.tenant)
        .whereIn('comment_id', commentIds)
        .select('comment_id', 'emoji', 'user_id')
        .orderBy('created_at', 'asc');

      reactionsMap = aggregateReactions(reactionRows, 'comment_id', context.userId);

      const reactionUserIds = [...new Set(reactionRows.map((r: any) => r.user_id))] as string[];
      if (reactionUserIds.length > 0) {
        const reactionUsers = await tenantScopedTable(knex, 'users', context.tenant)
          .whereIn('user_id', reactionUserIds)
          .select('user_id', 'first_name', 'last_name');
        for (const u of reactionUsers) {
          reactionUserNames[u.user_id] = `${u.first_name || ''} ${u.last_name || ''}`.trim() || 'Unknown';
        }
      }
    }

    const useMarkdown = options?.contentFormat === 'markdown';

    // Map database fields to API response format
    return comments.map(comment => {
      // Model-created imports and legacy comments may only have `note`.
      // Reuse the normal content converter so compact clients retain the body
      // without receiving serialized editor JSON or requiring a data rewrite.
      const markdownContent = comment.markdown_content || (comment.note ? convertBlockNoteToMarkdown(comment.note) : null);
      if (useMarkdown) {
        // Compact format: only markdown text and metadata, no heavy BlockNote JSON or HTML
        return {
          comment_id: comment.comment_id,
          ticket_id: comment.ticket_id,
          markdown_content: markdownContent,
          author_type: comment.author_type,
          actor_display_name: comment.actor_display_name ?? null,
          actor_organization_name: comment.actor_organization_name ?? null,
          is_internal: comment.is_internal,
          is_resolution: comment.is_resolution,
          created_at: comment.created_at,
          updated_at: comment.updated_at,
          created_by: comment.user_id ?? null,
          created_by_name: retainedCommentAuthorLabel(comment) || comment.created_by_name || comment.author_contact_name || inboundSenderLabel(comment.metadata),
          author_contact_id: comment.author_contact_id || comment.contact_id || null,
          author_contact_name: comment.author_contact_name || null,
          // Threading fields (mobile threaded comments) — explicitly enumerated
          // here since the compact branch does not spread the raw row.
          thread_id: comment.thread_id ?? null,
          parent_comment_id: comment.parent_comment_id ?? null,
          deleted_at: comment.deleted_at ?? null,
        };
      }

      // Bcc is MSP-only. The raw row is spread below, so a client-visible
      // caller gets the metadata with the bcc list emptied before anything
      // reads it — the mask lives here rather than at the route so no future
      // client-facing caller of this service can leak it.
      const metadata = clientVisibility
        ? stripCommentBccFromMetadata(comment.metadata)
        : comment.metadata;

      // Full branch: select('tc.*') above means ...comment already carries
      // thread_id / parent_comment_id / deleted_at — no explicit mapping needed.
      return {
        ...comment,
        metadata,
        comment_text: comment.note,
        markdown_content: markdownContent,
        comment_html: renderTicketRichTextHtml(comment.note),
        created_by: comment.user_id ?? null,
        created_by_name: retainedCommentAuthorLabel(comment) || comment.created_by_name || comment.author_contact_name || inboundSenderLabel(comment.metadata),
        created_by_avatar_url: comment.user_id ? (avatarMap[comment.user_id] ?? null) : null,
        author_contact_id: comment.author_contact_id || comment.contact_id || null,
        author_contact_name: comment.author_contact_name || null,
        author_contact_email: comment.author_contact_email || null,
        reactions: reactionsMap[comment.comment_id] ?? [],
        reaction_user_names: reactionUserNames,
        email_recipients: readCommentEmailRecipients(metadata),
      };
    });
  }

  /**
   * Add comment to ticket
   */
  async addComment(
    ticketId: string,
    data: CreateTicketCommentData,
    context: ServiceContext
  ): Promise<any> {
    const { knex } = await this.getKnex();
    if (data.created_at !== undefined) {
      await validateHistoricalTimestampWrite('created_at', data.created_at, 'update', context, knex);
    }
    const notificationSuppression = resolveTicketNotificationSuppression(data);
    let createdExternalLinks: IExternalEntityLink[] = [];

    const result = await withTransaction(knex, async (trx) => {
      // Verify ticket exists
      const ticketQuery = tenantScopedTable(trx, 'tickets', context.tenant);
      if (data.created_at !== undefined) ticketQuery.select('*', trx.raw('entered_at::text as entered_at'));
      const ticket = await ticketQuery
        .where({ ticket_id: ticketId })
        .first();

      if (!ticket) {
        throw new NotFoundError('Ticket not found');
      }

      const apiNowIso = new Date().toISOString();
      // `created_at` marks a historical comment: it is stored with that timestamp
      // and publishes nothing (no response state, bundle reopen or
      // TICKET_COMMENT_ADDED). The schema already rejects it together with
      // scheduled publication and cc/bcc.
      const isHistoricalComment = data.created_at !== undefined;
      const apiStampIso = isHistoricalComment ? historicalTimestamp(data.created_at as string)! : apiNowIso;
      // One opinion about historical comment stamps, shared with TicketModel.createComment.
      const ticketBoundViolation = isHistoricalComment
        ? historicalCommentViolation(apiStampIso, { ticketEnteredAt: ticket.entered_at })
        : null;
      if (ticketBoundViolation) {
        throw new ValidationError('Validation failed', [
          { path: [ticketBoundViolation.field], message: ticketBoundViolation.message },
        ]);
      }
      const apiParentCommentId = data.parent_comment_id || null;
      const apiIsReply = Boolean(apiParentCommentId);

      let apiCommentId: string;
      let apiThreadId: string;
      let apiIsInternal: boolean;
      let apiThreadAudience: { collaboration_audience?: 'requester' | 'organization_private' | 'shared_it' } = {};

      // author_type comes from the authenticated key's user, via the same
      // resolver the UI action uses; a client user also records its contact.
      const apiAuthor = await resolveCommentAuthor(trx, context.tenant, context.userId);
      // A seat technician can hold an API key: decide the write for their organization. The verified
      // user row (when the transport loaded it) lets staff skip the seat tables; other principals
      // (service, client) keep the author their authorType implies.
      const apiAudienceUser = context.user as TicketServiceUser | undefined;
      const apiAudienceAuthor = apiAudienceUser && apiAudienceUser.user_id === context.userId
        ? await resolveCommentWriteAuthor(trx, context.tenant, apiAudienceUser)
        : apiAuthor.authorType === 'internal' && context.userId
          ? await resolveCommentWriteAuthor(trx, context.tenant, { user_id: context.userId, user_type: 'internal' })
          : undefined;

      if (apiIsReply) {
        // Reply: attach to the parent's existing thread and inherit its
        // visibility. Mirrors Comment.insert's parent/thread invariant — the
        // native composer never sends is_internal for replies, so the
        // schema-defaulted false is intentionally ignored here and the thread
        // root's visibility is inherited instead.
        const scopedDb = tenantDb(trx, context.tenant);
        const parentQuery = tenantScopedTable(trx, 'comments as parent', context.tenant);
        scopedDb.tenantJoin(parentQuery, 'comment_threads as thread', 'parent.thread_id', 'thread.thread_id');
        const parent = await parentQuery
          .select(
            'parent.ticket_id',
            'parent.thread_id',
            'parent.deleted_at',
            isHistoricalComment ? trx.raw('parent.created_at::text as parent_created_at') : 'parent.created_at as parent_created_at',
            'thread.is_internal as thread_is_internal',
            'thread.collaboration_audience as thread_audience'
          )
          .where('parent.comment_id', apiParentCommentId)
          .first();

        if (!parent) {
          throw new NotFoundError('Parent comment not found');
        }
        if (parent.ticket_id !== ticketId) {
          throw new ValidationError('Parent comment must belong to the same ticket');
        }
        if (parent.deleted_at) {
          throw new ValidationError('Cannot reply to a deleted comment');
        }
        const parentBoundViolation = isHistoricalComment
          ? historicalCommentViolation(apiStampIso, { parentCreatedAt: parent.parent_created_at })
          : null;
        if (parentBoundViolation) {
          throw new ValidationError('Validation failed', [
            { path: [parentBoundViolation.field], message: parentBoundViolation.message },
          ]);
        }

        const replyIds = await trx.raw('SELECT gen_random_uuid() AS comment_id');
        const replyGeneratedId = replyIds.rows?.[0]?.comment_id as string | undefined;
        if (!replyGeneratedId) {
          throw new Error('Database UUID generation did not return a comment identifier.');
        }

        apiCommentId = replyGeneratedId;
        apiThreadId = parent.thread_id;
        apiIsInternal = Boolean(parent.thread_is_internal);
        // Labelled thread: serialise against an audience change; the reply inherits it.
        const apiReplyAudience = await nativeReplyAudience(trx, context.tenant,
          { thread_id: parent.thread_id, collaboration_audience: parent.thread_audience, is_internal: parent.thread_is_internal },
          { audience: (data as { collaboration_audience?: string | null }).collaboration_audience ?? null, ticketId, author: apiAudienceAuthor });
        if (apiReplyAudience) apiThreadAudience = { collaboration_audience: apiReplyAudience };
      } else {
        // comments.thread_id is NOT NULL — generate IDs and create the thread row first.
        const apiCommentIds = await trx.raw(
          'SELECT gen_random_uuid() AS comment_id, gen_random_uuid() AS thread_id'
        );
        const apiGeneratedIds = apiCommentIds.rows?.[0] as
          | { comment_id: string; thread_id: string }
          | undefined;
        if (!apiGeneratedIds?.comment_id || !apiGeneratedIds?.thread_id) {
          throw new Error('Database UUID generation did not return comment/thread identifiers.');
        }

        apiCommentId = apiGeneratedIds.comment_id;
        apiThreadId = apiGeneratedIds.thread_id;
        // A bare service principal's comment defaults to internal: public text speaks for a human.
        apiIsInternal = data.is_internal ?? isBareServicePrincipal(context);
        // `{}` with zero SQL natively; fails closed for requester-visible staff comments in co-managed.
        // LEVERAGE: pattern thread-audience-insert — nativeThreadAudience + spread into the comment_threads insert + label the publication payload is repeated at 5 sites (ticketModel, Comment.insert, optimizedTicketActions, ticketActions, TicketService); a single 'insertCommentThread' write path below would own it
        apiThreadAudience = await nativeThreadAudience(trx, context.tenant, {
          isInternal: apiIsInternal,
          authorType: apiAuthor.authorType,
          audience: (data as { collaboration_audience?: string | null }).collaboration_audience ?? null,
          ticketId,
          author: apiAudienceAuthor,
        });

        await tenantScopedTable(trx, 'comment_threads', context.tenant).insert({
          tenant: context.tenant,
          thread_id: apiThreadId,
          ticket_id: ticketId,
          project_task_id: null,
          root_comment_id: apiCommentId,
          is_internal: apiIsInternal,
          ...apiThreadAudience,
          reply_count: 0,
          last_activity_at: apiStampIso,
          created_at: apiStampIso,
          created_by: context.userId || null,
        });
      }

      // A reply into an internal thread inherits is_internal=true, so this
      // check runs after visibility is resolved rather than on the raw body.
      const scheduledPublication = resolveScheduledCommentPublication(data, apiIsInternal);

      // One-off Cc/Bcc for this comment only. The schema already rejects them
      // on an explicitly internal body; this also catches a reply that
      // inherits internal visibility from its thread.
      let emailRecipients: Awaited<ReturnType<typeof prepareCommentEmailRecipients>> = null;
      try {
        emailRecipients = await prepareCommentEmailRecipients(trx, context.tenant, {
          cc: data.cc,
          bcc: data.bcc,
          isInternal: apiIsInternal,
        });
      } catch (error) {
        if (error instanceof CommentEmailRecipientsError) {
          throw new ValidationError('Validation failed', [
            { path: [error.field], message: error.message },
          ]);
        }
        throw error;
      }

      if (apiIsInternal && apiAuthor.authorType !== 'internal') {
        throw new ForbiddenError('Only MSP users can create internal comments');
      }
      if (!apiIsInternal && isBareServicePrincipal(context)) {
        throw new HumanWorkOwnerRequiredError('is_internal');
      }

      const commentData = {
        comment_id: apiCommentId,
        thread_id: apiThreadId,
        parent_comment_id: apiParentCommentId,
        ticket_id: ticketId,
        note: data.comment_text,
        is_internal: apiIsInternal,
        is_resolution: data.is_resolution || false,
        user_id: context.userId,
        author_type: apiAuthor.authorType,
        contact_id: apiAuthor.contactId,
        tenant: context.tenant,
        created_at: apiStampIso,
        updated_at: apiStampIso,
        metadata: emailRecipients
          ? { ...(data.metadata ?? {}), email_recipients: emailRecipients }
          : data.metadata,
        ...(scheduledPublication
          ? {
              publish_state: 'scheduled',
              scheduled_publish_at: scheduledPublication.publishAt.toISOString(),
              scheduled_publish_tz: scheduledPublication.timeZone,
            }
          : {}),
      };

      const [comment] = await tenantScopedTable(trx, 'comments', context.tenant)
        .insert(withViaPrincipal(context, commentData, 'created_via_principal_id'))
        .returning('*');

      await reconcileCommentAttachments(trx, context.tenant, comment.comment_id, context.userId);

      // Persist comment-level external links in the same transaction as the
      // comment they describe. Invalid links roll back the comment create.
      if (data.external_links && data.external_links.length > 0) {
        createdExternalLinks = await persistExternalLinksForCreate(
          trx,
          context.tenant,
          ticketId,
          data.external_links.map((link) => ({
            ...link,
            entity_type: 'comment' as const,
            comment_id: comment.comment_id,
          })),
          context.userId ? { type: 'user', userId: context.userId } : { type: 'system' },
        );
      }

      if (apiIsReply) {
        await tenantScopedTable(trx, 'comment_threads', context.tenant)
          .where({ thread_id: apiThreadId })
          .update({
            reply_count: trx.raw('reply_count + 1'),
            // A historical reply must not move a newer thread's activity backwards.
            last_activity_at: isHistoricalComment
              ? trx.raw('GREATEST(last_activity_at, ?::timestamptz)', [apiStampIso])
              : apiStampIso,
          });
      }

      // A scheduled public comment is not a client reply until publication
      // (the scheduled-publish worker applies the state then).
      if (!scheduledPublication && !isHistoricalComment) {
        await applyCommentResponseState(trx, {
          tenant: context.tenant,
          ticketId,
          authorType: apiAuthor.authorType,
          isInternal: Boolean(comment.is_internal),
          userId: context.userId ?? null,
        });
      }

      if (isHistoricalComment) {
        // historical import: no bundle reopen
      } else if (!comment.is_internal && !scheduledPublication) {
        await maybeReopenBundleMasterFromChildReply(
          trx,
          context.tenant,
          ticketId,
          {
            kind: 'actor',
            userId: context.userId ?? null,
            canUpdateMaster: async (masterTicketId) => {
              const principalUser = context.user
                ? { ...context.user, tenant: context.tenant }
                : context.userId
                  ? { user_id: context.userId, tenant: context.tenant, user_type: 'internal' as const }
                  : null;
              if (!principalUser) return false;
              if (!(await hasPermission(principalUser as any, 'ticket', 'update', trx))) {
                return false;
              }
              const result = await authorizeTicketRecordSet({
                trx,
                tenant: context.tenant,
                ticketIds: [masterTicketId],
                action: 'update',
                decider: createRestTicketRecordDecider({
                  user: context.user,
                  userId: context.userId,
                  apiKeyId: context.apiKeyId,
                }),
              });
              return result.decisionById.get(masterTicketId)?.allowed === true;
            },
          },
          notificationSuppression,
        );
      }

      // Update ticket updated_at
      await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: ticketId })
        .update({
          updated_by: context.userId,
          updated_at: knex.raw('now()')
        });

      // Get user details for event
      const user = await tenantScopedTable(trx, 'users', context.tenant)
        .select('first_name', 'last_name')
        .where({ user_id: context.userId })
        .first();

      const authorName = user ? `${user.first_name} ${user.last_name}` : 'Unknown User';

      // Map database fields to API response format
      const response = {
        ...comment,
        comment_text: comment.note,
        comment_html: renderTicketRichTextHtml(comment.note),
        created_by: comment.user_id ?? null,
        author_contact_id: comment.contact_id ?? null,
        author_contact_name: null,
        author_contact_email: null,
        email_recipients: readCommentEmailRecipients(comment.metadata),
      };

      const eventPayload = buildTicketCommentAddedPayload({
        tenantId: context.tenant, occurredAt: new Date().toISOString(), ticketId, commentId: comment.comment_id, userId: context.userId,
        comment: { content: comment.note, author: authorName, isInternal: comment.is_internal },
        ...notificationSuppression,
        ...(apiThreadAudience.collaboration_audience
          ? { collaboration_audience: apiThreadAudience.collaboration_audience, thread_id: apiThreadId }
          : {}),
      });
      if (scheduledPublication) {
        if (apiThreadAudience.collaboration_audience) {
          // Keep the audience with the durable intent so the scheduled dispatch cannot widen it.
          await tenantScopedTable(trx, 'comments', context.tenant)
            .where({ comment_id: comment.comment_id })
            .update({ comment_publication_payload: JSON.stringify({ ...eventPayload, commentId: comment.comment_id }) });
        }
        // Never arm the worker before the row is committed; the boot
        // reconciler repairs a post-commit scheduling failure.
        registerAfterCommit(trx, async () => {
          const scheduled = await scheduleBackgroundJobAt(
            SCHEDULED_COMMENT_JOB,
            { tenantId: context.tenant, ticketId, commentId: comment.comment_id },
            scheduledPublication.publishAt,
            { singletonKey: `publish-comment:${comment.comment_id}`, metadata: { scheduledPublishTz: scheduledPublication.timeZone } },
          );
          await tenantScopedTable(knex, 'comments', context.tenant)
            .where({ comment_id: comment.comment_id, publish_state: 'scheduled' })
            .update({ schedule_job_id: scheduled.jobId });
        }, `schedule comment publication ${comment.comment_id}`);
      } else if (isHistoricalComment) {
        // historical import: no live TICKET_COMMENT_ADDED
      } else {
        await persistCommentPublication(trx, { eventType: 'TICKET_COMMENT_ADDED', payload: eventPayload }, publishStoredWorkflowEvent);
      }
      return { response, externalLinks: createdExternalLinks };
    });

    // Intent is persisted; after-commit dispatch and recurring recovery deliver it.

    // Post-commit: announce comment-level inline links. A rolled-back comment
    // create never reaches this point, so no event is emitted for it.
    for (const link of result.externalLinks) {
      await publishExternalLinkEvent('TICKET_EXTERNAL_LINK_ADDED', context.tenant, link, context.userId ?? null);
    }

    return result.response;
  }

  /**
   * Cancel a scheduled (not yet published) comment. Mirrors the web
   * cancelScheduledComment action: cancellation is a retained audit state and
   * the compare-and-set on publish_state races safely against the worker.
   */
  async cancelScheduledComment(
    ticketId: string,
    commentId: string,
    context: ServiceContext
  ): Promise<{ comment_id: string; publish_state: 'canceled' }> {
    const { knex } = await this.getKnex();
    this.assertValidTicketId(ticketId);

    return withTransaction(knex, async (trx) => {
      const existing = await tenantScopedTable(trx, 'comments', context.tenant)
        .where({ comment_id: commentId, ticket_id: ticketId })
        .first();

      if (!existing) {
        throw new NotFoundError('Comment not found');
      }
      if (existing.publish_state !== 'scheduled') {
        throw new ValidationError('Only scheduled comments can be canceled');
      }
      if (existing.user_id !== context.userId && !isMspPrincipalUserType(context.user?.user_type)) {
        throw new ForbiddenError('You can only cancel your own scheduled comments');
      }

      await tenantScopedTable(trx, 'comments', context.tenant)
        .where({ comment_id: commentId, publish_state: 'scheduled' })
        .update({
          publish_state: 'canceled',
          deleted_at: trx.fn.now(),
          schedule_job_id: null,
          updated_at: trx.fn.now(),
        });
      await withdrawCommentAttachments(trx, context.tenant, commentId);
      if (existing.schedule_job_id) {
        await cancelScheduledJob(existing.schedule_job_id, context.tenant);
      }

      await writeTicketActivity(trx, {
        tenant: context.tenant,
        ticketId,
        eventType: 'TICKET_COMMENT_SCHEDULE_CANCELED',
        entityType: TICKET_ACTIVITY_ENTITY.COMMENT,
        entityId: commentId,
        actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: context.userId, viaPrincipalUserId: context.viaPrincipalUserId ?? null },
        source: TICKET_ACTIVITY_SOURCE.API,
        details: { canceled: true },
      });

      return { comment_id: commentId, publish_state: 'canceled' as const };
    });
  }

  /**
   * Update an existing comment. Only the comment author may edit their own
   * comment. Comments with no authoring user (user_id null — e.g. inbound
   * email comments attributed to a contact) have no owner who could ever
   * edit them, so an operator holding the `ticket:update` RBAC permission
   * (which covers updating tickets and their comments) may repair them; the
   * repair is recorded in the comment metadata.
   */
  async updateComment(
    ticketId: string,
    commentId: string,
    data: UpdateTicketCommentData,
    context: ServiceContext
  ): Promise<any> {
    const { knex } = await this.getKnex();

    return withTransaction(knex, async (trx) => {
      const comment = await tenantScopedTable(trx, 'comments', context.tenant)
        .where({ comment_id: commentId, ticket_id: ticketId })
        .first();

      if (!comment) {
        throw new NotFoundError('Comment not found');
      }

      if (comment.is_system_generated) {
        throw new ValidationError('System-generated comments cannot be edited');
      }

      if (comment.actor_reference_id) {
        throw new ValidationError('Qualified comment authors require a collaboration command');
      }

      let operatorRepair = false;
      if (comment.user_id !== context.userId) {
        // Fail closed: the operator path requires a loaded caller user record
        // (the API controller always provides one) and the RBAC permission.
        const canOperatorRepair =
          comment.user_id == null &&
          context.user != null &&
          (await hasApiContextPermission(context, 'ticket', 'update', trx));
        if (!canOperatorRepair) {
          throw new ValidationError('You can only edit your own comments');
        }
        operatorRepair = true;
      }

      const update: Record<string, unknown> = {
        note: data.comment_text,
        updated_at: knex.raw('now()'),
      };
      if (operatorRepair) {
        // Preserve existing metadata (parser results, email threading data,
        // attachments references) and append an attributable audit record.
        const existingMetadata =
          typeof comment.metadata === 'string'
            ? JSON.parse(comment.metadata)
            : comment.metadata ?? {};
        const operatorEdits = Array.isArray(existingMetadata.operatorEdits)
          ? existingMetadata.operatorEdits
          : [];
        update.metadata = {
          ...existingMetadata,
          operatorEdits: [
            ...operatorEdits,
            { userId: context.userId, at: new Date().toISOString() },
          ],
        };
      }

      const [updated] = await tenantScopedTable(trx, 'comments', context.tenant)
        .where({ comment_id: commentId })
        .update(update)
        .returning('*');

      await reconcileCommentAttachments(trx, context.tenant, commentId, context.userId);

      return {
        ...updated,
        comment_text: updated.note,
        comment_html: renderTicketRichTextHtml(updated.note),
        created_by: updated.user_id ?? null,
        author_contact_id: updated.contact_id ?? null,
      };
    });
  }

  /**
   * Search tickets
   */
  async search(searchData: TicketSearchData, context: ServiceContext): Promise<ITicket[]> {
    const { knex } = await this.getKnex();
    const searchStartTime = Date.now();

    const scopedDb = tenantDb(knex, context.tenant);
    let query = tenantScopedTable(knex, 'tickets as t', context.tenant);

    // Client-portal scope applies before any search filters or result limits.
    const clientVisibility = await this.resolveClientTicketVisibility(context);
    if (clientVisibility) {
      query = this.applyClientTicketScope(query, clientVisibility);
    }

    query = scopedDb.tenantJoin(query, 'clients as comp', 't.client_id', 'comp.client_id', { type: 'left' });
    query = scopedDb.tenantJoin(query, 'contacts as cont', 't.contact_name_id', 'cont.contact_name_id', { type: 'left' });
    query = scopedDb.tenantJoin(query, 'statuses as stat', 't.status_id', 'stat.status_id', { type: 'left' });

    // Apply search filters only to fields the caller may read. A hidden default
    // status filter is skipped; explicit hidden filters/search fields match nothing.
    const guard = await createPredicateGuard(knex, context, 'ticket');
    if (!searchData.include_closed && guard.readable('status_is_closed')) {
      query = query.where('stat.is_closed', false);
    }

    if (searchData.status_ids && searchData.status_ids.length > 0) {
      guard.filter(query, 't.status_id', (q, column) => { q.whereIn(column, searchData.status_ids!); });
    }

    if (searchData.priority_ids && searchData.priority_ids.length > 0) {
      guard.filter(query, 't.priority_id', (q, column) => { q.whereIn(column, searchData.priority_ids!); });
    }

    if (searchData.client_ids && searchData.client_ids.length > 0) {
      guard.filter(query, 't.client_id', (q, column) => { q.whereIn(column, searchData.client_ids!); });
    }

    if (searchData.assigned_to_ids && searchData.assigned_to_ids.length > 0) {
      guard.filter(query, 't.assigned_to', (q, column) => { q.whereIn(column, searchData.assigned_to_ids!); });
    }

    // Apply search query
    const searchFields = searchData.fields || ['title', 'ticket_number'];
    const searchColumns = guard.columns(searchFields.map((field) => field === 'client_name'
      ? { column: 'comp.client_name', field }
      : field === 'contact_name'
        ? { column: 'cont.full_name', field }
        : { column: `t.${field}`, field }));
    const searchOrigin = searchFields.includes('ticket_number') && guard.readable('source_ticket_number');
    if (!searchColumns.length && !searchOrigin) query.whereRaw('1 = 0');
    else query.where((match) => {
      for (const column of searchColumns) match.orWhereILike(column, `%${searchData.query}%`);
      if (searchOrigin) match.orWhereExists(ticketOriginSearch(knex, context.tenant, `%${searchData.query}%`, Boolean(clientVisibility)));
    });

    // Execute query
    const tickets = await query
      .select(
        't.*',
        'comp.client_name',
        'cont.full_name as contact_name',
        'stat.name as status_name',
        'stat.is_closed as status_is_closed'
      )
      .limit(searchData.limit || 25)
      .orderBy('t.entered_at', 'desc');

    const searchDuration = Date.now() - searchStartTime;

    // Track search analytics
    analytics.capture(AnalyticsEvents.TICKET_SEARCHED, {
      query_length: searchData.query.length,
      search_fields: searchFields,
      filters_used: {
        status: !!searchData.status_ids?.length,
        priority: !!searchData.priority_ids?.length,
        client: !!searchData.client_ids?.length,
        assigned_to: !!searchData.assigned_to_ids?.length,
        include_closed: searchData.include_closed,
      },
      result_count: tickets.length,
      limit: searchData.limit || 25,
    }, context.userId);

    // Track search performance - commented out due to removed performanceTracker
    // performanceTracker.trackSearchPerformance(
    //   'ticket',
    //   searchData.query,
    //   tickets.length,
    //   searchDuration,
    //   context.userId,
    //   {
    //     search_complexity: searchFields.length,
    //     filter_count: Object.values({
    //       status: !!searchData.status_ids?.length,
    //       priority: !!searchData.priority_ids?.length,
    //       client: !!searchData.client_ids?.length,
    //       assigned_to: !!searchData.assigned_to_ids?.length,
    //     }).filter(Boolean).length
    //   }
    // );

    return tickets as ITicket[];
  }

  /**
   * Get ticket statistics
   */
  async getTicketStats(context: ServiceContext): Promise<any> {
    const { knex } = await this.getKnex();
    const scopedDb = tenantDb(knex, context.tenant);

    // A client-portal context must never reach this unscoped tenant aggregate;
    // API stats for client subjects are derived from the already-scoped list
    // path in the controller.
    if ((await this.resolveClientTicketVisibility(context)) !== null) {
      throw new ForbiddenError('Permission denied: client statistics are scoped to the list path');
    }

    const [
      totalStats,
      statusStats,
      priorityStats,
      categoryStats,
      boardStats,
      timeStats
    ] = await Promise.all([
      // Total and basic counts
      tenantScopedTable(knex, 'tickets as t', context.tenant)
        .modify((q) => scopedDb.tenantJoin(q, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' }))
        .select(
          knex.raw('COUNT(*) as total_tickets'),
          knex.raw('COUNT(CASE WHEN s.is_closed = false THEN 1 END) as open_tickets'),
          knex.raw('COUNT(CASE WHEN s.is_closed = true THEN 1 END) as closed_tickets'),
          knex.raw('COUNT(CASE WHEN t.assigned_to IS NULL THEN 1 END) as unassigned_tickets')
        )
        .first(),

      // Tickets by status
      tenantScopedTable(knex, 'tickets as t', context.tenant)
        .modify((q) => scopedDb.tenantJoin(q, 'statuses as s', 't.status_id', 's.status_id', { type: 'left' }))
        .groupBy('s.status_id', 's.name')
        .select('s.status_id', 's.name as status_name', knex.raw('COUNT(*) as count')),

      // Tickets by priority
      tenantScopedTable(knex, 'tickets as t', context.tenant)
        .modify((q) => scopedDb.tenantJoin(q, 'priorities as p', 't.priority_id', 'p.priority_id', { type: 'left' }))
        .groupBy('p.priority_name')
        .select('p.priority_name', knex.raw('COUNT(*) as count')),

      // Tickets by category
      tenantScopedTable(knex, 'tickets as t', context.tenant)
        .modify((q) => scopedDb.tenantJoin(q, 'categories as c', 't.category_id', 'c.category_id', { type: 'left' }))
        .whereNotNull('t.category_id')
        .groupBy('c.category_name')
        .select('c.category_name', knex.raw('COUNT(*) as count')),

      // Tickets by board
      tenantScopedTable(knex, 'tickets as t', context.tenant)
        .modify((q) => scopedDb.tenantJoin(q, 'boards as ch', 't.board_id', 'ch.board_id', { type: 'left' }))
        .groupBy('ch.board_name')
        .select('ch.board_name', knex.raw('COUNT(*) as count')),

      // Time-based statistics
      tenantScopedTable(knex, 'tickets', context.tenant)
        .select(
          knex.raw("COUNT(CASE WHEN entered_at >= CURRENT_DATE THEN 1 END) as tickets_created_today"),
          knex.raw("COUNT(CASE WHEN entered_at >= CURRENT_DATE - INTERVAL '7 days' THEN 1 END) as tickets_created_this_week"),
          knex.raw("COUNT(CASE WHEN entered_at >= CURRENT_DATE - INTERVAL '30 days' THEN 1 END) as tickets_created_this_month")
        )
        .first()
    ]);

    return {
      total_tickets: parseInt(totalStats.total_tickets),
      open_tickets: parseInt(totalStats.open_tickets),
      closed_tickets: parseInt(totalStats.closed_tickets),
      unassigned_tickets: parseInt(totalStats.unassigned_tickets),
      overdue_tickets: 0, // Would need SLA configuration to calculate
      tickets_by_status: statusStats.reduce((acc: any, row: any) => {
        const key = row.status_id || row.status_name || 'unknown';
        acc[key] = parseInt(row.count);
        return acc;
      }, {}),
      tickets_by_priority: priorityStats.reduce((acc: any, row: any) => {
        acc[row.priority_name] = parseInt(row.count);
        return acc;
      }, {}),
      tickets_by_category: categoryStats.reduce((acc: any, row: any) => {
        acc[row.category_name] = parseInt(row.count);
        return acc;
      }, {}),
      tickets_by_board: boardStats.reduce((acc: any, row: any) => {
        acc[row.board_name] = parseInt(row.count);
        return acc;
      }, {}),
      average_resolution_time: null, // Would need to calculate from closed tickets
      tickets_created_today: parseInt(timeStats.tickets_created_today),
      tickets_created_this_week: parseInt(timeStats.tickets_created_this_week),
      tickets_created_this_month: parseInt(timeStats.tickets_created_this_month)
    };
  }

  /**
   * Apply ticket-specific filters
   */
  private applyTicketFilters(query: Knex.QueryBuilder, filters: TicketFilterData, knex: Knex, tenant: string, guard: PredicateGuard, publicOnly = false): Knex.QueryBuilder {
    const scopedDb = tenantDb(knex, tenant);

    // external_system + external_id must match the SAME external-link row when
    // both are supplied; separate EXISTS clauses would let a ticket with
    // github/42 and jira/99 match github + 99.
    const externalSystem = filters.external_system;
    const externalId = filters.external_id;
    if (externalSystem || externalId) {
      const externalLinkSubquery = scopedDb.subquery('external_entity_links as eel')
        .select('*')
        .whereRaw('eel.tenant = t.tenant')
        .whereRaw('eel.ticket_id = t.ticket_id')
        .andWhere('eel.entity_type', 'ticket');
      if (externalSystem) {
        externalLinkSubquery.andWhere('eel.system', externalSystem);
      }
      if (externalId) {
        externalLinkSubquery.andWhere('eel.external_id', externalId);
      }
      query.whereExists(externalLinkSubquery);
    }
    const handledExternalFilters = new Set(['external_system', 'external_id']);

    Object.entries(filters).forEach(([key, value]) => {
      if (value === undefined || value === null) return;
      if (handledExternalFilters.has(key)) return;

      const responseField = TICKET_FILTER_RESPONSE_FIELD[key];
      if (responseField && !guard.readable(responseField)) {
        query.whereRaw('1 = 0');
        return;
      }

      switch (key) {
        case 'title':
          query.whereILike('t.title', `%${value}%`);
          break;
        case 'ticket_number':
          query.whereILike('t.ticket_number', `%${value}%`);
          break;
        case 'category_id':
        case 'subcategory_id': {
          const category = sameCategoryOrStandardCopy('t', key, [value as string], tenant);
          query.whereRaw(category.sql, category.bindings);
          break;
        }
        case 'board_id':
        case 'client_id':
        case 'location_id':
        case 'contact_name_id':
        case 'status_id':
        case 'status_ids':
        case 'entered_by':
        case 'assigned_to':
        case 'priority_id':
          if (key === 'status_ids') {
            if (Array.isArray(value) && value.length > 0) {
              query.whereIn('t.status_id', value);
            }
            break;
          }
          query.where(`t.${key}`, value);
          break;
        case 'is_open':
          if (value) {
            query.whereExists(
              scopedDb.subquery('statuses as s')
                .select('*')
                .whereRaw('s.tenant = t.tenant')
                .whereRaw('s.status_id = t.status_id')
                .andWhere('s.is_closed', false)
            );
          }
          break;
        case 'is_closed':
          if (value) {
            query.whereExists(
              scopedDb.subquery('statuses as s')
                .select('*')
                .whereRaw('s.tenant = t.tenant')
                .whereRaw('s.status_id = t.status_id')
                .andWhere('s.is_closed', true)
            );
          }
          break;
        case 'response_state':
          query.where('t.response_state', value);
          break;
        case 'has_assignment':
          if (value) {
            query.whereNotNull('t.assigned_to');
          } else {
            query.whereNull('t.assigned_to');
          }
          break;
        case 'search': {
          const searchColumns = guard.columns(this.searchableFields.map((field) => ({ column: `t.${field}`, field })));
          const searchClient = guard.readable('client_name');
          const searchOrigin = guard.readable('source_ticket_number');
          if (searchColumns.length === 0 && !searchClient && !searchOrigin) {
            query.whereRaw('1 = 0');
            break;
          }
          query.where((subQuery) => {
            searchColumns.forEach((column) => subQuery.orWhereILike(column, `%${value}%`));
            if (searchOrigin) subQuery.orWhereExists(ticketOriginSearch(knex, tenant, `%${value}%`, publicOnly));
            if (searchClient) {
              subQuery.orWhereExists(
                scopedDb.subquery('clients as c')
                  .select('*')
                  .whereRaw('c.tenant = t.tenant')
                  .whereRaw('c.client_id = t.client_id')
                  .andWhereILike('c.client_name', `%${value}%`)
              );
            }
          });
          break;
        }
        case 'client_name':
          query.whereExists(
            scopedDb.subquery('clients as c')
              .select('*')
              .whereRaw('c.tenant = t.tenant')
              .whereRaw('c.client_id = t.client_id')
              .andWhere('c.client_name', value)
          );
          break;
        case 'contact_name':
          query.whereExists(
            scopedDb.subquery('contacts as cn')
              .select('*')
              .whereRaw('cn.tenant = t.tenant')
              .whereRaw('cn.contact_name_id = t.contact_name_id')
              .andWhere('cn.full_name', value)
          );
          break;
        case 'board_name':
          query.whereExists(
            scopedDb.subquery('boards as b')
              .select('*')
              .whereRaw('b.tenant = t.tenant')
              .whereRaw('b.board_id = t.board_id')
              .andWhere('b.board_name', value)
          );
          break;
        case 'category_name':
          query.whereExists(
            scopedDb.subquery('categories as cat')
              .select('*')
              .whereRaw('cat.tenant = t.tenant')
              .whereRaw('cat.category_id = t.category_id')
              .andWhere('cat.category_name', value)
          );
          break;
        case 'tags':
          if (Array.isArray(value) && value.length > 0) {
            const tagTexts = (value as string[]).map(tag => tag.toLowerCase());
            const tagSubquery = scopedDb.subquery('tag_mappings as tm')
              .select('*')
              .whereRaw('tm.tenant = t.tenant')
              .whereRaw('tm.tagged_id = t.ticket_id')
              .andWhere('tm.tagged_type', 'ticket')
              .whereRaw(
                `LOWER(td.tag_text) IN (${tagTexts.map(() => '?').join(', ')})`,
                tagTexts
              );
            scopedDb.tenantJoin(tagSubquery, 'tag_definitions as td', 'tm.tag_id', 'td.tag_id');
            query.whereExists(tagSubquery);
          }
          break;
        case 'updated_from':
          query.whereRaw('COALESCE(t.updated_at, t.entered_at) >= ?', [value]);
          break;
        case 'updated_to':
          query.whereRaw('COALESCE(t.updated_at, t.entered_at) <= ?', [value]);
          break;
        case 'priority_name':
          query.whereExists(
            scopedDb.subquery('priorities as p')
              .select('*')
              .whereRaw('p.tenant = t.tenant')
              .whereRaw('p.priority_id = t.priority_id')
              .andWhere('p.priority_name', value)
          );
          break;
        case 'status_name':
          query.whereExists(
            scopedDb.subquery('statuses as s')
              .select('*')
              .whereRaw('s.tenant = t.tenant')
              .whereRaw('s.status_id = t.status_id')
              .andWhere('s.name', value)
          );
          break;
        case 'entered_from':
          query.where('t.entered_at', '>=', value);
          break;
        case 'entered_to':
          query.where('t.entered_at', '<=', value);
          break;
        case 'closed_from':
          query.where('t.closed_at', '>=', value);
          break;
        case 'closed_to':
          query.where('t.closed_at', '<=', value);
          break;
        case 'created_from':
          query.where('t.entered_at', '>=', value);
          break;
        case 'created_to':
          query.where('t.entered_at', '<=', value);
          break;
        case 'bundle_view':
          if (value === 'bundled') {
            query.whereNull('t.master_ticket_id');
          }
          break;
      }
    });

    return query;
  }

  /**
   * Handle tag associations
   */
  private async handleTags(
    ticketId: string,
    tags: string[],
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    // Tags are now handled through tag_definitions and tag_mappings tables
    // This is a placeholder - implement proper tag mapping if needed
    // For now, we'll skip tag handling to avoid referencing non-existent ticket_tags table
    console.log('Tag handling not implemented for normalized tag system:', tags);
  }

  /**
   * Safely publish events
   */
  private async safePublishEvent<T extends WorkflowCatalogEventType>(
    eventType: T,
    context: ServiceContext,
    payload: BuiltWorkflowPayload<T>,
    idempotencyKey?: string
  ): Promise<void> {
    await this.safePublish(eventType, () =>
      publishWorkflowEvent({ eventType, payload, ctx: this.publishContext(context), idempotencyKey })
    );
  }

  /** Events with no workflow catalog entry (TICKET_DELETED). */
  private async safePublishNonCatalogEvent(
    eventType: 'TICKET_DELETED',
    context: ServiceContext,
    payload: Record<string, unknown>
  ): Promise<void> {
    await this.safePublish(eventType, () =>
      publishNonCatalogWorkflowEvent({ eventType, payload, ctx: this.publishContext(context) })
    );
  }

  private publishContext(context: ServiceContext) {
    return {
      tenantId: context.tenant,
      actor: context.userId
        ? ({ actorType: 'USER', actorUserId: context.userId } as const)
        : ({ actorType: 'SYSTEM' } as const),
    };
  }

  private async safePublish(eventType: string, publish: () => Promise<void>): Promise<void> {
    if (process.env.E2E_SKIP_APP_INIT === 'true') {
      return;
    }

    try {
      await publish();
    } catch (error) {
      console.error(`Failed to publish ${eventType} event:`, error);
    }
  }

  // -------------------------------------------------------------------------
  // Ticket bundling
  //
  // Mirrors the behaviour of the in-app bundle server actions
  // (packages/tickets/src/actions/ticketBundleActions.ts) for the public REST
  // surface. Permission is enforced by the controller (ticket:update / :read);
  // these methods own tenant-scoped persistence, invariants, and workflow events.
  // -------------------------------------------------------------------------

  private async findBundleMasterIds(trx: Knex.Transaction, tenant: string, ticketIds: string[]): Promise<string[]> {
    if (ticketIds.length === 0) return [];
    const rows = await tenantScopedTable(trx, 'tickets', tenant)
      .distinct('master_ticket_id')
      .whereIn('master_ticket_id', ticketIds);
    return rows.map((r: any) => r.master_ticket_id).filter(Boolean);
  }

  private throwBundleAttachFailure(
    failure: BundleAttachFailure,
    options?: { masterIsChildMessage?: string }
  ): never {
    switch (failure.code) {
      case 'no_children':
        throw new ValidationError('No child tickets provided.');
      case 'master_not_found':
        throw new NotFoundError('Master ticket not found.');
      case 'child_not_found':
        throw new NotFoundError(`Child ticket not found: ${failure.childTicketId}`);
      case 'master_is_child':
        throw new ValidationError(
          options?.masterIsChildMessage ?? 'Cannot select a child ticket as the master.'
        );
      case 'already_bundled': {
        const label = failure.childTicketNumber || failure.childTicketId || '';
        throw new ConflictError(`Ticket is already bundled: ${label}`);
      }
      case 'children_are_masters': {
        const numbers = failure.ticketNumbers ?? [];
        const listText = numbers.length > 0 ? numbers.join(', ') : '';
        const prefix = numbers.length === 1
          ? `Ticket ${listText} is already a bundle master`
          : `Tickets ${listText} are already bundle masters`;
        throw new ConflictError(
          `${prefix} and cannot be added as children. Unbundle them first, or use one of them as the master.`
        );
      }
      case 'choice_required': {
        const choices = (failure.allowedChoices ?? []).join(', ');
        throw new ConflictError(
          `The bundle master is closed. Retry with on_closed_master set to one of: ${choices}.`,
        );
      }
      case 'choice_not_allowed': {
        const choices = (failure.allowedChoices ?? []).join(', ');
        throw new ValidationError(
          `The requested on_closed_master choice is not allowed for this master. Use one of: ${choices}.`,
        );
      }
      case 'choice_on_open_master':
        throw new ValidationError(
          'on_closed_master only applies when the bundle master is closed.',
        );
      case 'close_rule_failed': {
        const details = (failure.closeRuleFailures ?? []).map((f) => ({
          path: ['on_closed_master'],
          message: f.message,
        }));
        throw new ValidationError(
          'The bundled child cannot be closed because the board close rules are not satisfied.',
          details,
        );
      }
      case 'reopen_unavailable':
        throw new ConflictError(
          'The master cannot be reopened because no open ticket status is configured.',
        );
    }
  }

  private registerBundlePublications(
    trx: Knex.Transaction,
    context: ServiceContext,
    publications: BundleAfterCommitPublication[]
  ): void {
    for (const publication of publications) {
      registerAfterCommit(
        trx,
        () =>
          publishBundleAfterCommitPublication(publication, (event) =>
            this.safePublishEvent(event.eventType, context, event.payload, event.idempotencyKey)
          ),
        `${publication.eventType} bundle-attach`
      );
    }
  }

  private hasServicePrincipal(context: ServiceContext): boolean {
    return Boolean(
      (typeof context.user?.user_id === 'string' && context.user.user_id.length > 0) ||
      (typeof context.apiKeyId === 'string' && context.apiKeyId.trim().length > 0) ||
      (typeof context.userId === 'string' && context.userId.length > 0)
    );
  }

  private resolveBundlePropagationAuthorizer(
    context: ServiceContext,
    options: {
      authorizeBundleChildren?: (
        writeSet: ReadonlyArray<{ ticket_id: string }>,
        trx: Knex.Transaction
      ) => Promise<void>;
    },
    trx: Knex.Transaction
  ): ((writeSet: ReadonlyArray<{ ticket_id: string }>) => Promise<void>) | undefined {
    if (options.authorizeBundleChildren) {
      return (writeSet) => options.authorizeBundleChildren!(writeSet, trx);
    }
    if (!this.hasServicePrincipal(context)) {
      return undefined;
    }
    const decider = createRestTicketRecordDecider({
      user: context.user,
      userId: context.userId,
      apiKeyId: context.apiKeyId,
    });
    return async (writeSet) => {
      await assertAllTicketsAllowed({
        trx,
        tenant: context.tenant,
        ticketIds: writeSet.map((child) => child.ticket_id),
        action: 'update',
        decider,
        lock: true,
        createDeniedError: () => new ForbiddenError(BUNDLE_PROPAGATION_AUTHORITY_MESSAGE),
      });
    };
  }

  private async projectBundleConfirmationPreviewChildren(
    trx: Knex.Transaction,
    context: ServiceContext,
    preview: {
      affectedChildren: BundlePropagationChild[];
      unaffectedChildren: BundlePropagationUnaffectedChild[];
    }
  ): Promise<{
    affectedChildren: BundlePropagationChild[];
    unaffectedChildren: BundlePropagationUnaffectedChild[];
  }> {
    if (!this.hasServicePrincipal(context)) {
      return preview;
    }
    const allIds = Array.from(
      new Set([
        ...preview.affectedChildren.map((child) => child.ticket_id),
        ...preview.unaffectedChildren.map((child) => child.ticket_id),
      ])
    );
    if (allIds.length === 0) {
      return preview;
    }
    const decider = createRestTicketRecordDecider({
      user: context.user,
      userId: context.userId,
      apiKeyId: context.apiKeyId,
    });
    const allowed = await filterAllowedTickets({
      trx,
      tenant: context.tenant,
      ticketIds: allIds,
      action: 'read',
      decider,
    });
    const redactionsById = new Map<string, readonly string[]>(
      allowed.map(({ row, redactedFields }) => [row.ticket_id, redactedFields])
    );
    const projectList = <T extends BundlePropagationChild>(items: T[]): T[] => {
      const out: T[] = [];
      for (const item of items) {
        const redactedFields = redactionsById.get(item.ticket_id);
        if (!redactedFields) continue;
        const policy = createRecordProjectionPolicy(redactedFields, TICKET_RECORD_SOURCE);
        const projected = policy.project(item as unknown as Record<string, unknown>, TICKET_RECORD_SOURCE);
        if (projected !== null) {
          out.push(projected as unknown as T);
        }
      }
      return out;
    };
    return {
      affectedChildren: projectList(preview.affectedChildren),
      unaffectedChildren: projectList(preview.unaffectedChildren),
    };
  }

  private resolveBundleMutationAuthorizer(
    context: ServiceContext,
    options?: BundleMutationOptions
  ): (trx: Knex.Transaction, ticketIds: readonly string[]) => Promise<void> {
    if (options?.authorizeTickets) {
      return options.authorizeTickets;
    }
    if (!this.hasServicePrincipal(context)) {
      return async () => undefined;
    }
    const decider = createRestTicketRecordDecider({
      user: context.user,
      userId: context.userId,
      apiKeyId: context.apiKeyId,
    });
    return async (trx: Knex.Transaction, ticketIds: readonly string[]) => {
      await assertAllTicketsAllowed({
        trx,
        tenant: context.tenant,
        ticketIds,
        action: 'update',
        decider,
        lock: true,
        createDeniedError: () => new NotFoundError('Ticket not found'),
      });
    };
  }

  async bundleTickets(
    context: ServiceContext,
    params: {
      masterTicketId: string;
      childTicketIds: string[];
      mode: BundleMode;
      onClosedMaster?: ClosedMasterChoice;
    },
    options?: BundleMutationOptions
  ): Promise<{ masterTicketId: string; childTicketIds: string[]; mode: BundleMode }> {
    const uniqueChildIds = Array.from(new Set(params.childTicketIds)).filter((id) => id !== params.masterTicketId);
    if (uniqueChildIds.length === 0) {
      throw new ValidationError('Select at least one child ticket different from the master.');
    }

    const authorizeTickets = this.resolveBundleMutationAuthorizer(context, options);
    const { knex } = await this.getKnex();
    const occurredAt = new Date().toISOString();
    try {
      return await withTransaction(knex, async (trx) => {
        const attached = await attachChildrenToBundle(trx, context.tenant, {
          masterTicketId: params.masterTicketId,
          childTicketIds: uniqueChildIds,
          mode: params.mode,
          choice: params.onClosedMaster ?? null,
          actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: context.userId, viaPrincipalUserId: context.viaPrincipalUserId ?? null },
          source: TICKET_ACTIVITY_SOURCE.API,
          occurredAt,
          mergedReason: `bundle:${params.mode}`,
          authorizeTickets: (ticketIds) => authorizeTickets(trx, ticketIds),
        });
        if (attached.ok === false) {
          this.throwBundleAttachFailure(attached, {
            masterIsChildMessage: 'Cannot select a child ticket as the master.',
          });
        }
        this.registerBundlePublications(trx, context, attached.value.publications);
        return {
          masterTicketId: attached.value.masterTicketId,
          childTicketIds: attached.value.childTicketIds,
          mode: params.mode,
        };
      });
    } catch (error) {
      if (error instanceof BundleConcurrentModificationError) {
        throw new ConflictError(error.message);
      }
      throw error;
    }
  }

  async addBundleChildren(
    context: ServiceContext,
    params: {
      masterTicketId: string;
      childTicketIds: string[];
      onClosedMaster?: ClosedMasterChoice;
    },
    options?: BundleMutationOptions
  ): Promise<{ masterTicketId: string; childTicketIds: string[] }> {
    const childIds = Array.from(new Set(params.childTicketIds)).filter((id) => id !== params.masterTicketId);
    if (childIds.length === 0) {
      throw new ValidationError('No child tickets provided.');
    }

    const authorizeTickets = this.resolveBundleMutationAuthorizer(context, options);
    const { knex } = await this.getKnex();
    const occurredAt = new Date().toISOString();
    try {
      return await withTransaction(knex, async (trx) => {
        const attached = await attachChildrenToBundle(trx, context.tenant, {
          masterTicketId: params.masterTicketId,
          childTicketIds: childIds,
          choice: params.onClosedMaster ?? null,
          actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: context.userId, viaPrincipalUserId: context.viaPrincipalUserId ?? null },
          source: TICKET_ACTIVITY_SOURCE.API,
          occurredAt,
          mergedReason: 'bundle:added_children',
          authorizeTickets: (ticketIds) => authorizeTickets(trx, ticketIds),
        });
        if (attached.ok === false) {
          this.throwBundleAttachFailure(attached, {
            masterIsChildMessage: 'Cannot add children to a bundled child ticket.',
          });
        }
        this.registerBundlePublications(trx, context, attached.value.publications);
        return {
          masterTicketId: attached.value.masterTicketId,
          childTicketIds: attached.value.childTicketIds,
        };
      });
    } catch (error) {
      if (error instanceof BundleConcurrentModificationError) {
        throw new ConflictError(error.message);
      }
      throw error;
    }
  }

  async promoteBundleMaster(
    context: ServiceContext,
    params: { oldMasterTicketId: string; newMasterTicketId: string },
    options?: BundleMutationOptions
  ): Promise<{ oldMasterTicketId: string; newMasterTicketId: string }> {
    if (params.oldMasterTicketId === params.newMasterTicketId) {
      throw new ValidationError('New master ticket must be different from the current master.');
    }

    const authorizeTickets = this.resolveBundleMutationAuthorizer(context, options);
    const { knex } = await this.getKnex();
    const result = await withTransaction(knex, async (trx) => {
      const existingChildren = (await tenantScopedTable(trx, 'tickets', context.tenant)
        .select('ticket_id')
        .where({ master_ticket_id: params.oldMasterTicketId })
        .orderBy('ticket_id', 'asc')) as Array<{ ticket_id: string }>;
      await authorizeTickets(trx, [
        params.oldMasterTicketId,
        params.newMasterTicketId,
        ...existingChildren.map((row) => row.ticket_id),
      ]);

      const oldMaster = await tenantScopedTable(trx, 'tickets', context.tenant)
        .select('ticket_id', 'master_ticket_id')
        .where({ ticket_id: params.oldMasterTicketId })
        .first();
      if (!oldMaster) throw new NotFoundError('Old master ticket not found');
      if (oldMaster.master_ticket_id) throw new ValidationError('Old master ticket is not a master');

      const newMaster = await tenantScopedTable(trx, 'tickets', context.tenant)
        .select('ticket_id', 'master_ticket_id')
        .where({ ticket_id: params.newMasterTicketId })
        .first();
      if (!newMaster) throw new NotFoundError('New master ticket not found');
      if (newMaster.master_ticket_id !== params.oldMasterTicketId) {
        throw new ValidationError('New master ticket must be a child of the current master');
      }

      const promotedMasterConflicts = await this.findBundleMasterIds(trx, context.tenant, [params.newMasterTicketId]);
      if (promotedMasterConflicts.length > 0) {
        throw new ConflictError('Promoted ticket already has children of its own.');
      }

      const now = new Date().toISOString();

      const settings = await tenantScopedTable(trx, 'ticket_bundle_settings', context.tenant)
        .where({ master_ticket_id: params.oldMasterTicketId })
        .first();
      if (settings) {
        await tenantScopedTable(trx, 'ticket_bundle_settings', context.tenant)
          .where({ master_ticket_id: params.oldMasterTicketId })
          .delete();
        await tenantScopedTable(trx, 'ticket_bundle_settings', context.tenant)
          .insert({ ...settings, master_ticket_id: params.newMasterTicketId })
          .onConflict(['tenant', 'master_ticket_id'])
          .merge({ mode: settings.mode, reopen_on_child_reply: settings.reopen_on_child_reply });
      }

      await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ master_ticket_id: params.oldMasterTicketId })
        .andWhereNot({ ticket_id: params.newMasterTicketId })
        .update({ master_ticket_id: params.newMasterTicketId, updated_by: context.userId, updated_at: now });

      await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: params.newMasterTicketId })
        .update({ master_ticket_id: null, updated_by: context.userId, updated_at: now });

      await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: params.oldMasterTicketId })
        .update({ master_ticket_id: params.newMasterTicketId, updated_by: context.userId, updated_at: now });

      return { oldMasterTicketId: params.oldMasterTicketId, newMasterTicketId: params.newMasterTicketId };
    });

    await this.safePublishEvent('TICKET_MERGED', context, buildTicketMergedPayload({
      sourceTicketId: result.oldMasterTicketId,
      targetTicketId: result.newMasterTicketId,
      mergedAt: new Date().toISOString(),
      reason: 'bundle:promote_master',
    }));

    return result;
  }

  async updateBundleSettings(
    context: ServiceContext,
    params: {
      masterTicketId: string;
      mode?: BundleMode;
      reopenOnChildReply?: boolean;
      /** Required when switching a bundle with a closed master to sync_updates. */
      onClosedMaster?: ClosedMasterChoice;
    },
    options?: BundleMutationOptions
  ): Promise<{ master_ticket_id: string; mode: BundleMode; reopen_on_child_reply: boolean }> {
    const authorizeTickets = this.resolveBundleMutationAuthorizer(context, options);
    const { knex } = await this.getKnex();
    const occurredAt = new Date().toISOString();

    return withTransaction(knex, async (trx) => {
      const changed = await changeBundleSettings(trx, context.tenant, {
        masterTicketId: params.masterTicketId,
        mode: params.mode,
        reopenOnChildReply: params.reopenOnChildReply,
        choice: params.onClosedMaster ?? null,
        actor: { actorType: TICKET_ACTIVITY_ACTOR.USER, userId: context.userId, viaPrincipalUserId: context.viaPrincipalUserId ?? null },
        source: TICKET_ACTIVITY_SOURCE.API,
        occurredAt,
        authorizeTickets: (ticketIds) => authorizeTickets(trx, ticketIds),
      });
      if (changed.ok === false) {
        if (changed.code === 'settings_not_found') throw new NotFoundError('Bundle settings not found');
        this.throwBundleAttachFailure(changed);
      }
      this.registerBundlePublications(trx, context, changed.value.publications);
      return changed.value.settings;
    });
  }

  async removeBundleChild(
    context: ServiceContext,
    params: { masterTicketId?: string; childTicketId: string },
    options?: BundleMutationOptions
  ): Promise<{ masterTicketId: string; childTicketId: string; remainingChildren: number }> {
    const authorizeTickets = this.resolveBundleMutationAuthorizer(context, options);
    const { knex } = await this.getKnex();
    const result = await withTransaction(knex, async (trx) => {
      const child = await tenantScopedTable(trx, 'tickets', context.tenant)
        .select('ticket_id', 'master_ticket_id')
        .where({ ticket_id: params.childTicketId })
        .first();

      // Authorize child, path master (when supplied), and actual owning master
      // before any invariant check or write.
      const affectedIds = [
        params.childTicketId,
        ...(params.masterTicketId ? [params.masterTicketId] : []),
        ...(child?.master_ticket_id ? [child.master_ticket_id as string] : []),
      ];
      await authorizeTickets(trx, affectedIds);

      if (!child) throw new NotFoundError('Ticket not found');
      if (params.masterTicketId && child.master_ticket_id !== params.masterTicketId) {
        throw new NotFoundError('Ticket not found');
      }
      if (!child.master_ticket_id) throw new ValidationError('Ticket is not bundled');

      const masterTicketId = child.master_ticket_id;

      await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ ticket_id: params.childTicketId })
        .update({ master_ticket_id: null, updated_by: context.userId, updated_at: new Date().toISOString() });

      await revertBundlePropagationForChild(trx, context.tenant, params.childTicketId, context.userId);

      const [{ count }] = await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ master_ticket_id: masterTicketId })
        .count('ticket_id as count');
      const remaining = Number.parseInt(String(count), 10) || 0;
      if (remaining === 0) {
        await tenantScopedTable(trx, 'ticket_bundle_settings', context.tenant)
          .where({ master_ticket_id: masterTicketId })
          .delete();
      }

      return { masterTicketId, childTicketId: params.childTicketId, remainingChildren: remaining };
    });

    await this.safePublishEvent('TICKET_SPLIT', context, buildTicketSplitPayload({
      originalTicketId: result.masterTicketId,
      newTicketIds: [result.childTicketId],
      splitAt: new Date().toISOString(),
      reason: 'bundle:remove_child',
    }));

    return result;
  }

  async unbundleMaster(
    context: ServiceContext,
    params: { masterTicketId: string },
    options?: BundleMutationOptions
  ): Promise<{ masterTicketId: string; childTicketIds: string[] }> {
    const authorizeTickets = this.resolveBundleMutationAuthorizer(context, options);
    const { knex } = await this.getKnex();
    const result = await withTransaction(knex, async (trx) => {
      const existingChildren = (await tenantScopedTable(trx, 'tickets', context.tenant)
        .select('ticket_id')
        .where({ master_ticket_id: params.masterTicketId })
        .orderBy('ticket_id', 'asc')) as Array<{ ticket_id: string }>;
      await authorizeTickets(trx, [
        params.masterTicketId,
        ...existingChildren.map((row) => row.ticket_id),
      ]);

      const master = await tenantScopedTable(trx, 'tickets', context.tenant)
        .select('ticket_id', 'master_ticket_id')
        .where({ ticket_id: params.masterTicketId })
        .first();
      if (!master) throw new NotFoundError('Master ticket not found');
      if (master.master_ticket_id) throw new ValidationError('Cannot unbundle from a child ticket id');

      const childTicketRows = await tenantScopedTable(trx, 'tickets', context.tenant)
        .select('ticket_id')
        .where({ master_ticket_id: params.masterTicketId });
      const childTicketIds = childTicketRows.map((r: any) => r.ticket_id);

      await tenantScopedTable(trx, 'tickets', context.tenant)
        .where({ master_ticket_id: params.masterTicketId })
        .update({ master_ticket_id: null, updated_by: context.userId, updated_at: new Date().toISOString() });

      await revertBundlePropagationsForMaster(trx, context.tenant, params.masterTicketId, context.userId);

      await tenantScopedTable(trx, 'ticket_bundle_settings', context.tenant)
        .where({ master_ticket_id: params.masterTicketId })
        .delete();

      return { masterTicketId: params.masterTicketId, childTicketIds };
    });

    if (result.childTicketIds.length > 0) {
      await this.safePublishEvent('TICKET_SPLIT', context, buildTicketSplitPayload({
        originalTicketId: result.masterTicketId,
        newTicketIds: result.childTicketIds,
        splitAt: new Date().toISOString(),
        reason: 'bundle:unbundle_master',
      }));
    }

    return result;
  }

  private markAuthorizedBundleView(view: BundleView): BundleView {
    Object.defineProperty(view, BUNDLE_VIEW_AUTHORIZED_MARK, { value: true, enumerable: false });
    return view;
  }

  async getBundle(
    context: ServiceContext,
    ticketId: string,
    options?: GetBundleOptions
  ): Promise<BundleView> {
    const { knex } = await this.getKnex();
    const memberColumns = ['ticket_id', 'ticket_number', 'title', 'status_id', 'client_id'] as const;

    const hasPrincipal = Boolean(
      (typeof context.user?.user_id === 'string' && context.user.user_id.length > 0) ||
      (typeof context.apiKeyId === 'string' && context.apiKeyId.trim().length > 0) ||
      (typeof context.userId === 'string' && context.userId.length > 0)
    );

    return withTransaction(knex, async (trx) => {
      let applyAuthSql: ((query: TenantScopedQuery, alias?: string) => void) | null | 'unrestricted';

      if (options && 'applyAuthorization' in options) {
        applyAuthSql = options.applyAuthorization ?? null;
      } else if (!hasPrincipal) {
        applyAuthSql = 'unrestricted';
      } else {
        const requestCache = new RequestLocalAuthorizationCache();
        const subject = await resolveAuthorizationSubject(trx, {
          tenant: context.tenant,
          user: context.user ?? (context.userId ? { user_id: context.userId } : undefined),
          apiKeyId: context.apiKeyId,
          requestCache,
        });
        const bundleRules = await resolveBundleNarrowingRulesForEvaluation(trx, {
          subject,
          resource: { type: 'ticket', action: 'read' },
          requestCache,
          knex: trx,
        });
        const builtinRules = resolveDefaultBuiltinRelationshipRules({
          subject,
          resource: { type: 'ticket', action: 'read' },
        });
        const kernel = await getAuthorizationKernel();
        const builtinRedactions = await kernel.resolveFieldRedactions({
          knex: trx as any,
          subject,
          requestCache,
          resource: { type: 'ticket', action: 'read' },
          record: { id: '00000000-0000-0000-0000-000000000000' },
        });
        applyAuthSql = buildTicketReadSqlNarrower(trx, {
          subject,
          bundleRules,
          builtinRules,
          builtinRedactedFields: builtinRedactions,
        });
      }

      if (applyAuthSql === 'unrestricted' || typeof applyAuthSql === 'function') {
        const applyScope = typeof applyAuthSql === 'function' ? applyAuthSql : null;

        const seedScoped = tenantDb(trx, context.tenant).scoped('tickets as t');
        if (applyScope) applyScope(seedScoped, 't');
        const ticket = await seedScoped.builder
          .select('t.ticket_id', 't.master_ticket_id')
          .where({ 't.ticket_id': ticketId })
          .first();
        if (!ticket) throw new NotFoundError('Ticket not found');

        const actualMasterTicketId: string = ticket.master_ticket_id || ticket.ticket_id;

        const masterScoped = tenantDb(trx, context.tenant).scoped('tickets as t');
        if (applyScope) applyScope(masterScoped, 't');
        const master = await masterScoped.builder
          .select(memberColumns.map((col) => `t.${col}`))
          .where({ 't.ticket_id': actualMasterTicketId })
          .first();

        const childrenScoped = tenantDb(trx, context.tenant).scoped('tickets as t');
        if (applyScope) applyScope(childrenScoped, 't');
        const children = await childrenScoped.builder
          .select(memberColumns.map((col) => `t.${col}`))
          .where({ 't.master_ticket_id': actualMasterTicketId })
          .orderBy('t.ticket_number', 'asc');

        const visibleMaster = (master as BundleMemberTicket | undefined) ?? null;
        const visibleMasterTicketId = visibleMaster ? actualMasterTicketId : null;

        let role: BundleView['role'];
        if (ticket.master_ticket_id) {
          role = 'child';
        } else {
          role = children.length > 0 ? 'master' : 'standalone';
        }

        const settingsRow = visibleMaster && role !== 'standalone'
          ? await tenantScopedTable(trx, 'ticket_bundle_settings', context.tenant)
              .select('mode', 'reopen_on_child_reply')
              .where({ master_ticket_id: actualMasterTicketId })
              .first()
          : null;

        return this.markAuthorizedBundleView({
          role,
          master_ticket_id: visibleMasterTicketId,
          master: visibleMaster,
          children,
          settings: settingsRow
            ? { mode: settingsRow.mode, reopen_on_child_reply: settingsRow.reopen_on_child_reply }
            : null,
        });
      }

      // Kernel-fallback path (policies with field redactions or SQL-unsupported rules):
      // evaluate seed, master, and children with the REST read decider and apply
      // per-row projection so hidden/suppressed members and identifiers are omitted.
      type CandidateRow = TicketRecordRow & BundleMemberTicket & { master_ticket_id: string | null };
      const decider = createRestTicketRecordDecider<CandidateRow>({
        user: context.user,
        userId: context.userId,
        apiKeyId: context.apiKeyId,
      });
      const candidateColumns = Array.from(
        new Set<string>([...TICKET_AUTHORIZATION_COLUMNS, ...memberColumns, 'master_ticket_id'])
      );

      const seedRow = (await tenantScopedTable(trx, 'tickets', context.tenant)
        .select(candidateColumns)
        .where({ ticket_id: ticketId })
        .first()) as CandidateRow | undefined;
      if (!seedRow) throw new NotFoundError('Ticket not found');

      const actualMasterTicketId: string = seedRow.master_ticket_id || seedRow.ticket_id;

      const masterRow = actualMasterTicketId === seedRow.ticket_id
        ? seedRow
        : ((await tenantScopedTable(trx, 'tickets', context.tenant)
            .select(candidateColumns)
            .where({ ticket_id: actualMasterTicketId })
            .first()) as CandidateRow | undefined);

      const childRows = (await tenantScopedTable(trx, 'tickets', context.tenant)
        .select(candidateColumns)
        .where({ master_ticket_id: actualMasterTicketId })
        .orderBy('ticket_number', 'asc')) as CandidateRow[];

      const candidateMap = new Map<string, CandidateRow>();
      candidateMap.set(seedRow.ticket_id, seedRow);
      if (masterRow) candidateMap.set(masterRow.ticket_id, masterRow);
      for (const childRow of childRows) {
        candidateMap.set(childRow.ticket_id, childRow);
      }

      const allowedEntries = await filterAllowedTickets({
        trx,
        tenant: context.tenant,
        ticketRows: Array.from(candidateMap.values()),
        action: 'read',
        decider,
      });

      const projectedById = new Map<string, Partial<BundleMemberTicket>>();
      for (const { row, redactedFields } of allowedEntries) {
        const memberShape: BundleMemberTicket = {
          ticket_id: row.ticket_id,
          ticket_number: row.ticket_number ?? null,
          title: row.title ?? null,
          status_id: row.status_id ?? null,
          client_id: row.client_id ?? null,
        };
        const policy = createRecordProjectionPolicy(redactedFields, TICKET_RECORD_SOURCE);
        const projected = policy.project(memberShape, TICKET_RECORD_SOURCE);
        if (projected !== null) {
          projectedById.set(row.ticket_id, projected);
        }
      }

      if (!projectedById.has(ticketId)) {
        throw new NotFoundError('Ticket not found');
      }

      const visibleMaster = masterRow ? (projectedById.get(masterRow.ticket_id) ?? null) : null;
      const visibleMasterTicketId = visibleMaster && typeof visibleMaster.ticket_id === 'string'
        ? visibleMaster.ticket_id
        : null;
      const visibleChildren: Array<Partial<BundleMemberTicket>> = [];
      for (const childRow of childRows) {
        const projectedChild = projectedById.get(childRow.ticket_id);
        if (projectedChild) {
          visibleChildren.push(projectedChild);
        }
      }

      let role: BundleView['role'];
      if (seedRow.master_ticket_id) {
        role = 'child';
      } else {
        role = visibleChildren.length > 0 ? 'master' : 'standalone';
      }

      const settingsRow = visibleMaster && role !== 'standalone'
        ? await tenantScopedTable(trx, 'ticket_bundle_settings', context.tenant)
            .select('mode', 'reopen_on_child_reply')
            .where({ master_ticket_id: actualMasterTicketId })
            .first()
        : null;

      return this.markAuthorizedBundleView({
        role,
        master_ticket_id: visibleMasterTicketId,
        master: visibleMaster,
        children: visibleChildren,
        settings: settingsRow
          ? { mode: settingsRow.mode, reopen_on_child_reply: settingsRow.reopen_on_child_reply }
          : null,
      });
    });
  }
}
