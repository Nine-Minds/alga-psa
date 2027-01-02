'use server';

import { authorizeRecordMutation } from '@alga-psa/authorization/recordMutationAuthorization';
import { createTenantKnex, registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { assertMspPermission } from '../lib/authHelpers';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildClientStatusChangedPayload } from '@alga-psa/workflow-streams';
import type { ClientLifecycleStatus, IClient } from '@alga-psa/types';
import { ClientLifecycleStatusSchema } from '../schemas/client.schema';
import { withClientSinceDateString } from '../lib/clientSince';

export const setClientLifecycleStatus = withAuth(async (
  user,
  { tenant },
  clientId: string,
  lifecycleStatus: ClientLifecycleStatus,
): Promise<IClient> => {
  await assertMspPermission(user, 'client', 'update', 'Permission denied: client update required');
  const nextStatus = ClientLifecycleStatusSchema.parse(lifecycleStatus);
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    const current = await authorizeRecordMutation(trx, {
      tenant, user, resourceType: 'client', action: 'update', recordId: clientId,
    }) as IClient;
    if (current.lifecycle_status === nextStatus) return withClientSinceDateString(current);
    const changedAt = new Date().toISOString();
    const [updated] = await db.table('clients').where({ client_id: clientId }).update({ lifecycle_status: nextStatus, updated_at: changedAt }).returning('*') as IClient[];
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'CLIENT_STATUS_CHANGED',
      payload: buildClientStatusChangedPayload({ clientId, previousStatus: current.lifecycle_status ?? 'active', newStatus: nextStatus, changedAt }),
      ctx: { tenantId: tenant, occurredAt: changedAt, actor: { actorType: 'USER', actorUserId: user.user_id } },
      idempotencyKey: `client_status_changed:${clientId}:${changedAt}`,
    }), `CLIENT_STATUS_CHANGED client=${clientId}`);
    return withClientSinceDateString(updated);
  });
});
