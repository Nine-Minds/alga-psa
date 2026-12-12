'use server';

import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  authorizeTicketRecordSet,
  createTicketKernelRecordDecider,
} from '../lib/ticketRecordAuthorization';
import { dropTicketTeamOnUnassignment } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { recordTicketAssigneeChange } from '@alga-psa/db';
import { prepareTicketResourceReassignment } from '@alga-psa/db/reassignTicketResources';
import { v4 as uuidv4 } from 'uuid';
import { ticketStatusClockPatch } from '@alga-psa/shared/lib/ticketStatusClock';
import { prepareTicketFieldPatch, type TicketFieldPatchState } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import {
  getBoardCloseRulesRow,
  openBundleChildrenCount,
} from '@alga-psa/shared/lib/ticketCloseRules';
import {
  TICKET_ACTIVITY_ACTOR,
  TICKET_ACTIVITY_ENTITY,
  TICKET_ACTIVITY_EVENT,
  TICKET_ACTIVITY_SOURCE,
  writeTicketActivity,
  type TicketActivityActorInfo,
  type TicketActivitySource,
} from '@alga-psa/shared/lib/ticketActivity';
import type { BuiltWorkflowPayload } from '@alga-psa/event-schemas';
import { diffTicketFields, publishTicketUpdate } from '../lib/liveUpdates';
import {
  assertBundlePropagationAuthority,
  assertBundlePropagationChildrenAllowed,
  BundlePropagationConfirmationRequiredError,
  type BundlePropagationChild,
  type BundlePropagationUnaffectedChild,
  type BundlePropagationUser,
  type BundleStatusPropagationContext,
  type BundleStatusPropagationPreview,
  type PropagateBundleMasterStatusOptions,
  type PropagateBundleMasterStatusResult,
  type TicketBundleBoundary,
} from '../lib/ticketBundlePropagation';
import {
  enforceTicketCloseRules,
  TicketCloseValidationError,
} from '../lib/validateTicketClosure';
import type { CloseRuleFailure } from '../lib/closeRuleConstants';
import {
  buildTicketStatusChangedPayload,
  buildTicketTransitionEvents,
  captureTicketTransitionSnapshot,
  publishTicketTransitionsAfterCommit,
} from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';
import { assertHumanWorkAssignee } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import {
  buildTicketClosedPayload,
  buildTicketMergedPayload,
  buildTicketUpdatedPayload,
} from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import {
  BundleConcurrentModificationError,
  resolveClosedMasterChoices,
  type ClosedMasterChoice,
} from '../lib/ticketBundlePolicy';
import { effectiveBundleMode } from '../lib/bundleWorkflowLock';

export type BundleMode = 'link_only' | 'sync_updates';

function nowIso() {
  return new Date().toISOString();
}

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

export async function findDefaultOpenTicketStatusId(
  trx: Knex.Transaction,
  tenant: string
): Promise<string | null> {
  const row = await tenantScopedTable(trx, 'statuses', tenant)
    .select('status_id')
    .where({ is_closed: false })
    .andWhere(function () {
      this.where('item_type', 'ticket').orWhere('status_type', 'ticket');
    })
    .orderBy('is_default', 'desc')
    .orderBy('order_number', 'asc')
    .first();
  return row?.status_id ?? null;
}

export type BundleResolutionComment = {
  comment_id: string;
  note: string | null;
  markdown_content: string | null;
  created_at: string;
  is_resolution: boolean;
  user_id?: string | null;
  contact_id?: string | null;
  author_type?: string | null;
};

export type BundleMasterClosedContext = {
  isClosed: boolean;
  statusId: string | null;
  statusName: string | null;
  boardId: string | null;
  requireNoOpenChildren: boolean;
  allowedChoices: ClosedMasterChoice[];
  resolutionComment: BundleResolutionComment | null;
  openChildrenCount: number;
};

/**
 * Reads everything the UI and the engine need to apply the closed-master
 * policy: whether the master is closed, the status it would impose on a
 * child, the board close rule that gates `keep_closed`, the master's latest
 * public resolution comment, and the number of open children.
 */
export async function getBundleMasterClosedContext(
  trx: Knex.Transaction,
  tenant: string,
  masterTicketId: string,
  /** Display-only narrowing of the open-children count (see `openBundleChildrenCount`). */
  narrowChildren?: (query: Knex.QueryBuilder) => Knex.QueryBuilder | void | Promise<void>
): Promise<BundleMasterClosedContext | null> {
  const master = await tenantDb(trx, tenant)
    .tenantJoin(
      tenantScopedTable(trx, 'tickets as t', tenant),
      'statuses as s',
      't.status_id',
      's.status_id',
      { type: 'left' }
    )
    .select('t.ticket_id', 't.status_id', 't.board_id', 's.name as status_name', 's.is_closed')
    .where({ 't.ticket_id': masterTicketId })
    .first();

  if (!master) return null;

  const rules = master.board_id
    ? await getBoardCloseRulesRow(trx, tenant, master.board_id)
    : undefined;
  const requireNoOpenChildren = Boolean(rules?.is_enabled && rules?.require_no_open_children);

  const [openChildren, resolutionComment] = await Promise.all([
    openBundleChildrenCount(trx, tenant, masterTicketId, narrowChildren),
    tenantScopedTable(trx, 'comments as c', tenant)
      .select(
        'c.comment_id',
        'c.note',
        'c.markdown_content',
        'c.created_at',
        'c.is_resolution',
        'c.user_id',
        'c.contact_id',
        'c.author_type'
      )
      .where({ 'c.ticket_id': masterTicketId, 'c.is_internal': false })
      .andWhere(function resolutionMarkers() {
        this.where('c.is_resolution', true).orWhereRaw("c.metadata->>'closes_ticket' = 'true'");
      })
      .orderBy('c.created_at', 'desc')
      .first(),
  ]);

  const isClosed = Boolean(master.is_closed);
  return {
    isClosed,
    statusId: master.status_id ?? null,
    statusName: master.status_name ?? null,
    boardId: master.board_id ?? null,
    requireNoOpenChildren,
    allowedChoices: resolveClosedMasterChoices({ isClosed, requireNoOpenChildren }),
    resolutionComment: (resolutionComment as BundleResolutionComment | undefined) ?? null,
    openChildrenCount: openChildren,
  };
}

export type ReopenBundleMasterOptions = {
  actor: TicketActivityActorInfo;
  source: TicketActivitySource | string;
  trigger: string;
  /** Overrides the activity event type. Defaults to TICKET_BUNDLE_REOPENED. */
  eventType?: string;
  openStatusId?: string | null;
  details?: Record<string, unknown>;
};

export type ReopenBundleMasterResult = {
  reopened: boolean;
  previousStatusId: string | null;
  newStatusId: string | null;
  reopenedAt: string | null;
};

/**
 * Reopens exactly the master row. Deliberately bypasses updateTicketWithCache:
 * its sync_updates block propagates status/closed_at/closed_by to every child,
 * which would silently reopen already-closed siblings. The row update and
 * activity write are lifted verbatim from the original child-reply reopen so
 * that path keeps its behaviour.
 */
export async function reopenBundleMasterOnly(
  trx: Knex.Transaction,
  tenant: string,
  masterTicketId: string,
  options: ReopenBundleMasterOptions
): Promise<ReopenBundleMasterResult> {
  const openStatusId =
    options.openStatusId ?? (await findDefaultOpenTicketStatusId(trx, tenant));
  if (!openStatusId) {
    return { reopened: false, previousStatusId: null, newStatusId: null, reopenedAt: null };
  }

  const master = await tenantScopedTable(trx, 'tickets', tenant)
    .select('ticket_id', 'status_id')
    .where({ ticket_id: masterTicketId })
    .first();
  if (!master) {
    return { reopened: false, previousStatusId: null, newStatusId: null, reopenedAt: null };
  }

  const previousStatusId: string | null = master.status_id ?? null;
  const reopenedAt = nowIso();
  const actorUserId = options.actor.userId ?? null;

  // Keep the denormalized `is_closed` column on tickets in sync with the
  // open status we're moving to — mirrors how updateTicketWithCache flips
  // is_closed when the status transitions across the closed boundary.
  // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
  await tenantScopedTable(trx, 'tickets', tenant)
    .where({ ticket_id: masterTicketId })
    .update({
      status_id: openStatusId,
      ...ticketStatusClockPatch(trx, openStatusId),
      is_closed: false,
      closed_at: null,
      closed_by: null,
      updated_by: actorUserId,
      updated_at: reopenedAt,
    });

  await writeTicketActivity(trx, {
    tenant,
    ticketId: masterTicketId,
    eventType: options.eventType ?? TICKET_ACTIVITY_EVENT.BUNDLE_REOPENED,
    entityType: TICKET_ACTIVITY_ENTITY.TICKET,
    entityId: masterTicketId,
    actor: options.actor,
    source: options.source,
    occurredAt: reopenedAt,
    changes: {
      status_id: { old: previousStatusId, new: openStatusId },
      closed_at: { old: null, new: null },
    },
    details: {
      reopen_trigger: options.trigger,
      ...(options.details ?? {}),
    },
  });

  return { reopened: true, previousStatusId, newStatusId: openStatusId, reopenedAt };
}

