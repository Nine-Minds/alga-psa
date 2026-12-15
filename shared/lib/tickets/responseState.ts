import type { Knex } from 'knex';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { isClientUserType, isMspPrincipalUserType, type IEventPublisher, type TicketResponseState } from '@alga-psa/types';
import type { WorkflowEventPublishContext } from '@alga-psa/event-schemas';
import { buildTicketResponseStateChangedPayload } from './ticketWorkflowEventPayloads';

/**
 * Shared "comment added" response-state engine.
 *
 * Every surface that adds a ticket comment (MSP UI action, REST API, ...) must
 * resolve the author type the same way, move `tickets.response_state` by the
 * same rules, and announce the change exactly once. Those rules live here, in
 * `shared`, because both `packages/tickets` and `server` already depend on it
 * (neither can import the other without a cycle).
 *
 * Rules (server/migrations/20260104120000_add_response_state_to_tickets.cjs):
 *  - internal note                         -> no change
 *  - client-visible comment from staff     -> awaiting_client
 *  - comment from a client / contact       -> awaiting_internal
 *  - closing the ticket                    -> cleared (see publishResponseStateChange)
 *
 * The state write happens in the caller's transaction. The
 * TICKET_RESPONSE_STATE_CHANGED event is the single source for the outbound
 * `ticket.response_state_changed` webhook and is published after commit.
 * There is no database trigger that emits it.
 */

export type CommentAuthorType = 'internal' | 'client' | 'unknown';
export type ResponseStateTrigger = 'comment' | 'manual' | 'close';

/**
 * Whether response-state tracking is enabled for a tenant. Reads
 * tenant_settings.ticket_display_settings with fallback to the nested
 * settings.ticketing.display path. Defaults to enabled.
 */
export async function isResponseStateTrackingEnabled(tenant: string, knex: Knex): Promise<boolean> {
  const row = await tenantDb(knex, tenant)
    .table('tenant_settings')
    .select('ticket_display_settings', 'settings')
    .first();

  const fromColumn = (row?.ticket_display_settings as any) || {};
  const nested = ((row?.settings as any)?.ticketing?.display) || {};
  const display = Object.keys(fromColumn).length ? fromColumn : nested;

  return display.responseStateTrackingEnabled ?? true;
}

/**
 * Derive the comment author type (and linked contact) from the authenticated
 * user. An internal user is `internal`; any other existing user is `client`
 * and carries the contact linkage the UI path records on the comment row.
 */
export async function resolveCommentAuthor(
  trx: Knex | Knex.Transaction,
  tenant: string,
  userId: string | null | undefined
): Promise<{ authorType: CommentAuthorType; contactId: string | null }> {
  if (!userId) {
    return { authorType: 'unknown', contactId: null };
  }
  const user = await tenantDb(trx, tenant)
    .table('users')
    .select('user_type', 'contact_id')
    .where({ user_id: userId })
    .first();

  if (!user) {
    return { authorType: 'unknown', contactId: null };
  }
  // internal and service principals are MSP-side authors (a service user is never a client author).
  if (isMspPrincipalUserType(user.user_type)) {
    return { authorType: 'internal', contactId: null };
  }
  if (isClientUserType(user.user_type)) {
    return { authorType: 'client', contactId: user.contact_id ?? null };
  }
  return { authorType: 'unknown', contactId: null };
}

/** Pure rule table: the state a comment moves the ticket to. */
export function nextResponseStateForComment(
  previousState: TicketResponseState,
  authorType: CommentAuthorType,
  isInternal: boolean
): TicketResponseState {
  if (isInternal) return previousState;
  if (authorType === 'internal') return 'awaiting_client';
  if (authorType === 'client') return 'awaiting_internal';
  return previousState;
}

export interface ResponseStateChangedPayload {
  tenantId: string;
  occurredAt: string;
  ticketId: string;
  userId: string | null;
  previousResponseState: TicketResponseState;
  newResponseState: TicketResponseState;
  previousState: TicketResponseState;
  newState: TicketResponseState;
  trigger: ResponseStateTrigger;
}

