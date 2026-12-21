import type { Knex } from 'knex';
import { getUserWithRoles, isTenantSuspended, runWithTenant, tenantDb } from '@alga-psa/db';
import { mayHoldApiCredentials } from '@alga-psa/authorization/subject/principalKind';
import { resolveOperationBoardIds } from '@alga-psa/authorization/operationScope';
import { TICKET_COMMENT_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';
import {
  authorizeTicketRecordAccess,
  TicketRecordAccessDeniedError,
  TicketRecordNotFoundError,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import { isCoManagedAwaitingAcceptanceLazily } from '@alga-psa/licensing/lifecycle';
import { admitInternalReaderAudienceSql } from '@alga-psa/shared/lib/commentAudience';
import { projectApiResourceRead, reprojectUnderDecision } from '@/lib/api/controllers/authorizationKernel';
import { hasApiContextPermission } from '@/lib/api/middleware/apiContextPermission';
import { getConnection } from '@/lib/db/db';
import { getTenantProduct } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';
import { getWebhookEventDefinition } from '@/lib/webhooks/eventRegistry';
import {
  denyOwnerAccess,
  type OwnerAccessDecision,
  type OwnerAccessDenialReason,
  type OwnerAccessRequest,
} from '@/lib/webhooks/ownerAccess';
import { evaluateServicePrincipalKeyGate } from '../../service-principals/boundary';
import { isUserGrantActive } from '../oauth/grants';

type Reader = NonNullable<Awaited<ReturnType<typeof getUserWithRoles>>> & { apiKeyId?: string };

const COMMENT_EVENT = 'ticket.comment.added';

/**
 * Whether the owner of an MCP event subscription may still see the ticket or comment one delivery is
 * about. Access only: the subscription's filters were evaluated at fan-out and are not read again.
 * Refusals are returned; anything thrown is a fault, and the delivery is retried.
 */
export async function checkMcpEventOwnerAccess(request: OwnerAccessRequest): Promise<OwnerAccessDecision> {
  return runWithTenant(request.tenant, async () => {
    const db = await getConnection(request.tenant);
    const reader = await resolveReader(db, request);
    const refusal = typeof reader === 'string' ? reader : await refuseTicketEvent(db, reader, request);
    return refusal ? denyOwnerAccess(refusal) : { outcome: 'allow' };
  });
}

/** Keyed by the durable credential, never by an agent's short-lived session key. */
async function isConnectionActive(
  db: Knex,
  { tenant, ownerKind, ownerUserId, ownerConnectionId }: OwnerAccessRequest,
): Promise<boolean> {
  if (!ownerUserId || !ownerConnectionId) return false;

  switch (ownerKind) {
    case 'mcp_user':
      return isUserGrantActive({ tenant, userId: ownerUserId, grantId: ownerConnectionId });
    case 'mcp_agent':
      return Boolean(await tenantDb(db, tenant).table('agents')
        .where({ service_user_id: ownerUserId, agent_id: ownerConnectionId, active: true })
        .first('agent_id'));
    case 'mcp_api_key':
      return Boolean(await tenantDb(db, tenant).table('api_keys')
        .where({ user_id: ownerUserId, api_key_id: ownerConnectionId, active: true })
        .where((q) => q.whereNull('expires_at').orWhere('expires_at', '>', new Date()))
        .where((q) => q.whereNull('usage_limit').orWhereRaw('usage_count < usage_limit'))
        .first('api_key_id'));
    default:
      return false;
  }
}

async function resolveReader(db: Knex, request: OwnerAccessRequest): Promise<Reader | OwnerAccessDenialReason> {
  const { tenant } = request;
  if (!await isConnectionActive(db, request)) return 'connection_inactive';
  if (await isTenantSuspended(db, tenant)) return 'tenant_suspended';
  if (await isCoManagedAwaitingAcceptanceLazily(async () => db, tenant)) return 'tenant_awaiting_acceptance';
  if (resolveProductApiBehavior(await getTenantProduct(tenant), '/api/v1/tickets') === 'denied') {
    return 'product_unavailable';
  }

  const userId = request.ownerUserId!;
  const user = await getUserWithRoles(userId, tenant);
  if (!user || user.is_inactive) return 'user_inactive';
  if (user.user_type !== 'internal') {
    const gate = await evaluateServicePrincipalKeyGate({ ...user, tenant });
    if (gate.allowed === false) {
      return ({ type: 'user_type_refused', tier: 'principal_tier', archived: 'principal_archived' } as const)[gate.reason];
    }
  }
  if (!await mayHoldApiCredentials(db, { tenant, userId })) return 'credentials_refused';
  if (!await hasApiContextPermission({ tenant, userId, user }, 'ticket', 'read', db)) return 'ticket_read_refused';

  // A key may carry bundle rules of its own, so the record checks need to know which key is reading.
  return request.ownerKind === 'mcp_api_key' ? { ...user, apiKeyId: request.ownerConnectionId! } : user;
}

/** Null when the reader may see the event's ticket and, for a comment event, the comment. */
async function refuseTicketEvent(
  db: Knex,
  user: Reader,
  { tenant, eventType, payload }: OwnerAccessRequest,
): Promise<OwnerAccessDenialReason | null> {
  const ticketId = payload.ticket_id;
  const commentId = payload.comment_id;
  if (getWebhookEventDefinition(eventType)?.entity !== 'ticket' || typeof ticketId !== 'string') {
    return 'unsupported_event';
  }
  if (eventType === COMMENT_EVENT && typeof commentId !== 'string') return 'unsupported_event';

  // No title, description or reply body is loaded: only what the authorization rules read.
  const ticket = await tenantDb(db, tenant).table('tickets').where({ ticket_id: ticketId }).first(
    'ticket_id', 'board_id', 'status_id', 'assigned_to', 'entered_by', 'assigned_team_id',
    'client_id', 'contact_name_id', 'billing_profile_id', 'attributes',
  );
  if (!ticket) return 'ticket_missing';

  const boardIds = await resolveOperationBoardIds(db, { tenant, user, action: 'read' });
  if (boardIds !== null && !boardIds.includes(ticket.board_id)) return 'board_refused';

  const projected = await projectApiResourceRead({
    knex: db, tenant, user, apiKeyId: user.apiKeyId, kind: 'ticket', record: ticket,
  });
  if (!projected?.ticket_id) return 'ticket_refused';
  try {
    await authorizeTicketRecordAccess({ trx: db, tenant, user, ticketId, action: 'read', ticketRow: ticket });
  } catch (error) {
    if (error instanceof TicketRecordAccessDeniedError) return 'ticket_refused';
    if (error instanceof TicketRecordNotFoundError) return 'ticket_missing';
    throw error;
  }

  if (typeof commentId !== 'string') return null;
  const audience = admitInternalReaderAudienceSql(db, tenant, user);
  const comment = await tenantDb(db, tenant).table('comments as c')
    .where({ 'c.ticket_id': ticketId, 'c.comment_id': commentId, 'c.publish_state': 'published' })
    .whereNull('c.deleted_at')
    .modify((query) => {
      if (audience) query.whereRaw('?', [audience.commentVisible('c.comment_id')]);
    })
    .first('c.comment_id');
  return comment && reprojectUnderDecision(projected, comment, TICKET_COMMENT_SOURCE)?.comment_id
    ? null
    : 'comment_refused';
}