/**
 * Verified actor context for {@link maybeReopenBundleMasterFromChildReply}.
 *
 * Strict shared policy (PRD OQ1, no client-principal carve-out):
 * - `{ kind: 'system' }`: explicit system callers stay exempt.
 * - `{ kind: 'user', user }`: requires both coarse `ticket:update` RBAC and
 *   record-level `ticket:update` kernel authorization on the master ticket.
 * - `{ kind: 'actor', userId, canUpdateMaster }`: pluggable verifier (used by
 *   REST `TicketService` to evaluate API-key rules via the REST update decider).
 */
export type BundleMasterReopenActorContext =
  | { kind: 'system'; userId?: string | null }
  | { kind: 'user'; user: IUserWithRoles }
  | {
      kind: 'actor';
      userId: string | null;
      canUpdateMaster: (masterTicketId: string) => Promise<boolean>;
    };

export async function maybeReopenBundleMasterFromChildReply(
  trx: Knex.Transaction,
  tenant: string,
  childTicketId: string,
  actorContext: BundleMasterReopenActorContext,
  notificationSuppression?: {
    suppressContactNotifications?: boolean;
    suppressInternalNotifications?: boolean;
  }
): Promise<{ reopened: boolean; masterTicketId: string | null }> {
  const child = await tenantScopedTable(trx, 'tickets', tenant)
    .select('ticket_id', 'master_ticket_id')
    .where({ ticket_id: childTicketId })
    .first();

  const masterTicketId = child?.master_ticket_id ?? null;
  if (!masterTicketId) {
    return { reopened: false, masterTicketId: null };
  }

  const settings = await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
    .select('reopen_on_child_reply')
    .where({ master_ticket_id: masterTicketId })
    .first();

  if (!settings?.reopen_on_child_reply) {
    return { reopened: false, masterTicketId };
  }

  const master = await tenantDb(trx, tenant)
    .tenantJoin(
      tenantScopedTable(trx, 'tickets as t', tenant),
      'statuses as s',
      't.status_id',
      's.status_id',
      { type: 'left' }
    )
    .select('t.ticket_id', 't.status_id', 's.is_closed')
    .where({ 't.ticket_id': masterTicketId })
    .first();

  if (!master || !master.is_closed) {
    return { reopened: false, masterTicketId };
  }

  // Enforce actor ticket:update authorization on the master before reopening.
  // A denied reopen is silently skipped — never throws or fails the triggering reply.
  let updatedByUserId: string | null = null;
  if (actorContext.kind === 'system') {
    updatedByUserId = actorContext.userId ?? null;
  } else if (actorContext.kind === 'user') {
    const actorUser = actorContext.user;
    updatedByUserId = actorUser?.user_id ?? null;
    if (!updatedByUserId) {
      return { reopened: false, masterTicketId };
    }
    const hasCoarseUpdate = await hasPermission({ ...actorUser, tenant }, 'ticket', 'update', trx).catch(() => false);
    if (!hasCoarseUpdate) {
      return { reopened: false, masterTicketId };
    }
    const decision = await authorizeTicketRecordSet({
      trx,
      tenant,
      ticketIds: [masterTicketId],
      action: 'update',
      decider: createTicketKernelRecordDecider(actorUser),
    }).catch(() => null);
    if (decision?.decisionById.get(masterTicketId)?.allowed !== true) {
      return { reopened: false, masterTicketId };
    }
  } else {
    updatedByUserId = actorContext.userId ?? null;
    const allowed = await actorContext.canUpdateMaster(masterTicketId).catch(() => false);
    if (!allowed) {
      return { reopened: false, masterTicketId };
    }
  }

  const masterBefore = await captureTicketTransitionSnapshot(trx, tenant, masterTicketId);

  const result = await reopenBundleMasterOnly(trx, tenant, masterTicketId, {
    actor: {
      actorType: TICKET_ACTIVITY_ACTOR.SYSTEM,
      userId: updatedByUserId ?? null,
    },
    source: TICKET_ACTIVITY_SOURCE.SYSTEM,
    trigger: 'child_reply',
    eventType: TICKET_ACTIVITY_EVENT.BUNDLE_REOPENED,
    details: { child_ticket_id: childTicketId },
  });

  if (result.reopened && masterBefore) {
    await publishTicketTransitionsAfterCommit(trx, {
      tenant,
      before: masterBefore,
      actorUserId: updatedByUserId ?? undefined,
      statusChangedPayloadExtras: notificationSuppression,
    });
  }

  return { reopened: result.reopened, masterTicketId };
}

export type MirrorCommentSource = {
  comment_id: string;
  note: string | null;
  markdown_content: string | null;
  user_id?: string | null;
  contact_id?: string | null;
  author_type?: string | null;
};

/**
 * Mirrors one comment onto a bundled child as a public, system-generated,
 * immutable comment in its own thread, and records the mapping in
 * ticket_bundle_mirrors. Idempotent on (source_comment_id, child_ticket_id):
 * returns null when a mirror already exists. Shared with addTicketComment's
 * sync_updates loop so the mirrored shape is defined once.
 *
 * `MirrorCommentSource` deliberately omits `metadata`: a one-off Cc/Bcc belongs
 * to the ticket it was added to, so the mirrored child copy never inherits
 * `metadata.email_recipients` and never mails those addresses again.
 */
export async function mirrorCommentToChild(
  trx: Knex.Transaction,
  tenant: string,
  params: {
    sourceComment: MirrorCommentSource;
    childTicketId: string;
    isResolution: boolean;
  }
): Promise<string | null> {
  const { sourceComment, childTicketId, isResolution } = params;

  const existingMirror = await tenantScopedTable(trx, 'ticket_bundle_mirrors', tenant)
    .where({
      source_comment_id: sourceComment.comment_id,
      child_ticket_id: childTicketId,
    })
    .first();
  if (existingMirror) {
    return null;
  }

  const now = new Date().toISOString();
  const childIds = await trx.raw(
    'SELECT gen_random_uuid() AS comment_id, gen_random_uuid() AS thread_id'
  );
  const childGenerated = childIds.rows?.[0] as
    | { comment_id: string; thread_id: string }
    | undefined;
  if (!childGenerated?.comment_id || !childGenerated?.thread_id) {
    throw new Error('Database UUID generation did not return mirrored comment/thread identifiers.');
  }

  await tenantDb(trx, tenant).table('comment_threads').insert({
    tenant,
    thread_id: childGenerated.thread_id,
    ticket_id: childTicketId,
    project_task_id: null,
    root_comment_id: childGenerated.comment_id,
    is_internal: false,
    reply_count: 0,
    last_activity_at: now,
    created_at: now,
    created_by: sourceComment.user_id ?? null,
  });

  await tenantDb(trx, tenant).table('comments').insert({
    tenant,
    comment_id: childGenerated.comment_id,
    thread_id: childGenerated.thread_id,
    ticket_id: childTicketId,
    user_id: sourceComment.user_id ?? null,
    contact_id: sourceComment.contact_id ?? null,
    author_type: sourceComment.author_type ?? 'unknown',
    note: sourceComment.note,
    is_internal: false,
    is_resolution: isResolution,
    is_system_generated: true,
    markdown_content: sourceComment.markdown_content,
    created_at: now,
  });

  await tenantDb(trx, tenant).table('ticket_bundle_mirrors')
    .insert({
      tenant,
      source_comment_id: sourceComment.comment_id,
      child_ticket_id: childTicketId,
      child_comment_id: childGenerated.comment_id,
    })
    .onConflict()
    .ignore();

  return childGenerated.comment_id;
}

type BundlePublicationEventType =
  | 'TICKET_MERGED'
  | 'TICKET_CLOSED'
  | 'TICKET_STATUS_CHANGED'
  | 'TICKET_UPDATED'
  | 'TICKET_REOPENED'
  | 'TICKET_SLA_STAGE_ENTERED'
  | 'TICKET_SLA_STAGE_MET'
  | 'TICKET_SLA_STAGE_BREACHED';

/** Discriminated by `eventType` so each payload keeps its `BuiltWorkflowPayload<T>` brand. */
export type BundleAfterCommitPublication = {
  [T in BundlePublicationEventType]: {
    eventType: T;
    payload: BuiltWorkflowPayload<T>;
    eventName?: string;
    fromState?: string;
    toState?: string;
    idempotencyKey?: string;
  };
}[BundlePublicationEventType];

/**
 * The child-row fields the apply_resolution consequence needs to mirror the
 * canonical close: the previous status for the activity diff, the previous
 * response state (cleared on close), and the ITIL priority/entered_at that
 * drive the SLA resolution stage completion event.
 */
export type BundleChildCloseSnapshot = {
  status_id: string | null;
  response_state: string | null;
  entered_at: string | null;
  /** The child's own SLA, which decides its resolution stage outcome (F129). */
  sla_policy_id: string | null;
  sla_started_at: string | null;
  sla_resolution_due_at: string | null;
};