/**
 * The one place that shapes the TICKET_RESPONSE_STATE_CHANGED payload. Every
 * path (after-commit publish, durable outbox row) must build it here so the
 * webhook body is identical whatever the source. `userId` is null when the
 * author has no user (e.g. an inbound email from a bare contact).
 */
export function buildResponseStateChangedPayload(params: {
  tenant: string;
  ticketId: string;
  userId: string | null;
  previousState: TicketResponseState;
  newState: TicketResponseState;
  trigger: ResponseStateTrigger;
  occurredAt?: string;
}): ResponseStateChangedPayload {
  return {
    tenantId: params.tenant,
    occurredAt: params.occurredAt ?? new Date().toISOString(),
    ticketId: params.ticketId,
    userId: params.userId,
    previousResponseState: params.previousState,
    newResponseState: params.newState,
    previousState: params.previousState,
    newState: params.newState,
    trigger: params.trigger,
  };
}

export type ResponseStateAnnounceOptions = {
  /**
   * Optional deterministic outbox key for secondary transitions emitted in the
   * same inbound-email transaction (e.g. propagated bundle-master updates).
   */
  eventKey?: string;
};

/**
 * Sink that announces a response-state change. Called inside the caller's
 * transaction, only when the state really changed. A sink must not publish
 * synchronously: it either registers an after-commit hook or writes a durable
 * outbox row that is dispatched after commit.
 */
export type ResponseStateAnnouncer = (
  trx: Knex.Transaction,
  payload: ResponseStateChangedPayload,
  options?: ResponseStateAnnounceOptions
) => void | Promise<void>;

/** Event contract shared by immediate publication and durable outbox replay. */
export function buildResponseStateChangedEvent(payload: ResponseStateChangedPayload) {
  const ctx: WorkflowEventPublishContext = {
    tenantId: payload.tenantId,
    occurredAt: payload.occurredAt,
    actor: payload.userId ? { actorType: 'USER', actorUserId: payload.userId } : { actorType: 'SYSTEM' },
  };
  return {
    eventType: 'TICKET_RESPONSE_STATE_CHANGED' as const,
    payload: buildTicketResponseStateChangedPayload({
      ticketId: payload.ticketId,
      userId: payload.userId,
      previousState: payload.previousState,
      newState: payload.newState,
      trigger: payload.trigger,
    }),
    ctx,
  };
}

/** Default sink: publish after the owning transaction commits. */
export const announceAfterCommit: ResponseStateAnnouncer = (trx, payload) => {
  registerAfterCommit(
    trx,
    async () => {
      const { publishWorkflowEvent } = await import('@alga-psa/event-bus/publishers');
      await publishWorkflowEvent(buildResponseStateChangedEvent(payload));
    },
    `TICKET_RESPONSE_STATE_CHANGED ticket=${payload.ticketId}`
  );
};

/**
 * Pick the sink for an injected event publisher. The durable inbound-email
 * outbox publisher records the event as an outbox row in the transaction;
 * anything else (or no publisher) uses the default after-commit publish.
 */
export function announcerFor(eventPublisher?: IEventPublisher): ResponseStateAnnouncer {
  if (
    eventPublisher &&
    (eventPublisher as { __inboundOutboxPublisher?: boolean }).__inboundOutboxPublisher === true &&
    typeof eventPublisher.publishResponseStateChanged === 'function'
  ) {
    return (_trx, payload, options) => eventPublisher.publishResponseStateChanged!(payload, options);
  }
  return announceAfterCommit;
}

/**
 * Announce a response-state change after the owning transaction commits.
 * The only publisher of TICKET_RESPONSE_STATE_CHANGED for comment and
 * API-driven transitions; callers must not publish it themselves.
 */
