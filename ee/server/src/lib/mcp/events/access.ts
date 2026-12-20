import type { Knex } from 'knex';
import { getUserWithRoles, runWithTenant, isTenantSuspended } from '@alga-psa/db';
import { admitInternalReaderAudienceSql } from '@alga-psa/shared/lib/commentAudience';
import { servicePrincipalKeyGate } from '../../service-principals/boundary';
import { isCoManagedAwaitingAcceptanceLazily } from '@alga-psa/licensing/lifecycle';
import { getTenantProduct } from '@/lib/productAccess';
import { resolveProductApiBehavior } from '@/lib/productSurfaceRegistry';
import { mayHoldApiCredentials } from '@alga-psa/authorization/subject/principalKind';
import { resolveOperationBoardIds } from '@alga-psa/authorization/operationScope';
import { authorizeTicketRecordAccess } from '@alga-psa/authorization/ticketRecordAuthorization';
import { hasApiContextPermission } from '@/lib/api/middleware/apiContextPermission';
import { TICKET_COMMENT_SOURCE, TICKET_RECORD_SOURCE } from '@alga-psa/authorization/recordProjectionDescriptors';
import { buildTicketRecordContext } from '@/lib/api/controllers/recordContexts';
import {
  isAuthorizedProjectionFieldReadable, projectApiResourceRead, reprojectUnderDecision,
} from '@/lib/api/controllers/authorizationKernel';
import { denied, type Owner, type Filters } from './protocol';

// Use the durable credential identity, never the short-lived dispatch key.
export function activeConnection(db: Knex, { tenant, userId, kind, connectionId }: Owner) {
  if (kind === 'agent') {
    return db('agents').where({ tenant, service_user_id: userId, agent_id: connectionId, active: true });
  }
  if (kind === 'api_key') {
    return db('api_keys').where({ tenant, user_id: userId, api_key_id: connectionId, active: true })
      .where(q => q.whereNull('expires_at').orWhere('expires_at', '>', db.fn.now()))
      .where(q => q.whereNull('usage_limit').orWhereRaw('usage_count < usage_limit'));
  }
  return db('mcp_oauth_grants').where({ tenant, user_id: userId, grant_id: connectionId }).whereNull('revoked_at');
}

export async function reader(db: Knex, owner: Owner) {
  const { tenant, userId } = owner;
  if (!await activeConnection(db, owner).first() || await isTenantSuspended(db, tenant) ||
      await isCoManagedAwaitingAcceptanceLazily(async () => db, tenant) ||
      resolveProductApiBehavior(await getTenantProduct(tenant), '/api/v1/tickets') === 'denied') denied();
  const user = await runWithTenant(tenant, () => getUserWithRoles(userId, tenant));
  if (!user || user.is_inactive || (user.user_type !== 'internal' && !await servicePrincipalKeyGate(user)) ||
      !await mayHoldApiCredentials(db, { tenant, userId })) denied();
  const context = { tenant, userId, user, apiKeyId: owner.kind === 'api_key' ? owner.connectionId : undefined };
  if (!await hasApiContextPermission(context, 'ticket', 'read', db)) denied();
  return context;
}

export async function requireBoard(db: Knex, { tenant, user }: Awaited<ReturnType<typeof reader>>, boardId: string) {
  const ids = await resolveOperationBoardIds(db, { tenant, user, action: 'read' });
  if (ids !== null && !ids.includes(boardId)) denied();
  if (!await db('boards').where({ tenant, board_id: boardId, is_inactive: false }).first('board_id')) denied();
}

// Only identifiers are sent. Re-evaluate filters, record visibility and comment
// audience at delivery without loading ticket descriptions or reply bodies.
export async function requireTicketAccess(db: Knex, owner: Owner, filters: Filters, ticketId: string, commentId?: string | null) {
  const { tenant } = owner;
  const context = await reader(db, owner);
  await requireBoard(db, context, filters.board_id);
  const row = await db('tickets').where({ tenant, ...filters }).where('ticket_id', ticketId)
    .first('ticket_id', 'board_id', 'status_id', 'priority_id', 'assigned_to', 'entered_by', 'assigned_team_id', 'client_id');
  if (!row) denied();
  const subject = { knex: db, tenant, user: context.user, apiKeyId: context.apiKeyId, recordContext: buildTicketRecordContext(row) };
  const projected = await projectApiResourceRead({ ...subject, kind: 'ticket', record: row });
  // Filters are observable through delivery, even when absent from the payload.
  if (!projected?.ticket_id || Object.keys(filters).some(field =>
    !isAuthorizedProjectionFieldReadable(projected, field, TICKET_RECORD_SOURCE))) denied();
  try {
    await authorizeTicketRecordAccess({ trx: db, tenant, user: context.user, ticketId, action: 'read' });
  } catch (error) {
    if (error instanceof Error && /permission denied|ticket not found/i.test(error.message)) denied();
    throw error;
  }
  if (commentId) {
    const audience = admitInternalReaderAudienceSql(db, tenant, context.user);
    const reply = await db('comments as c').modify(query => {
      if (audience) query.whereRaw('?', [audience.commentVisible('c.comment_id')]);
    }).join('comment_threads as ct', function () {
      this.on('ct.tenant', 'c.tenant').andOn('ct.thread_id', 'c.thread_id').andOn('ct.ticket_id', 'c.ticket_id');
    }).where({
      'c.tenant': tenant, 'c.ticket_id': ticketId, 'c.comment_id': commentId,
      'c.is_internal': false, 'ct.is_internal': false, 'c.publish_state': 'published',
    }).whereNull('c.deleted_at').whereIn('c.author_type', ['client', 'contact']).first('c.comment_id');
    if (!reply || !reprojectUnderDecision(projected, reply, TICKET_COMMENT_SOURCE)?.comment_id) denied();
  }
}