export type ApplyClosedMasterChoiceParams = {
  master: BundleMasterClosedContext & { masterTicketId: string; openStatusId?: string | null };
  childTicketIds: string[];
  childSnapshots: Map<string, BundleChildCloseSnapshot>;
  choice: ClosedMasterChoice;
  actor: TicketActivityActorInfo;
  source: TicketActivitySource | string;
  occurredAt: string;
  /** Recorded as the reopen trigger on the master's activity. Defaults to 'add_child'. */
  reopenTrigger?: string;
};

/**
 * Performs the chosen closed-master consequence inside the caller's
 * transaction. Returns the events that must be published after commit; the
 * caller registers them with registerAfterCommit using its own publisher.
 */
export async function applyClosedMasterChoice(
  trx: Knex.Transaction,
  tenant: string,
  params: ApplyClosedMasterChoiceParams
): Promise<BundleAfterCommitPublication[]> {
  const { master, childTicketIds, childSnapshots, choice, actor, source, occurredAt } = params;
  const publications: BundleAfterCommitPublication[] = [];

  if (choice === 'keep_closed') {
    return publications;
  }

  if (choice === 'apply_resolution') {
    for (const childTicketId of childTicketIds) {
      const snapshot = childSnapshots.get(childTicketId);
      const previousStatusId = snapshot?.status_id ?? null;
      const previousResponseState = snapshot?.response_state ?? null;

      await tenantScopedTable(trx, 'tickets', tenant)
        .where({ ticket_id: childTicketId })
        // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
        .update({
          status_id: master.statusId,
          ...ticketStatusClockPatch(trx, master.statusId),
          is_closed: true,
          closed_at: occurredAt,
          closed_by: actor.userId ?? null,
          // Mirrors the canonical human close: a ticket that was awaiting the
          // client must never reload as closed-but-awaiting. A child that just
          // received the mirrored resolution is exactly that case.
          response_state: null,
          updated_by: actor.userId ?? null,
          updated_at: occurredAt,
        });

      await writeTicketActivity(trx, {
        tenant,
        ticketId: childTicketId,
        eventType: TICKET_ACTIVITY_EVENT.CLOSED,
        entityType: TICKET_ACTIVITY_ENTITY.TICKET,
        entityId: childTicketId,
        actor,
        source,
        occurredAt,
        changes: {
          status_id: { old: previousStatusId, new: master.statusId, newLabel: master.statusName },
          closed_at: { old: null, new: occurredAt },
          closed_by: { old: null, new: actor.userId ?? null },
          ...(previousResponseState !== null
            ? { response_state: { old: previousResponseState, new: null } }
            : {}),
        },
        details: {
          closed_master_choice: 'apply_resolution',
          master_ticket_id: master.masterTicketId,
        },
      });

      if (master.resolutionComment) {
        await mirrorCommentToChild(trx, tenant, {
          sourceComment: master.resolutionComment,
          childTicketId,
          isResolution: true,
        });
      }

      publications.push({
        eventType: 'TICKET_CLOSED',
        payload: buildTicketClosedPayload({
          ticketId: childTicketId,
          ...(actor.userId ? { userId: actor.userId, closedByUserId: actor.userId } : {}),
          closedAt: occurredAt,
          changes: {
            status_id: { old: previousStatusId, new: master.statusId },
            closed_at: { old: null, new: occurredAt },
            closed_by: { old: null, new: actor.userId ?? null },
          },
        }),
        eventName: 'Ticket Closed',
        fromState: previousStatusId ?? undefined,
        toState: master.statusId ?? undefined,
      });

      if (previousStatusId && master.statusId && previousStatusId !== master.statusId) {
        publications.push({
          eventType: 'TICKET_STATUS_CHANGED',
          payload: buildTicketStatusChangedPayload({
            ticketId: childTicketId,
            previousStatusId,
            newStatusId: master.statusId,
            changedAt: occurredAt,
          }),
          eventName: 'Ticket Status Changed',
          fromState: previousStatusId,
          toState: master.statusId,
        });
      }

      // TICKET_CLOSED reaches the shared resolution subscriber, including the child's
      // SLA stage completion. Do not emit a second completion from the bundle writer.

    }
    return publications;
  }

  // reopen_master
  const reopenResult = await reopenBundleMasterOnly(trx, tenant, master.masterTicketId, {
    actor,
    source,
    trigger: params.reopenTrigger ?? 'add_child',
    eventType: TICKET_ACTIVITY_EVENT.REOPENED,
    openStatusId: master.openStatusId ?? null,
  });

  if (reopenResult.reopened && reopenResult.previousStatusId && reopenResult.newStatusId) {
    publications.push({
      eventType: 'TICKET_UPDATED',
      payload: buildTicketUpdatedPayload({
        ticketId: master.masterTicketId,
        ...(actor.userId ? { userId: actor.userId, updatedByUserId: actor.userId } : {}),
        changes: {
          status_id: { old: reopenResult.previousStatusId, new: reopenResult.newStatusId },
        },
      }),
      eventName: 'Ticket Updated',
    });

    const transition = buildTicketTransitionEvents({
      before: {
        ticketId: master.masterTicketId,
        statusId: reopenResult.previousStatusId,
        priorityId: null,
        assignedTo: null,
        boardId: master.boardId ?? '',
      },
      after: {
        ticketId: master.masterTicketId,
        statusId: reopenResult.newStatusId,
        priorityId: null,
        assignedTo: null,
        boardId: master.boardId ?? '',
      },
      ctx: {
        occurredAt,
        actorUserId: actor.userId ?? undefined,
        previousStatusIsClosed: true,
        newStatusIsClosed: false,
      },
    }).filter((event) => event.eventType === 'TICKET_REOPENED' || event.eventType === 'TICKET_STATUS_CHANGED');

    for (const transitionEvent of transition) {
      const meta = {
        eventName: transitionEvent.workflow?.eventName,
        fromState: transitionEvent.workflow?.fromState,
        toState: transitionEvent.workflow?.toState,
      };
      // Narrow per event so each payload keeps its own brand.
      if (transitionEvent.eventType === 'TICKET_REOPENED') {
        publications.push({ eventType: transitionEvent.eventType, payload: transitionEvent.payload, ...meta });
      } else if (transitionEvent.eventType === 'TICKET_STATUS_CHANGED') {
        publications.push({ eventType: transitionEvent.eventType, payload: transitionEvent.payload, ...meta });
      }
    }
  }

  return publications;
}

export type BundleAttachFailureCode =
  | 'master_not_found'
  | 'child_not_found'
  | 'master_is_child'
  | 'already_bundled'
  | 'children_are_masters'
  | 'choice_required'
  | 'choice_not_allowed'
  | 'choice_on_open_master'
  | 'close_rule_failed'
  | 'reopen_unavailable'
  | 'no_children';

export type BundleAttachFailure = {
  ok: false;
  code: BundleAttachFailureCode;
  childTicketId?: string;
  childTicketNumber?: string | null;
  ticketNumbers?: string[];
  allowedChoices?: ClosedMasterChoice[];
  closeRuleFailures?: CloseRuleFailure[];
};

export type BundleAttachSuccess = {
  ok: true;
  value: {
    masterTicketId: string;
    childTicketIds: string[];
    mode?: BundleMode;
    publications: BundleAfterCommitPublication[];
  };
};

export type BundleAttachResult = BundleAttachSuccess | BundleAttachFailure;

export type AttachChildrenParams = {
  masterTicketId: string;
  childTicketIds: string[];
  /** When set, upserts ticket_bundle_settings for the master (create path). */
  mode?: BundleMode;
  choice?: ClosedMasterChoice | null;
  actor: TicketActivityActorInfo;
  source?: TicketActivitySource | string;
  occurredAt?: string;
  mergedReason?: string;
  /**
   * Authorizes `ticket:update` on the complete affected set (`[masterTicketId, ...childIds]`)
   * inside the transaction before any invariant checks or writes so failure codes
   * cannot act as an existence oracle for hidden tickets.
   */
  authorizeTickets?: (ticketIds: string[]) => Promise<void>;
};

type BundleTicketRow = {
  ticket_id: string;
  ticket_number?: string | null;
  master_ticket_id?: string | null;
  status_id?: string | null;
  board_id?: string | null;
  response_state?: string | null;
  sla_policy_id?: string | null;
  sla_started_at?: string | null;
  sla_resolution_due_at?: string | null;
  entered_at?: string | null;
};

async function findBundleMasterIds(
  trx: Knex.Transaction,
  tenant: string,
  ticketIds: string[]
): Promise<string[]> {
  if (ticketIds.length === 0) return [];
  const rows = await tenantScopedTable(trx, 'tickets', tenant)
    .distinct('master_ticket_id')
    .whereIn('master_ticket_id', ticketIds);
  return rows.map((row: any) => row.master_ticket_id).filter(Boolean);
}

/**
 * Enforces each child's board close rules exactly as a human close would,
 * returning the first failure (or null). Used before any write by every path
 * that applies a master's resolution to children.
 */
