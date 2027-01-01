import { mainStreamCommentSql } from '@alga-psa/shared/lib/commentAudience';
import type { Knex } from 'knex';
import { withAdminTransaction, tenantDb } from '@alga-psa/db';
import { claimDelivery, finishDelivery, flagStaleSendingDeliveries, CO_MANAGED_LEDGER } from '@alga-psa/shared/lib/deliveryLedger';
import { normalizeEmailAddress } from '@alga-psa/shared/lib/email/addressUtils';
import { contactEmailMatch } from '@alga-psa/shared/lib/email/contactEmailMatch';
import { resolveCommentAudience } from '@alga-psa/shared/lib/commentAudience';
import {
  decideReplyToken, parseCm2Metadata, coManagedInboundOperationId,
  type CoManagedDeliveryProvider, type CommentDeliveryPlan, type InboundSender, type RoutingDelivery, type DeliveryRecipient, type InboundAdmission,
} from '@alga-psa/shared/lib/coManagedDelivery';
import { withCoManagedNotificationRecipient, withCoManagedSharedWork } from './sharedWork';
import { withCoManagedCustomerTicket } from './customerWork';
import { projectTaskAudience } from './projectTaskAudience';
import { ROUTING_IN_APP_KIND, ROUTING_EMAIL_KIND, type CoManagedRoutingPayload } from './routingOutbox';
import { isCoManagedSharedWorkError, withCoManagedMailCredential } from './sharedWorkIdentity';
// LEVERAGE: friction customer-ticket-read-authorizer — only the per-record tickets authorizer evaluates bundle/contact-visibility narrowing, but it is shaped for a server action (throws, wants a full IUserWithRoles); we wrap it in try/catch and feed it a raw users row.
import { authorizeTicketRecordAccessDecision } from '@alga-psa/authorization/ticketRecordAuthorization';
import { hasPermission } from '@alga-psa/authorization/rbac';
import type { IUserWithRoles } from '@alga-psa/types';

const normalize = (email: unknown) => String(email ?? '').trim().toLowerCase();

function isReplyTokenExpired(expiresAt: unknown, now = Date.now()): boolean {
  const expiration = expiresAt instanceof Date
    ? expiresAt.getTime()
    : typeof expiresAt === 'string' && expiresAt.trim() !== ''
      ? Date.parse(expiresAt)
      : Number.NaN;
  return !Number.isFinite(expiration) || expiration <= now;
}

type CustomerUserRow = { user_id: string; email: string | null; is_inactive: boolean } & Record<string, unknown>;

/**
 * Current-state gate for a captured customer recipient: active user, still the ticket's assignee (a hand-back
 * notice is addressed to the owner), holds coarse ticket:read RBAC, and passes tenant-local per-record authorization.
 * The record authorizer's kernel uses `rbacEvaluator: async () => true` (narrowing only), so RBAC must be checked here,
 * as ticketActions.ts does. `hasPermission` needs user_id/user_type/tenant, all present on the raw users row.
 */
async function customerRecipientPermitted(trx: Knex.Transaction, tenant: string, ticketId: string, user: CustomerUserRow | undefined, ticketRow: Record<string, any>) {
  if (!user || user.is_inactive) return { permitted: false, redactedFields: null };
  if (ticketRow.assigned_to !== user.user_id) return { permitted: false, redactedFields: null };
  if (!(await hasPermission({ user_id: user.user_id, user_type: user.user_type as any, tenant }, 'ticket', 'read', trx))) return { permitted: false, redactedFields: null };
  try {
    const { decision } = await authorizeTicketRecordAccessDecision({ trx, tenant, user: user as unknown as IUserWithRoles, ticketId, action: 'read', ticketRow: ticketRow as any });
    return { permitted: true, redactedFields: decision.redactedFields ?? null };
  } catch (error) {
    // Relies on the documented messages in ticketRecordAuthorization.ts ('Ticket not found' / 'Permission denied: ...');
    // anything else (DB errors etc.) is rethrown so the row stays pending and is retried.
    if (error instanceof Error && /^(Permission denied|Ticket not found)/.test(error.message)) return { permitted: false, redactedFields: null };
    throw error;
  }
}