export function publishResponseStateChange(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    ticketId: string;
    userId: string | null;
    previousState: TicketResponseState;
    newState: TicketResponseState;
    trigger: ResponseStateTrigger;
    occurredAt?: string;
  }
): void {
  if (params.previousState === params.newState) return;
  announceAfterCommit(trx, buildResponseStateChangedPayload(params));
}

export const BUNDLE_MASTER_RESPONSE_STATE_OUTBOX_EVENT_KEY = 'bundle-master-response-state-changed';

/**
 * Apply the comment rules to the ticket inside the caller's transaction and
 * announce the change (via `announce`, default after-commit publish). Skips
 * both when tracking is disabled for the tenant.
 *
 * When a public client comment lands on a bundled child in `sync_updates` mode
 * and its master is open, propagates `awaiting_internal` to the master in the
 * same transaction and announces via the same sink (using a distinct outbox
 * event key so child and master outbox rows never collide).
 */
export async function applyCommentResponseState(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    ticketId: string;
    authorType: CommentAuthorType;
    isInternal: boolean;
    userId: string | null;
    announce?: ResponseStateAnnouncer;
  }
): Promise<{ previousState: TicketResponseState; newState: TicketResponseState }> {
  const { tenant, ticketId } = params;

  if (!(await isResponseStateTrackingEnabled(tenant, trx))) {
    return { previousState: null, newState: null };
  }

  const ticket = await tenantDb(trx, tenant)
    .table('tickets')
    .select('response_state', 'master_ticket_id')
    .where({ ticket_id: ticketId })
    .first();

  const previousState = (ticket?.response_state || null) as TicketResponseState;
  const newState = nextResponseStateForComment(previousState, params.authorType, params.isInternal);
  const announce = params.announce ?? announceAfterCommit;

  if (newState !== previousState) {
    await tenantDb(trx, tenant)
      .table('tickets')
      .where({ ticket_id: ticketId })
      .update({ response_state: newState });

    const payload = buildResponseStateChangedPayload({
      tenant,
      ticketId,
      userId: params.userId,
      previousState,
      newState,
      trigger: 'comment',
    });
    await announce(trx, payload);
  }

  const masterTicketId = (ticket?.master_ticket_id as string | null | undefined) ?? null;
  if (!params.isInternal && params.authorType === 'client' && masterTicketId) {
    const bundleSettings = await tenantDb(trx, tenant)
      .table('ticket_bundle_settings')
      .select('mode')
      .where({ master_ticket_id: masterTicketId })
      .first();

    if (bundleSettings?.mode === 'sync_updates') {
      const scopedDb = tenantDb(trx, tenant);
      const master = await scopedDb
        .tenantJoin(
          scopedDb.table('tickets as t'),
          'statuses as s',
          't.status_id',
          's.status_id',
          { type: 'left' }
        )
        .select('t.ticket_id', 't.response_state', 't.is_closed', 's.is_closed as status_is_closed')
        .where({ 't.ticket_id': masterTicketId })
        .first();

      const masterIsClosed = Boolean(master?.is_closed) || Boolean(master?.status_is_closed);
      if (master && !masterIsClosed) {
        const masterPreviousState = (master.response_state || null) as TicketResponseState;
        const masterNewState: TicketResponseState = 'awaiting_internal';

        if (masterNewState !== masterPreviousState) {
          await tenantDb(trx, tenant)
            .table('tickets')
            .where({ ticket_id: masterTicketId })
            .update({ response_state: masterNewState });

          const masterPayload = buildResponseStateChangedPayload({
            tenant,
            ticketId: masterTicketId,
            userId: params.userId,
            previousState: masterPreviousState,
            newState: masterNewState,
            trigger: 'comment',
          });
          await announce(trx, masterPayload, {
            eventKey: BUNDLE_MASTER_RESPONSE_STATE_OUTBOX_EVENT_KEY,
          });
        }
      }
    }
  }

  return { previousState, newState };
}