async function findChildCloseRuleFailure(
  trx: Knex.Transaction,
  tenant: string,
  children: Array<BundleTicketRow & Record<string, any>>,
  actor: TicketActivityActorInfo,
  source: TicketActivitySource | string
): Promise<BundleAttachFailure | null> {
  for (const child of children) {
    try {
      await enforceTicketCloseRules(trx, tenant, {
        ticket: {
          ticket_id: child.ticket_id,
          board_id: child.board_id ?? null,
          category_id: child.category_id ?? null,
          subcategory_id: child.subcategory_id ?? null,
          priority_id: child.priority_id ?? null,
          assigned_to: child.assigned_to ?? null,
        },
        actor,
        source,
      });
    } catch (error) {
      if (error instanceof TicketCloseValidationError) {
        return {
          ok: false,
          code: 'close_rule_failed',
          childTicketId: child.ticket_id,
          closeRuleFailures: error.failures,
        };
      }
      throw error;
    }
  }
  return null;
}

/**
 * The single attach engine. All four attach surfaces (two server actions, two
 * TicketService methods) call this so the closed-master policy, invariant
 * checks, and consequence writes live in one place. Returns a discriminated
 * result with stable failure codes; callers map codes to their own error type.
 */
export async function attachChildrenToBundle(
  trx: Knex.Transaction,
  tenant: string,
  params: AttachChildrenParams
): Promise<BundleAttachResult> {
  const occurredAt = params.occurredAt ?? nowIso();
  const source = params.source ?? TICKET_ACTIVITY_SOURCE.UI;
  const childIds = Array.from(new Set(params.childTicketIds)).filter(
    (id) => id !== params.masterTicketId
  );
  if (childIds.length === 0) {
    return { ok: false, code: 'no_children' };
  }

  if (params.authorizeTickets) {
    await params.authorizeTickets([params.masterTicketId, ...childIds]);
  }

  const master = (await tenantScopedTable(trx, 'tickets', tenant)
    .select('ticket_id', 'master_ticket_id')
    .where({ ticket_id: params.masterTicketId })
    .first()) as BundleTicketRow | undefined;
  if (!master) {
    return { ok: false, code: 'master_not_found' };
  }
  if (master.master_ticket_id) {
    return { ok: false, code: 'master_is_child' };
  }

  const children = (await tenantScopedTable(trx, 'tickets', tenant)
    .select(
      'ticket_id',
      'ticket_number',
      'master_ticket_id',
      'status_id',
      'board_id',
      'category_id',
      'subcategory_id',
      'priority_id',
      'assigned_to',
      'response_state',
      'entered_at',
      'sla_policy_id',
      'sla_started_at',
      'sla_resolution_due_at'
    )
    .whereIn('ticket_id', childIds)) as BundleTicketRow[];
  const byId = new Map<string, BundleTicketRow>(children.map((row) => [row.ticket_id, row]));
  for (const childId of childIds) {
    const child = byId.get(childId);
    if (!child) {
      return { ok: false, code: 'child_not_found', childTicketId: childId };
    }
    if (child.master_ticket_id) {
      return {
        ok: false,
        code: 'already_bundled',
        childTicketId: childId,
        childTicketNumber: child.ticket_number ?? null,
      };
    }
  }

  const offendingMasterIds = await findBundleMasterIds(trx, tenant, childIds);
  if (offendingMasterIds.length > 0) {
    const rows = await tenantScopedTable(trx, 'tickets', tenant)
      .select('ticket_number')
      .whereIn('ticket_id', offendingMasterIds);
    const ticketNumbers = rows
      .map((row: any) => row.ticket_number)
      .filter((n: unknown): n is string => typeof n === 'string' && n.length > 0);
    return { ok: false, code: 'children_are_masters', ticketNumbers };
  }

  const context = await getBundleMasterClosedContext(trx, tenant, params.masterTicketId);
  if (!context) {
    return { ok: false, code: 'master_not_found' };
  }

  const choice = params.choice ?? null;
  if (context.isClosed) {
    if (!choice) {
      return { ok: false, code: 'choice_required', allowedChoices: context.allowedChoices };
    }
    if (!context.allowedChoices.includes(choice)) {
      return { ok: false, code: 'choice_not_allowed', allowedChoices: context.allowedChoices };
    }
  } else if (choice) {
    return { ok: false, code: 'choice_on_open_master' };
  }

  // Pre-write validation for apply_resolution: enforce each child's board
  // close rules exactly as a human close. Failures must abort before any
  // write so a returned failure leaves nothing behind.
  if (context.isClosed && choice === 'apply_resolution') {
    const closeRuleFailure = await findChildCloseRuleFailure(
      trx,
      tenant,
      childIds.map((childId) => byId.get(childId)!),
      params.actor,
      source
    );
    if (closeRuleFailure) return closeRuleFailure;
  }

  let openStatusId: string | null = null;
  if (context.isClosed && choice === 'reopen_master') {
    openStatusId = await findDefaultOpenTicketStatusId(trx, tenant);
    if (!openStatusId) {
      return { ok: false, code: 'reopen_unavailable' };
    }
  }

  const updatedChildrenCount = await tenantScopedTable(trx, 'tickets', tenant)
    .whereIn('ticket_id', childIds)
    .whereNull('master_ticket_id')
    .update({
      master_ticket_id: params.masterTicketId,
      updated_by: params.actor.userId ?? null,
      updated_at: occurredAt,
    });
  if (updatedChildrenCount !== childIds.length) {
    throw new BundleConcurrentModificationError();
  }

  if (params.mode) {
    await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
      .insert({
        tenant,
        master_ticket_id: params.masterTicketId,
        mode: params.mode,
        reopen_on_child_reply: false,
      })
      .onConflict(['tenant', 'master_ticket_id'])
      .merge({ mode: params.mode });
  }

  const closedMasterChoice = context.isClosed ? choice : null;
  for (const childId of childIds) {
    await writeTicketActivity(trx, {
      tenant,
      ticketId: childId,
      eventType: TICKET_ACTIVITY_EVENT.BUNDLE_CHILD_ADDED,
      entityType: TICKET_ACTIVITY_ENTITY.TICKET,
      entityId: childId,
      actor: params.actor,
      source,
      occurredAt,
      details: {
        master_was_closed: context.isClosed,
        closed_master_choice: closedMasterChoice,
        child_ticket_id: childId,
        master_ticket_id: params.masterTicketId,
      },
    });
  }
  await writeTicketActivity(trx, {
    tenant,
    ticketId: params.masterTicketId,
    eventType: TICKET_ACTIVITY_EVENT.BUNDLE_CHILD_ADDED,
    entityType: TICKET_ACTIVITY_ENTITY.TICKET,
    entityId: params.masterTicketId,
    actor: params.actor,
    source,
    occurredAt,
    details: {
      master_was_closed: context.isClosed,
      closed_master_choice: closedMasterChoice,
      child_ticket_ids: childIds,
      master_ticket_id: params.masterTicketId,
    },
  });

  const publications: BundleAfterCommitPublication[] = childIds.map((childId) => ({
    eventType: 'TICKET_MERGED',
    payload: buildTicketMergedPayload({
      sourceTicketId: childId,
      targetTicketId: params.masterTicketId,
      mergedAt: occurredAt,
      reason: params.mergedReason ?? 'bundle:added_children',
    }),
    eventName: 'Ticket Merged',
  }));

  if (context.isClosed && choice && choice !== 'keep_closed') {
    const childSnapshots = new Map<string, BundleChildCloseSnapshot>(
      childIds.map((childId) => {
        const child = byId.get(childId);
        return [
          childId,
          {
            status_id: child?.status_id ?? null,
            response_state: child?.response_state ?? null,
            entered_at: child?.entered_at ?? null,
            sla_policy_id: child?.sla_policy_id ?? null,
            sla_started_at: child?.sla_started_at ?? null,
            sla_resolution_due_at: child?.sla_resolution_due_at ?? null,
          },
        ];
      })
    );
    const consequencePublications = await applyClosedMasterChoice(trx, tenant, {
      master: { ...context, masterTicketId: params.masterTicketId, openStatusId },
      childTicketIds: childIds,
      childSnapshots,
      choice,
      actor: params.actor,
      source,
      occurredAt,
    });
    publications.push(...consequencePublications);
  }

  return {
    ok: true,
    value: {
      masterTicketId: params.masterTicketId,
      childTicketIds: childIds,
      mode: params.mode,
      publications,
    },
  };
}

export type BundleModeChangeFailure =
  | { ok: false; code: 'settings_not_found' }
  | BundleAttachFailure;

export type BundleModeChangeResult =
  | {
      ok: true;
      value: {
        settings: { master_ticket_id: string; mode: BundleMode; reopen_on_child_reply: boolean };
        publications: BundleAfterCommitPublication[];
      };
    }
  | BundleModeChangeFailure;

export type ChangeBundleSettingsParams = {
  masterTicketId: string;
  mode?: BundleMode;
  reopenOnChildReply?: boolean;
  /**
   * The closed-master policy, required when switching a bundle whose master is
   * closed to sync_updates. Ignored for any other change.
   */
  choice?: ClosedMasterChoice | null;
  actor: TicketActivityActorInfo;
  source?: TicketActivitySource | string;
  occurredAt?: string;
  /**
   * Authorizes `ticket:update` on the master and every existing child in the
   * bundle inside the transaction before any invariant check or write.
   */
  authorizeTickets?: (ticketIds: string[]) => Promise<void>;
};