/** A shared ticket: its work row in the customer tenant, the live relationship, and the revoke history. */
async function loadSharedTicket(trx: Knex.Transaction, tenant: string, ticketId: string) {
  const work = await tenantDb(trx, tenant).table('co_management_ticket_work').where({ ticket_id: ticketId }).first('relationship_id', 'work_id', 'grant_revoked_at', 'first_escalated_at');
  if (!work) return null;
  const relationship = await tenantDb(trx, tenant).table('co_management_relationships')
    .where({ relationship_id: work.relationship_id, state: 'active' }).whereNull('ended_at').first('sponsor_tenant', 'sponsor_client_id');
  if (!relationship) return null;
  const revokes = await tenantDb(trx, tenant).table('co_management_ticket_handoffs')
    .where({ relationship_id: work.relationship_id, ticket_id: ticketId, transition: 'access_revoked' }).count<{ count: string }[]>('* as count');
  return { work, relationship, relationshipId: work.relationship_id as string, grantGeneration: Number(revokes?.[0]?.count ?? 0) };
}

async function threadForComment(trx: Knex.Transaction, tenant: string, commentId: string) {
  const comment = await tenantDb(trx, tenant).table('comments').where({ comment_id: commentId })
    .whereRaw('?', [mainStreamCommentSql(trx, 'comments')]).first('thread_id', 'is_internal');
  if (!comment) return null;
  const thread = comment.thread_id ? await tenantDb(trx, tenant).table('comment_threads').where({ thread_id: comment.thread_id }).first('collaboration_audience', 'is_internal') : null;
  return { threadId: (comment.thread_id as string | null) ?? null, audience: resolveCommentAudience(thread ?? { is_internal: comment.is_internal }) };
}

async function authorizeInboundActor(trx: Knex, input: {
  tenant: string; ticketId: string; userId: string; actorTenant: string;
  relationshipId: string; operationId: string;
}): Promise<boolean> {
  const actor = { kind: 'session' as const, tenant: input.actorTenant, userId: input.userId,
    sessionId: input.operationId };
  const resource = { tenant: input.tenant, relationshipId: input.relationshipId,
    kind: 'ticket' as const, id: input.ticketId };
  const authorize = input.actorTenant === input.tenant ? withCoManagedCustomerTicket : withCoManagedSharedWork;
  try {
    await withCoManagedMailCredential(actor, () => authorize(trx, actor, resource, 'update',
      context => authorize(context.trx, actor, resource, 'read', async () => undefined)));
    return true;
  } catch (error) {
    if (!isCoManagedSharedWorkError(error)) throw error;
    return false;
  }
}

/** Sponsor-side participants: the MSP user/team assigned on the sponsor's ticket reference. */
export async function sponsorParticipants(trx: Knex.Transaction, tenant: string, ticketId: string, shared: { relationshipId: string; relationship: { sponsor_tenant: string } }) {
  const sponsor = tenantDb(trx, shared.relationship.sponsor_tenant);
  const reference = await sponsor.table('co_managed_ticket_references')
    .where({ relationship_id: shared.relationshipId, ticket_id: ticketId, customer_tenant: tenant }).first('assigned_to', 'assigned_team_id');
  if (!reference) return [] as DeliveryRecipient[];
  const rows: Array<{ user_id: string; email: string; kind: 'msp_user' | 'team' }> = [];
  if (reference.assigned_to) {
    const user = await sponsor.table('users').where({ user_id: reference.assigned_to, user_type: 'internal', is_inactive: false }).first('user_id', 'email');
    if (user?.email) rows.push({ user_id: user.user_id, email: user.email, kind: 'msp_user' });
  }
  if (reference.assigned_team_id) {
    const query = sponsor.table('team_members as tm').where('tm.team_id', reference.assigned_team_id).select('u.user_id', 'u.email');
    sponsor.tenantJoin(query, 'users as u', 'tm.user_id', 'u.user_id');
    for (const member of await query.where({ 'u.user_type': 'internal', 'u.is_inactive': false })) {
      if (member.email) rows.push({ user_id: member.user_id, email: member.email, kind: 'team' });
    }
  }
  return rows.map((row): DeliveryRecipient => ({ kind: row.kind, principalId: row.user_id, email: row.email }));
}