/**
 * Updates a bundle's settings. Switching to link_only never touches children.
 * Switching to sync_updates on an open master changes nothing retroactively.
 * Switching to sync_updates on a closed master applies the same closed-master
 * policy as adding children to it (`keep_closed`, `apply_resolution` to the
 * children that are still open, or `reopen_master`); the choice is required.
 *
 * A failure is returned (not thrown) before any write, so the caller's
 * transaction is left untouched.
 */
export async function changeBundleSettings(
  trx: Knex.Transaction,
  tenant: string,
  params: ChangeBundleSettingsParams
): Promise<BundleModeChangeResult> {
  const occurredAt = params.occurredAt ?? nowIso();
  const source = params.source ?? TICKET_ACTIVITY_SOURCE.UI;

  if (params.authorizeTickets) {
    const existingChildren = (await tenantScopedTable(trx, 'tickets', tenant)
      .select('ticket_id')
      .where({ master_ticket_id: params.masterTicketId })
      .orderBy('ticket_id', 'asc')) as Array<{ ticket_id: string }>;
    await params.authorizeTickets([
      params.masterTicketId,
      ...existingChildren.map((row) => row.ticket_id),
    ]);
  }

  const existing = await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
    .where({ master_ticket_id: params.masterTicketId })
    .first();
  if (!existing) return { ok: false, code: 'settings_not_found' };

  const switchingToSync =
    params.mode === 'sync_updates' && effectiveBundleMode(existing) !== 'sync_updates';

  const publications: BundleAfterCommitPublication[] = [];
  if (switchingToSync) {
    const context = await getBundleMasterClosedContext(trx, tenant, params.masterTicketId);
    if (!context) return { ok: false, code: 'master_not_found' };

    const choice = params.choice ?? null;
    if (!context.isClosed) {
      if (choice) return { ok: false, code: 'choice_on_open_master' };
    } else {
      if (!choice) {
        return { ok: false, code: 'choice_required', allowedChoices: context.allowedChoices };
      }
      if (!context.allowedChoices.includes(choice)) {
        return { ok: false, code: 'choice_not_allowed', allowedChoices: context.allowedChoices };
      }

      const openChildren = (await tenantScopedTable(trx, 'tickets', tenant)
        .select(
          'ticket_id',
          'ticket_number',
          'status_id',
          'board_id',
          'category_id',
          'subcategory_id',
          'priority_id',
          'assigned_to',
          'response_state',
          'entered_at',
          'sla_policy_id',
          'sla_started_at',
          'sla_resolution_due_at'
        )
        .where({ master_ticket_id: params.masterTicketId })
        .whereNull('closed_at')) as Array<BundleTicketRow & Record<string, any>>;

      if (choice === 'apply_resolution') {
        const closeRuleFailure = await findChildCloseRuleFailure(
          trx,
          tenant,
          openChildren,
          params.actor,
          source
        );
        if (closeRuleFailure) return closeRuleFailure;
      }

      let openStatusId: string | null = null;
      if (choice === 'reopen_master') {
        openStatusId = await findDefaultOpenTicketStatusId(trx, tenant);
        if (!openStatusId) return { ok: false, code: 'reopen_unavailable' };
      }

      if (choice !== 'keep_closed') {
        publications.push(
          ...(await applyClosedMasterChoice(trx, tenant, {
            master: { ...context, masterTicketId: params.masterTicketId, openStatusId },
            childTicketIds: openChildren.map((child) => child.ticket_id),
            childSnapshots: new Map<string, BundleChildCloseSnapshot>(
              openChildren.map((child) => [
                child.ticket_id,
                {
                  status_id: child.status_id ?? null,
                  response_state: child.response_state ?? null,
                  sla_policy_id: child.sla_policy_id ?? null,
                  sla_started_at: child.sla_started_at ?? null,
                  sla_resolution_due_at: child.sla_resolution_due_at ?? null,
                  entered_at: child.entered_at ?? null,
                },
              ])
            ),
            choice,
            actor: params.actor,
            source,
            occurredAt,
            reopenTrigger: 'bundle_mode_change',
          }))
        );
      }
    }
  }

  const update: Record<string, unknown> = {};
  if (params.mode) update.mode = params.mode;
  if (params.reopenOnChildReply !== undefined) update.reopen_on_child_reply = params.reopenOnChildReply;

  if (Object.keys(update).length === 0) {
    return {
      ok: true,
      value: {
        settings: {
          master_ticket_id: existing.master_ticket_id,
          mode: existing.mode,
          reopen_on_child_reply: existing.reopen_on_child_reply,
        },
        publications,
      },
    };
  }

  const [updated] = await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
    .where({ master_ticket_id: params.masterTicketId })
    .update(update)
    .returning(['master_ticket_id', 'mode', 'reopen_on_child_reply']);

  return { ok: true, value: { settings: updated, publications } };
}

export interface DerivedBundleChildRow extends TicketFieldPatchState {
  ticket_id: string;
  ticket_number: string | null;
  title: string | null;
  status_id: string | null;
  is_closed: boolean;
  assigned_to: string | null;
  assigned_team_id: string | null;
  priority_id: string | null;
  closed_at: string | null;
  closed_by: string | null;
  propagation_id: string | null;
}

export interface BundlePropagationPlan {
  settings: { mode: BundleMode; reopen_on_child_reply?: boolean } | null;
  mode: BundleMode;
  crossesBoundary: TicketBundleBoundary | null;
  /** Children the engine will write (legacy non-boundary: all children when propagateFields is non-empty; boundary: affected subset). */
  writeSet: DerivedBundleChildRow[];
  /** Boundary-only unaffected children (empty when crossesBoundary === null). */
  unaffectedChildren: BundlePropagationUnaffectedChild[];
  /** Non-boundary workflow fields that would be mirrored (empty when crossesBoundary !== null or none present). */
  propagateFields: Record<string, unknown>;
  nextStatusId: string | null;
  master: {
    status_id: string | null;
    is_closed: boolean;
    closed_at: string | null;
    closed_by: string | null;
  } | null;
}

/** Detach child resource foreign keys before the bulk principal write. */
async function prepareChildResourceReassignments(
  trx: Knex.Transaction,
  tenant: string,
  children: ReadonlyArray<{ ticket_id?: unknown; assigned_to?: unknown; assigned_team_id?: unknown }>,
  written: Record<string, unknown>,
  actorUserId: string,
): Promise<() => Promise<void>> {
  const finalizers: Array<() => Promise<void>> = [];
  if (written.assigned_to !== undefined) {
    for (const child of children) {
      if ((child.assigned_to ?? null) === written.assigned_to) continue;
      finalizers.push(await prepareTicketResourceReassignment(
        trx, tenant, child.ticket_id as string,
        child.assigned_to as string | null, written.assigned_to as string | null,
      ));
    }
  }
  return async () => {
    for (const finalize of finalizers) await finalize();
    for (const child of children) {
      await dropTicketTeamOnUnassignment(trx, tenant, actorUserId, child.ticket_id as string, child.assigned_to as string | null, written.assigned_to as string | null | undefined);
    }
  };
}

/** R3/R4/R6: prepare each child's patch, retaining its priority on a refused copy. */
async function prepareBundleChildFields(
  trx: Knex.Transaction,
  tenant: string,
  child: TicketFieldPatchState,
  fields: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const patch = { ...fields };
  const problems = await prepareTicketFieldPatch(trx, tenant, child, patch, 'refuse');
  // Only priority is mirrored from the board-field group. A refusal must not prevent the
  // other workflow fields from propagating or disturb the child's existing assessment.
  if (problems.length > 0) delete patch.priority_id;
  return patch;
}

function groupChildPatches(patches: Map<string, Record<string, unknown>>) {
  const groups = new Map<string, { fields: Record<string, unknown>; ids: string[] }>();
  for (const [id, fields] of patches) {
    if (Object.keys(fields).length === 0) continue;
    const key = JSON.stringify(Object.keys(fields).sort().map(key => [key, fields[key]]));
    const group = groups.get(key) ?? { fields, ids: [] };
    group.ids.push(id);
    groups.set(key, group);
  }
  return groups.values();
}

/** Records the assignee change of each child whose assignee a propagated write actually changed. */
async function recordChildAssigneeChanges(
  trx: Knex.Transaction,
  tenant: string,
  children: ReadonlyArray<{ ticket_id?: unknown; assigned_to?: unknown }>,
  written: Record<string, unknown>,
): Promise<void> {
  if (!Object.prototype.hasOwnProperty.call(written, 'assigned_to')) return;
  for (const child of children) {
    if ((child.assigned_to ?? null) === (written.assigned_to ?? null)) continue;
    // LEVERAGE: pattern ticket-assignee-write — every tickets.assigned_to change advances the seat work revision in its transaction
    await recordTicketAssigneeChange(trx, tenant, child.ticket_id as string);
  }
}