export function createCoManagedDeliveryProvider(): CoManagedDeliveryProvider {
  return {
    async pendingRouting(tenant, opts = {}) {
      return withAdminTransaction(async (trx) => {
        const query = tenantDb(trx, tenant).table('co_management_deliveries')
          .whereIn('delivery_kind', [ROUTING_IN_APP_KIND, ROUTING_EMAIL_KIND]).whereIn('state', ['pending', 'failed'])
          .orderBy('created_at').limit(opts.limit ?? 100);
        if (opts.sourceId) query.where('source_id', opts.sourceId);
        const out: RoutingDelivery[] = [];
        const tickets = new Map<string, Record<string, any> | undefined>();
        const rows = await query;
        // One users query for the whole batch (customer-side principals only), not one per row.
        const customerIds = new Set<string>();
        const sponsorIdsByTenant = new Map<string, Set<string>>();
        for (const row of rows) {
          const p = (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as { principalId?: string; sponsorTenant?: string } | null;
          if (p?.principalId) {
            if (row.recipient_kind === 'msp_user' || row.recipient_kind === 'team') {
              if (!sponsorIdsByTenant.has(p.sponsorTenant ?? '')) sponsorIdsByTenant.set(p.sponsorTenant ?? '', new Set());
              sponsorIdsByTenant.get(p.sponsorTenant ?? '')!.add(p.principalId);
            } else customerIds.add(p.principalId);
          }
        }
        const customerUsers = new Map<string, CustomerUserRow>();
        if (customerIds.size) {
          for (const u of await tenantDb(trx, tenant).table('users').whereIn('user_id', [...customerIds])) customerUsers.set(u.user_id, u as CustomerUserRow);
        }
        const sponsorUsers = new Map<string, CustomerUserRow>();
        for (const [sponsorTenant, ids] of sponsorIdsByTenant) {
          if (sponsorTenant) for (const u of await tenantDb(trx, sponsorTenant).table('users').whereIn('user_id', [...ids])) sponsorUsers.set(`${sponsorTenant}:${u.user_id}`, u as CustomerUserRow);
        }
        for (const row of rows) {
          const payload = (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as (CoManagedRoutingPayload & { principalId: string }) | null;
          if (!payload) continue;
          if (!tickets.has(payload.ticketId)) {
            tickets.set(payload.ticketId, await tenantDb(trx, tenant).table('tickets').where({ ticket_id: payload.ticketId })
              .first('ticket_id', 'ticket_number', 'title', 'assigned_to', 'entered_by', 'client_id', 'board_id', 'assigned_team_id', 'contact_name_id', 'billing_profile_id', 'attributes'));
          }
          const ticket = tickets.get(payload.ticketId);
          const sponsorSide = row.recipient_kind === 'msp_user' || row.recipient_kind === 'team';
          let allowed = !!ticket;
          let redactedFields: readonly string[] | null = null;
          if (allowed && sponsorSide) {
            try {
              const user = sponsorUsers.get(`${payload.sponsorTenant}:${payload.principalId}`);
              allowed = Boolean(user && !user.is_inactive && user.user_type === 'internal');
              if (allowed) redactedFields = await withCoManagedNotificationRecipient(trx as unknown as Knex, { kind: 'notification_recipient', tenant: payload.sponsorTenant, userId: payload.principalId },
                { tenant, relationshipId: payload.relationshipId, kind: 'ticket', id: payload.ticketId }, async context => context.redactedFields);
            } catch (error) {
              if (!isCoManagedSharedWorkError(error)) throw error;
              allowed = false;
            }
          }
          let principalId: string = payload.principalId;
          let email: string | undefined = row.delivery_kind === ROUTING_EMAIL_KIND ? row.recipient : undefined;
          if (allowed && sponsorSide) {
            const user = sponsorUsers.get(`${payload.sponsorTenant}:${payload.principalId}`);
            if (row.delivery_kind === ROUTING_EMAIL_KIND) {
              email = normalize(user?.email) || undefined;
              if (!email) allowed = false;
            }
          }
          if (allowed && !sponsorSide) {
            // Customer side: never trust the captured snapshot. Re-resolve against the CURRENT user and ticket.
            const user = customerUsers.get(payload.principalId);
            const access = await customerRecipientPermitted(trx, tenant, payload.ticketId, user, ticket as Record<string, any>);
            allowed = access.permitted;
            redactedFields = access.redactedFields;
            if (allowed && user) {
              principalId = user.user_id;
              if (row.delivery_kind === ROUTING_EMAIL_KIND) {
                email = normalize(user.email) || undefined;
                if (!email) allowed = false; // no current address: skip, never fall back to the captured one
              }
            }
          }
          out.push({ tenant, deliveryKind: row.delivery_kind, sourceId: row.source_id, event: payload.event,
            recipient: { kind: row.recipient_kind, principalId, email, redactedFields }, ledgerRecipient: row.recipient,
            recipientTenant: sponsorSide ? payload.sponsorTenant : tenant, ticketId: payload.ticketId,
            ticketNumber: ticket?.ticket_number ?? '', ticketTitle: ticket?.title ?? '', actorName: payload.actorName, actorOrganization: payload.actorOrganization, allowed: allowed && Array.isArray(redactedFields) });
        }
        return out;
      });
    },

    async flagStaleRoutingSending(tenant, olderThanMs) {
      // write-admission: exempt — delivery-ledger reconciliation flag on a stale claim, not a co-managed work write
      return withAdminTransaction((trx) => flagStaleSendingDeliveries(trx, CO_MANAGED_LEDGER, tenant, [ROUTING_IN_APP_KIND, ROUTING_EMAIL_KIND], olderThanMs));
    },

    async planTicketComment(tenant, ticketId, commentId): Promise<CommentDeliveryPlan | null> {
      return withAdminTransaction(async (trx) => {
        const shared = await loadSharedTicket(trx, tenant, ticketId);
        // Not shared, or the grant was revoked: the ticket is the customer's alone again.
        if (!shared || shared.work.grant_revoked_at || !shared.work.first_escalated_at) return null;
        const thread = await threadForComment(trx, tenant, commentId);
        if (!thread) return null;
        let sponsorRecipients: DeliveryRecipient[] = [];
        if (thread.audience !== 'organization_private') {
          const resource = { tenant, relationshipId: shared.relationshipId, kind: 'ticket' as const, id: ticketId };
          for (const candidate of await sponsorParticipants(trx, tenant, ticketId, shared)) {
            try {
              // Each recipient is re-checked against its OWN current policy; a denied one is simply skipped.
              const redactedFields = await withCoManagedNotificationRecipient(trx as unknown as Knex,
                { kind: 'notification_recipient', tenant: shared.relationship.sponsor_tenant, userId: candidate.principalId }, resource, async context => context.redactedFields);
              sponsorRecipients.push({ ...candidate, redactedFields });
            } catch (error) {
              if (!isCoManagedSharedWorkError(error)) throw error;
            }
          }
        }
        return {
          audience: thread.audience, threadId: thread.threadId, relationshipId: shared.relationshipId, sponsorTenant: shared.relationship.sponsor_tenant as string, sponsorRecipients,
          replyTokenMetadata: { namespace: 'cm', version: 2, relationshipId: shared.relationshipId, grantGeneration: shared.grantGeneration, threadId: thread.threadId },
        };
      });
    },

    async reauthorizeCommentRecipient(input) {
      const plan = await this.planTicketComment(input.tenant, input.ticketId, input.commentId);
      if (!plan || plan.relationshipId !== input.relationshipId || plan.sponsorTenant !== input.sponsorTenant) return null;
      return plan.sponsorRecipients.find((recipient) => recipient.principalId === input.principalId &&
        (recipient.kind === 'msp_user' || recipient.kind === 'team')) ?? null;
    },

    async planTaskComment(tenant, taskCommentId) {
      return withAdminTransaction(async (trx) => {
        const comment = await tenantDb(trx, tenant).table('project_task_comments').where({ task_comment_id: taskCommentId }).first('thread_id');
        const thread = comment?.thread_id
          ? await tenantDb(trx, tenant).table('comment_threads').where({ thread_id: comment.thread_id }).first('collaboration_audience', 'is_internal')
          : null;
        return { audience: projectTaskAudience(thread ?? {}) };
      });
    },

    async claim(tenant, kind, sourceId, recipient) {
      return withAdminTransaction((trx) => claimDelivery(trx, CO_MANAGED_LEDGER, tenant,
        { delivery_kind: kind, source_id: sourceId, recipient: recipient.email ?? recipient.principalId }, { recipient_kind: recipient.kind }));
    },

    async finish(tenant, kind, sourceId, recipient, state, outcome) {
      await withAdminTransaction((trx) => finishDelivery(trx, CO_MANAGED_LEDGER, tenant,
        { delivery_kind: kind, source_id: sourceId, recipient: recipient.email ?? recipient.principalId }, state, { error: outcome?.error, errorCode: outcome?.code }));
    },

    async authorizeInboundInternalReply(connection, input) {
      const trx = connection as Knex.Transaction;
      const db = tenantDb(trx, input.tenant);
      const work = await db.table('co_management_ticket_work')
        .where({ ticket_id: input.ticketId }).first('relationship_id', 'grant_revoked_at');
      if (work?.grant_revoked_at) return false;
      const relationshipQuery = db.table('co_management_relationships')
        .where({ state: 'active' }).whereNull('ended_at');
      if (work) relationshipQuery.where('relationship_id', work.relationship_id);
      const relationship = await relationshipQuery.first('relationship_id');
      if (!relationship) return !work;
      return authorizeInboundActor(trx, {
        ...input, actorTenant: input.tenant, relationshipId: relationship.relationship_id,
      });
    },

    async admitReplyToken(tenant, token, metadata, inboundSender: InboundSender): Promise<InboundAdmission> {
      const parsed = parseCm2Metadata(metadata);
      if (!parsed) {
        // cm1 (or an unparseable cm2) never reaches a comment write.
        return decideReplyToken(token, metadata, null).action === 'fall_through'
          ? { admitted: false, reason: 'not_served', acknowledge: false }
          : { admitted: false, reason: 'legacy_token', acknowledge: true };
      }
      return withAdminTransaction(async (trx): Promise<InboundAdmission> => {
        const record = await tenantDb(trx, tenant).table('email_reply_tokens').where({ token }).first('ticket_id', 'comment_id', 'expires_at');
        const ticketId = record?.ticket_id as string | undefined;
        const shared = ticketId ? await loadSharedTicket(trx, tenant, ticketId) : null;
        if (!ticketId || !shared || shared.relationshipId !== parsed.relationshipId) return { admitted: false, reason: 'stale_generation', acknowledge: true };
        const decision = decideReplyToken(token, metadata, shared.grantGeneration);
        if (decision.action === 'refuse') return { admitted: false, reason: decision.reason, acknowledge: true };
        if (shared.work.grant_revoked_at) return { admitted: false, reason: 'grant_revoked', acknowledge: true };
        // A missing or invalid expiry is indistinguishable from an expired credential.
        // Use the unauthenticated admission denial before resolving any audience participant.
        if (isReplyTokenExpired(record?.expires_at)) return { admitted: false, reason: 'sender_unauthenticated', acknowledge: false };
        const thread = parsed.threadId
          ? await tenantDb(trx, tenant).table('comment_threads').where({ thread_id: parsed.threadId, ticket_id: ticketId }).first('collaboration_audience', 'is_internal', 'conversation_id')
          : null;
        // A token's conversation must belong to its persisted ticket in this tenant.
        if (parsed.threadId && !thread) return { admitted: false, reason: 'not_participant', acknowledge: true };
        // Mail never writes into a named conversation through a native token. The caller quarantines
        // this, and nothing is mailed to the sender. (`not_served` would leave the token inert instead.)
        if (thread?.conversation_id) return { admitted: false, reason: 'not_participant', acknowledge: false };
        if (record?.comment_id) {
          const parent = await tenantDb(trx, tenant).table('comments')
            .where({ comment_id: record.comment_id, ticket_id: ticketId, thread_id: parsed.threadId }).first('comment_id');
          if (!parent) return { admitted: false, reason: 'not_participant', acknowledge: true };
        }
        const audience = resolveCommentAudience(thread ?? { is_internal: false });
        const base = { admitted: true as const, audience, relationshipId: parsed.relationshipId, threadId: parsed.threadId, ticketId, parentCommentId: (record?.comment_id as string | null) ?? null };
        const sender = normalizeEmailAddress(inboundSender.email) ?? '';
        if (audience === 'requester') {
          // The From address is only a claim until the existing contact-auth policy trusts its attribution.
          // Refuse before looking up contacts so a forged active contact address cannot be admitted.
          if (!inboundSender.contactAttributionTrusted) return { admitted: false, reason: 'sender_unauthenticated', acknowledge: false };
          if (!sender) return { admitted: false, reason: 'not_participant', acknowledge: true };
          const ticket = await tenantDb(trx, tenant).table('tickets').where({ ticket_id: ticketId }).first('client_id');
          const contact = ticket?.client_id
            ? await tenantDb(trx, tenant).table('contacts').where({ 'contacts.client_id': ticket.client_id, 'contacts.is_inactive': false })
              .andWhere(contactEmailMatch(tenantDb(trx, tenant), trx, sender)).first('contacts.contact_name_id')
            : null;
          return contact ? {
            ...base,
            requesterContactId: contact.contact_name_id as string,
            requesterClientId: ticket.client_id as string,
          } : { admitted: false, reason: 'not_participant', acknowledge: true };
        }
        // shared_it / organization_private resolve the sender to an internal user. An unauthenticated From is
        // only a claim: refuse BEFORE any user lookup, and never mail the unverified address.
        if (!inboundSender.internalAttributionTrusted) return { admitted: false, reason: 'sender_unauthenticated', acknowledge: false };
        if (!sender) return { admitted: false, reason: 'not_participant', acknowledge: true };
        // Admission and the writer both require current record authority in the actor's own tenant.
        for (const candidateTenant of [tenant, shared.relationship.sponsor_tenant as string]) {
          const user = await tenantDb(trx, candidateTenant).table('users')
            .whereRaw('lower(email) = ?', [sender]).where({ user_type: 'internal', is_inactive: false }).first('user_id');
          if (!user) continue;
          if (audience === 'organization_private' && candidateTenant !== tenant) return { admitted: false, reason: 'audience_forbidden', acknowledge: true };
          const allowed = await authorizeInboundActor(trx, {
            tenant, ticketId, userId: user.user_id as string, actorTenant: candidateTenant,
            relationshipId: shared.relationshipId, operationId: coManagedInboundOperationId(tenant, ticketId, token),
          });
          if (!allowed) return { admitted: false, reason: 'not_participant', acknowledge: true };
          return { ...base, actor: { tenant: candidateTenant, userId: user.user_id } };
        }
        return { admitted: false, reason: 'not_participant', acknowledge: true };
      });
    },
  };
}