function propagationDisplayName(user: BundlePropagationUser): string {
  return `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username || 'Unknown User';
}

async function readStatusIsClosed(
  trx: Knex.Transaction,
  tenant: string,
  statusId: string | null | undefined
): Promise<boolean | null> {
  if (!statusId) return null;
  const row = await tenantScopedTable(trx, 'statuses', tenant)
    .select('is_closed')
    .where({ status_id: statusId })
    .first();
  return row ? Boolean(row.is_closed) : null;
}

/**
 * One tenant-scoped read of the master's children, left-joining each child's
 * active propagation row from this master. "Child is closed" is read from the
 * denormalized `tickets.is_closed` column (the authoritative close state the
 * write paths maintain) rather than the board status's `is_closed` flag, so an
 * independently closed child is never dragged back into the affected set by a
 * non-boundary master status stamp. The affected/unaffected split is derived
 * from this in memory.
 *
 * `lock`: a propagation that writes these rows takes them `FOR UPDATE OF t` (the
 * propagation table is on the nullable side of the join and cannot be locked), in
 * ticket order so two propagations queue in the same order. The read-only preview
 * takes no lock: it must not hold the children while a picker is open.
 */
async function deriveBundleChildren(
  trx: Knex.Transaction,
  tenant: string,
  masterId: string,
  options: { lock?: boolean } = {}
): Promise<DerivedBundleChildRow[]> {
  const db = tenantDb(trx, tenant);
  const withPropagation = db.tenantJoin(
    tenantScopedTable(trx, 'tickets as t', tenant),
    'ticket_bundle_status_propagations as p',
    'p.child_ticket_id',
    't.ticket_id',
    {
      type: 'left',
      on: (join) => {
        join.andOnVal('p.master_ticket_id', '=', masterId);
        join.andOnNull('p.reverted_at');
      },
    }
  );

  const selected = withPropagation
    .select(
      't.ticket_id',
      't.ticket_number',
      't.title',
      't.status_id',
      't.assigned_to',
      't.assigned_team_id',
      't.priority_id',
      't.board_id',
      't.itil_impact',
      't.itil_urgency',
      't.closed_at',
      't.closed_by',
      't.is_closed',
      'p.propagation_id'
    )
    .where({ 't.master_ticket_id': masterId })
    .orderBy('t.ticket_id', 'asc');

  const rows = await (options.lock ? selected.forUpdate('t') : selected);

  return rows.map((row: Record<string, unknown>) => ({
    ticket_id: String(row.ticket_id),
    ticket_number: (row.ticket_number as string | null) ?? null,
    title: (row.title as string | null) ?? null,
    status_id: (row.status_id as string | null) ?? null,
    is_closed: Boolean(row.is_closed),
    assigned_to: (row.assigned_to as string | null) ?? null,
    assigned_team_id: (row.assigned_team_id as string | null) ?? null,
    priority_id: (row.priority_id as string | null) ?? null,
    board_id: (row.board_id as string | null) ?? null,
    itil_impact: (row.itil_impact as number | null) ?? null,
    itil_urgency: (row.itil_urgency as number | null) ?? null,
    closed_at: (row.closed_at as string | null) ?? null,
    closed_by: (row.closed_by as string | null) ?? null,
    propagation_id: (row.propagation_id as string | null) ?? null,
  }));
}

function toPreviewChild(child: DerivedBundleChildRow): BundlePropagationChild {
  return {
    ticket_id: child.ticket_id,
    ticket_number: child.ticket_number,
    title: child.title,
    is_closed: child.is_closed,
  };
}

/**
 * Single planner for sync-mode bundle propagation. Derives the exact child write
 * set for preview, preflight, and execution so what is previewed and authorized
 * is identical to what the engine writes:
 * - Legacy non-boundary path: every child of the master (when `propagateFields` is non-empty).
 * - Boundary-crossing path (`close` | `reopen`): the affected subset (open children on close;
 *   master-propagated closed children on reopen), plus `unaffectedChildren` for UI previews.
 *
 * `options.lock`: only the propagating execution path locks child rows (`FOR UPDATE`, ordered
 * by `ticket_id`); previews and preflights pass `lock: false` (default).
 */
export async function planBundlePropagation(
  trx: Knex.Transaction,
  tenant: string,
  masterId: string,
  updateData: Record<string, unknown>,
  previousStatusId?: string | null,
  options: { lock?: boolean } = {}
): Promise<BundlePropagationPlan> {
  const settings = await tenantScopedTable(trx, 'ticket_bundle_settings', tenant)
    .where({ master_ticket_id: masterId })
    .first();
  const mode: BundleMode = settings?.mode === 'sync_updates' ? 'sync_updates' : 'link_only';

  if (mode !== 'sync_updates') {
    const nextStatusId =
      (typeof updateData.status_id === 'string' ? updateData.status_id : undefined) ??
      previousStatusId ??
      null;
    return {
      settings: settings ?? null,
      mode,
      crossesBoundary: null,
      writeSet: [],
      unaffectedChildren: [],
      propagateFields: {},
      nextStatusId,
      master: null,
    };
  }

  const masterRow = await tenantScopedTable(trx, 'tickets', tenant)
    .select('status_id', 'is_closed', 'closed_at', 'closed_by')
    .where({ ticket_id: masterId })
    .first();
  const master = masterRow
    ? {
        status_id: (masterRow.status_id as string | null) ?? null,
        is_closed: Boolean(masterRow.is_closed),
        closed_at: (masterRow.closed_at as string | null) ?? null,
        closed_by: (masterRow.closed_by as string | null) ?? null,
      }
    : null;

  const effectivePreviousStatusId =
    previousStatusId !== undefined ? previousStatusId : (master?.status_id ?? null);
  const nextStatusId =
    (typeof updateData.status_id === 'string' ? updateData.status_id : undefined) ??
    effectivePreviousStatusId ??
    master?.status_id ??
    null;

  const previousIsClosed = await readStatusIsClosed(trx, tenant, effectivePreviousStatusId);
  const nextIsClosed = await readStatusIsClosed(trx, tenant, nextStatusId);

  const crossesBoundary: TicketBundleBoundary | null =
    previousIsClosed !== null && nextIsClosed !== null && previousIsClosed !== nextIsClosed
      ? (nextIsClosed ? 'close' : 'reopen')
      : null;

  if (crossesBoundary === null) {
    const propagateFields: Record<string, unknown> = {};
    for (const key of ['status_id', 'assigned_to', 'priority_id', 'closed_by', 'closed_at']) {
      if (Object.prototype.hasOwnProperty.call(updateData, key)) {
        propagateFields[key] = updateData[key];
      }
    }
    if (Object.keys(propagateFields).length === 0) {
      return {
        settings: settings ?? null,
        mode,
        crossesBoundary: null,
        writeSet: [],
        unaffectedChildren: [],
        propagateFields,
        nextStatusId,
        master,
      };
    }

    const childQuery = tenantScopedTable(trx, 'tickets', tenant)
      .where({ master_ticket_id: masterId })
      .select([
        'ticket_id',
        'ticket_number',
        'title',
        'board_id',
        'itil_impact',
        'itil_urgency',
        'status_id',
        'assigned_to',
        'assigned_team_id',
        'priority_id',
        'closed_at',
        'closed_by',
        'is_closed',
      ])
      .orderBy('ticket_id', 'asc');
    const rawChildren = await (options.lock ? childQuery.forUpdate() : childQuery);
    const writeSet: DerivedBundleChildRow[] = rawChildren.map((row: Record<string, unknown>) => ({
      ticket_id: String(row.ticket_id),
      ticket_number: (row.ticket_number as string | null) ?? null,
      title: (row.title as string | null) ?? null,
      status_id: (row.status_id as string | null) ?? null,
      is_closed: Boolean(row.is_closed),
      assigned_to: (row.assigned_to as string | null) ?? null,
      assigned_team_id: (row.assigned_team_id as string | null) ?? null,
      priority_id: (row.priority_id as string | null) ?? null,
      board_id: (row.board_id as string | null) ?? null,
      itil_impact: (row.itil_impact as number | null) ?? null,
      itil_urgency: (row.itil_urgency as number | null) ?? null,
      closed_at: (row.closed_at as string | null) ?? null,
      closed_by: (row.closed_by as string | null) ?? null,
      propagation_id: null,
    }));

    return {
      settings: settings ?? null,
      mode,
      crossesBoundary: null,
      writeSet,
      unaffectedChildren: [],
      propagateFields,
      nextStatusId,
      master,
    };
  }

  const children = await deriveBundleChildren(trx, tenant, masterId, { lock: options.lock });
  const writeSet: DerivedBundleChildRow[] = [];
  const unaffectedChildren: BundlePropagationUnaffectedChild[] = [];

  for (const child of children) {
    const shape = toPreviewChild(child);
    if (crossesBoundary === 'close') {
      if (!child.is_closed) {
        writeSet.push(child);
      } else {
        unaffectedChildren.push({ ...shape, reason: 'already_closed' });
      }
    } else if (child.is_closed && child.propagation_id) {
      writeSet.push(child);
    } else if (child.is_closed) {
      unaffectedChildren.push({ ...shape, reason: 'independently_closed' });
    } else {
      unaffectedChildren.push({ ...shape, reason: 'already_open' });
    }
  }

  return {
    settings: settings ?? null,
    mode,
    crossesBoundary,
    writeSet,
    unaffectedChildren,
    propagateFields: {},
    nextStatusId,
    master,
  };
}

export interface PreviewBundleStatusPropagationOptions {
  /**
   * Enforces the same write-set update authority as the propagation engine:
   * when any child in the planned write set is unauthorized, throws the same
   * authority error instead of returning a partial list.
   */
  authorizeChildren?: (writeSet: ReadonlyArray<{ ticket_id: string }>) => Promise<void>;
  /**
   * Optional read filter over child ticket IDs so `unaffectedChildren` (and
   * any displayed children) omit tickets the reader cannot read.
   */
  filterReadableChildIds?: (childIds: readonly string[]) => Promise<ReadonlySet<string>>;
  /**
   * Optional read-filter + field-redaction projector for child rows surfaced in
   * the preview. Takes precedence over `filterReadableChildIds`.
   */
  projectPreviewChildren?: (preview: {
    affectedChildren: BundlePropagationChild[];
    unaffectedChildren: BundlePropagationUnaffectedChild[];
  }) => Promise<{
    affectedChildren: BundlePropagationChild[];
    unaffectedChildren: BundlePropagationUnaffectedChild[];
  }>;
}

/**
 * FR1 — read-only preview of what a master status change would do to children.
 * Returns `crossesBoundary: null` when the ticket is not a sync-mode master or
 * the change does not cross the open/closed boundary.
 */
export async function previewBundleStatusPropagation(
  trx: Knex.Transaction,
  tenant: string,
  masterTicketId: string,
  newStatusId: string,
  options?: PreviewBundleStatusPropagationOptions
): Promise<BundleStatusPropagationPreview> {
  const plan = await planBundlePropagation(
    trx,
    tenant,
    masterTicketId,
    { status_id: newStatusId },
    undefined,
    { lock: false }
  );

  if (plan.crossesBoundary === null) {
    return {
      mode: plan.mode,
      masterTicketId,
      newStatusId,
      crossesBoundary: null,
      affectedChildren: [],
      unaffectedChildren: [],
    };
  }

  if (plan.writeSet.length > 0 && options?.authorizeChildren) {
    await options.authorizeChildren(plan.writeSet);
  }

  let affectedChildren = plan.writeSet.map(toPreviewChild);
  let unaffectedChildren = plan.unaffectedChildren;
  if (options?.projectPreviewChildren) {
    const projected = await options.projectPreviewChildren({
      affectedChildren,
      unaffectedChildren,
    });
    affectedChildren = projected.affectedChildren;
    unaffectedChildren = projected.unaffectedChildren;
  } else if (options?.filterReadableChildIds) {
    const allIds = [
      ...affectedChildren.map((child) => child.ticket_id),
      ...unaffectedChildren.map((child) => child.ticket_id),
    ];
    if (allIds.length > 0) {
      const readableIds = await options.filterReadableChildIds(allIds);
      affectedChildren = affectedChildren.filter((child) => readableIds.has(child.ticket_id));
      unaffectedChildren = unaffectedChildren.filter((child) => readableIds.has(child.ticket_id));
    }
  } else if (options?.authorizeChildren) {
    // Fail-safe: never emit potentially unreadable unaffected children when
    // an update-authorization guard is active without a read projector/filter.
    unaffectedChildren = [];
  }

  return {
    mode: plan.mode,
    masterTicketId,
    newStatusId,
    crossesBoundary: plan.crossesBoundary,
    affectedChildren,
    unaffectedChildren,
  };
}

async function writeBundlePropagationActivity(
  trx: Knex.Transaction,
  ctx: BundleStatusPropagationContext,
  masterId: string,
  action: TicketBundleBoundary,
  childTicketIds: string[],
  propagated: boolean
): Promise<void> {
  const isSystem = ctx.isSystemActor === true;
  await writeTicketActivity(trx, {
    tenant: ctx.tenant,
    ticketId: masterId,
    eventType: TICKET_ACTIVITY_EVENT.BUNDLE_STATUS_PROPAGATED,
    entityType: TICKET_ACTIVITY_ENTITY.TICKET,
    entityId: masterId,
    actor: isSystem
      ? { actorType: TICKET_ACTIVITY_ACTOR.SYSTEM }
      : {
          actorType: TICKET_ACTIVITY_ACTOR.USER,
          userId: ctx.user.user_id,
          displayName: propagationDisplayName(ctx.user),
        },
    source: ctx.source ?? (isSystem ? TICKET_ACTIVITY_SOURCE.SYSTEM : TICKET_ACTIVITY_SOURCE.UI),
    occurredAt: nowIso(),
    details: {
      action,
      propagated,
      child_ticket_ids: childTicketIds,
    },
  });
}

/**
 * FR2/FR3/FR4/FR5/FR12 — the single child-propagation contract.
 *
 * Re-derives the affected children inside the caller's transaction (the client
 * preview is never trusted), writes the complete child row (`is_closed`
 * included), records/reverts propagation rows, and writes the master activity
 * row. Non-boundary changes keep the legacy sync behaviour.
 */
export async function propagateBundleMasterStatus(
  trx: Knex.Transaction,
  ctx: BundleStatusPropagationContext,
  masterId: string,
  updateData: Record<string, unknown>,
  options: PropagateBundleMasterStatusOptions = {}
): Promise<PropagateBundleMasterStatusResult> {
  if (options.preflightMode === 'link_only') {
    return { propagated: false, action: null, affectedChildIds: [] };
  }

  const plan = await planBundlePropagation(
    trx,
    ctx.tenant,
    masterId,
    updateData,
    ctx.previousMasterStatusId,
    { lock: true }
  );
  const { settings, master, nextStatusId, crossesBoundary, propagateFields } = plan;

  if (settings?.mode !== 'sync_updates') {
    return { propagated: false, action: null, affectedChildIds: [] };
  }

  // Human-work guard (R5.3): propagating assigned_to to children must not assign a non-internal user.
  if (Object.prototype.hasOwnProperty.call(updateData, 'assigned_to')) {
    const assignee = updateData.assigned_to as string | null | undefined;
    // The master and every child receive the assignee; a seat technician must be covered by each.
    const childRows = assignee
      ? await tenantScopedTable(trx, 'tickets', ctx.tenant).where({ master_ticket_id: masterId }).select('ticket_id')
      : [];
    await assertHumanWorkAssignee(trx, ctx.tenant, [assignee], [
      { kind: 'ticket', ticketId: masterId },
      ...childRows.map((row: { ticket_id: string }) => ({ kind: 'ticket' as const, ticketId: row.ticket_id })),
    ]);
  }

  if (crossesBoundary === null) {
    // Legacy sync: mirror workflow fields to every child, no propagation rows.
    if (Object.keys(propagateFields).length === 0) {
      return { propagated: false, action: null, affectedChildIds: [] };
    }
    assertBundlePropagationAuthority(ctx);
    await assertBundlePropagationChildrenAllowed(ctx, plan.writeSet);

    const childRows = plan.writeSet;

    // `tickets.is_closed` is authoritative. A closed child keeps its status on
    // a non-boundary master change; stamping the master's (open) status onto it
    // would make the next close preview classify it as open, so a later
    // propagated reopen would reopen a ticket closed independently.
    const patches = new Map<string, Record<string, unknown>>();
    for (const child of childRows) {
      const fields = { ...propagateFields };
      if (child.is_closed) delete fields.status_id;
      patches.set(child.ticket_id, await prepareBundleChildFields(trx, ctx.tenant, child, fields));
    }
    const fieldsForChild = (child: DerivedBundleChildRow) => patches.get(child.ticket_id)!;

    const childPublishes = childRows
      .map((child) => ({
        ticketId: child.ticket_id,
        updatedFields: diffTicketFields(
          child as unknown as Record<string, unknown>,
          { ...fieldsForChild(child), ...(propagateFields.assigned_to === null && child.assigned_to && child.assigned_team_id ? { assigned_team_id: null } : {}) }
        ),
      }))
      .filter((publish: { ticketId: string; updatedFields: string[] }) => publish.updatedFields.length > 0);

    const updatedAt = nowIso();
    const childSnapshots = new Map<string, Awaited<ReturnType<typeof captureTicketTransitionSnapshot>>>();
    for (const child of childRows) {
      childSnapshots.set(
        child.ticket_id,
        await captureTicketTransitionSnapshot(trx, ctx.tenant, child.ticket_id)
      );
    }

    const finalizeChildResources = await prepareChildResourceReassignments(trx, ctx.tenant, childRows, propagateFields, ctx.user.user_id);
    for (const group of groupChildPatches(patches)) {
      await tenantScopedTable(trx, 'tickets', ctx.tenant)
        .whereIn('ticket_id', group.ids)
        // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
        .update({
          ...group.fields,
          ...ticketStatusClockPatch(trx, group.fields.status_id as string | null | undefined),
          updated_by: ctx.user.user_id,
          updated_at: updatedAt,
        });
    }
    await finalizeChildResources();
    await recordChildAssigneeChanges(trx, ctx.tenant, childRows, propagateFields);

    for (const before of childSnapshots.values()) {
      await publishTicketTransitionsAfterCommit(trx, {
        tenant: ctx.tenant,
        before,
        actorUserId: ctx.user.user_id,
        statusChangedPayloadExtras: {
          suppressContactNotifications: options.suppressContactNotifications,
          suppressInternalNotifications: options.suppressInternalNotifications,
        },
      });
    }

    for (const publish of childPublishes) {
      registerAfterCommit(
        trx,
        () =>
          publishTicketUpdate({
            tenantId: ctx.tenant,
            ticketId: publish.ticketId,
            updatedFields: publish.updatedFields,
            updatedBy: { userId: ctx.user.user_id, displayName: propagationDisplayName(ctx.user) },
            updatedAt,
          }),
        `ticket-live-update ticket=${publish.ticketId}`
      );
    }

    return {
      propagated: false,
      action: null,
      affectedChildIds: childRows.map((row) => row.ticket_id),
    };
  }

  const affected = plan.writeSet;
  const affectedChildIds = affected.map((child) => child.ticket_id);

  if (affected.length === 0) {
    // Nothing to decide: no child crossed the boundary, so no propagation
    // activity row (a "children not updated" entry would be noise).
    return { propagated: false, action: crossesBoundary, affectedChildIds: [] };
  }

  assertBundlePropagationAuthority(ctx);
  if (options.propagateToChildren !== false) {
    await assertBundlePropagationChildrenAllowed(ctx, affected);
  }

  if (options.propagateToChildren === undefined) {
    let affectedChildren = affected.map(toPreviewChild);
    let unaffectedChildren = plan.unaffectedChildren;
    if (ctx.projectPreviewChildren) {
      const projected = await ctx.projectPreviewChildren({
        affectedChildren,
        unaffectedChildren,
      });
      affectedChildren = projected.affectedChildren;
      unaffectedChildren = projected.unaffectedChildren;
    } else if (ctx.filterReadableChildIds) {
      const allIds = [
        ...affectedChildren.map((child) => child.ticket_id),
        ...unaffectedChildren.map((child) => child.ticket_id),
      ];
      if (allIds.length > 0) {
        const readableIds = await ctx.filterReadableChildIds(allIds);
        affectedChildren = affectedChildren.filter((child) => readableIds.has(child.ticket_id));
        unaffectedChildren = unaffectedChildren.filter((child) => readableIds.has(child.ticket_id));
      }
    } else if (!ctx.isSystemActor && ctx.authorizeChildren) {
      // Fail-safe: never emit potentially unreadable unaffected children when
      // an update-authorization guard is active without a read filter.
      unaffectedChildren = [];
    }
    const preview: BundleStatusPropagationPreview = {
      mode: plan.mode,
      masterTicketId: masterId,
      newStatusId: nextStatusId as string,
      crossesBoundary,
      affectedChildren,
      unaffectedChildren,
    };
    throw new BundlePropagationConfirmationRequiredError(preview);
  }

  if (options.propagateToChildren === false) {
    await writeBundlePropagationActivity(trx, ctx, masterId, crossesBoundary, [], false);
    return { propagated: false, action: crossesBoundary, affectedChildIds: [] };
  }

  const propagateUpdatedAt = nowIso();
  const propagate: Record<string, unknown> = {
    status_id: master?.status_id ?? nextStatusId,
    is_closed: crossesBoundary === 'close',
    closed_at: crossesBoundary === 'close' ? master?.closed_at ?? null : null,
    closed_by: crossesBoundary === 'close' ? master?.closed_by ?? null : null,
    updated_by: ctx.user.user_id,
    updated_at: propagateUpdatedAt,
  };
  if (Object.prototype.hasOwnProperty.call(updateData, 'assigned_to')) {
    propagate.assigned_to = updateData.assigned_to;
  }
  if (Object.prototype.hasOwnProperty.call(updateData, 'priority_id')) {
    propagate.priority_id = updateData.priority_id;
  }
  const patches = new Map<string, Record<string, unknown>>();
  for (const child of affected) {
    patches.set(child.ticket_id, await prepareBundleChildFields(trx, ctx.tenant, child, propagate));
  }
  const propagateForChild = (childId: string) => patches.get(childId)!;

  const childPublishes = affected
    .map((child) => ({
      ticketId: child.ticket_id,
      updatedFields: diffTicketFields(
        child as unknown as Record<string, unknown>,
        {
          ...propagateForChild(child.ticket_id),
          ...(propagate.assigned_to === null && child.assigned_to && child.assigned_team_id ? { assigned_team_id: null } : {}),
        }
      ),
    }))
    .filter((publish) => publish.updatedFields.length > 0);

  const propagateSnapshots = new Map<string, Awaited<ReturnType<typeof captureTicketTransitionSnapshot>>>();
  for (const childId of affectedChildIds) {
    propagateSnapshots.set(childId, await captureTicketTransitionSnapshot(trx, ctx.tenant, childId));
  }

  const finalizeChildResources = await prepareChildResourceReassignments(trx, ctx.tenant, affected, propagate, ctx.user.user_id);
  for (const { fields, ids } of groupChildPatches(patches)) {
    await tenantScopedTable(trx, 'tickets', ctx.tenant)
      .whereIn('ticket_id', ids)
      // LEVERAGE: pattern ticket-status-write — spread the status clock patch into every tickets.status_id UPDATE
      .update({ ...fields, ...ticketStatusClockPatch(trx, fields.status_id as string | null | undefined) });
  }
  await finalizeChildResources();
  await recordChildAssigneeChanges(trx, ctx.tenant, affected, propagate);

  for (const before of propagateSnapshots.values()) {
    await publishTicketTransitionsAfterCommit(trx, {
      tenant: ctx.tenant,
      before,
      actorUserId: ctx.user.user_id,
      statusChangedPayloadExtras: {
        suppressContactNotifications: options.suppressContactNotifications,
        suppressInternalNotifications: options.suppressInternalNotifications,
      },
    });
  }

  const occurredAt = nowIso();
  if (crossesBoundary === 'close') {
    // Revert any row still active for an affected child before inserting the
    // new close row. A child can hold a stale active row when it was reopened
    // through a write path that did not revert the ledger. The per-child
    // partial unique index (tenant, child_ticket_id) WHERE reverted_at IS NULL
    // would otherwise abort this whole master status change. Reverting first
    // lets the new row record the current child_previous_status_id and
    // propagated_by rather than skipping the child.
    await tenantScopedTable(trx, 'ticket_bundle_status_propagations', ctx.tenant)
      .whereIn('child_ticket_id', affectedChildIds)
      .whereNull('reverted_at')
      .update({ reverted_at: occurredAt, reverted_by: ctx.user.user_id });

    const rows = affected.map((child) => ({
      tenant: ctx.tenant,
      propagation_id: uuidv4(),
      master_ticket_id: masterId,
      child_ticket_id: child.ticket_id,
      action: 'close',
      child_previous_status_id: child.status_id,
      propagated_by: ctx.user.user_id,
      propagated_at: occurredAt,
    }));
    await tenantScopedTable(trx, 'ticket_bundle_status_propagations', ctx.tenant).insert(rows);
  } else {
    await tenantScopedTable(trx, 'ticket_bundle_status_propagations', ctx.tenant)
      .where({ master_ticket_id: masterId })
      .whereIn('child_ticket_id', affectedChildIds)
      .whereNull('reverted_at')
      .update({ reverted_at: occurredAt, reverted_by: ctx.user.user_id });
  }

  for (const publish of childPublishes) {
    registerAfterCommit(
      trx,
      () =>
        publishTicketUpdate({
          tenantId: ctx.tenant,
          ticketId: publish.ticketId,
          updatedFields: publish.updatedFields,
          updatedBy: { userId: ctx.user.user_id, displayName: propagationDisplayName(ctx.user) },
          updatedAt: propagateUpdatedAt,
        }),
      `ticket-live-update ticket=${publish.ticketId}`
    );
  }

  await writeBundlePropagationActivity(trx, ctx, masterId, crossesBoundary, affectedChildIds, true);
  return { propagated: true, action: crossesBoundary, affectedChildIds };
}

/**
 * FR4 — mark a child's active propagation row reverted when it leaves a bundle,
 * so a later master reopen cannot touch a ticket that is no longer a child.
 */
export async function revertBundlePropagationForChild(
  trx: Knex.Transaction,
  tenant: string,
  childTicketId: string,
  revertedBy: string | null
): Promise<void> {
  await tenantScopedTable(trx, 'ticket_bundle_status_propagations', tenant)
    .where({ child_ticket_id: childTicketId })
    .whereNull('reverted_at')
    .update({ reverted_at: nowIso(), reverted_by: revertedBy });
}

/**
 * FR4 — mark every active propagation row for a master's children reverted
 * (unbundle). Scoping by master keeps rows that belong to other masters intact.
 */
export async function revertBundlePropagationsForMaster(
  trx: Knex.Transaction,
  tenant: string,
  masterTicketId: string,
  revertedBy: string | null
): Promise<void> {
  await tenantScopedTable(trx, 'ticket_bundle_status_propagations', tenant)
    .where({ master_ticket_id: masterTicketId })
    .whereNull('reverted_at')
    .update({ reverted_at: nowIso(), reverted_by: revertedBy });
}
