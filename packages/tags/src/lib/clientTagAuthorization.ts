import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { createClientAccessDecider } from '@alga-psa/authorization/clientReadAuthorization';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { isClientQuickViewFieldHidden, isClientTagFieldHidden } from '@alga-psa/authorization/clientFieldRedaction';
import { hasPermissionAsync } from './authHelpers';

export async function readableClientTagIds(
  trx: Knex.Transaction, tenant: string, user: IUserWithRoles, ids: string[],
): Promise<string[]> {
  if (!ids.length || !await hasPermissionAsync(user, 'client', 'read', trx)) return [];

  const scope = await createClientScopeContext(trx, tenant, user);
  const narrow = await scope.narrowing('client', 'clients');
  const decide = await createClientAccessDecider(trx, tenant, user);
  const query = tenantDb(trx, tenant).table('clients')
    .whereRaw('?? = any(?::uuid[])', ['clients.client_id', [...new Set(ids)]]);
  const clients = await narrow.apply(query).select<Array<{ client_id: string }>>('client_id');
  const visible: string[] = [];
  for (const client of clients) {
    const { allowed, redactedFields } = await decide(client);
    if (allowed && !isClientQuickViewFieldHidden(redactedFields, 'client_id')
      && !isClientTagFieldHidden(redactedFields)) visible.push(client.client_id);
  }
  return visible;
}

export async function assertClientTagsWritable(
  trx: Knex.Transaction, tenant: string, user: IUserWithRoles, clientId: string,
): Promise<void> {
  if ((await readableClientTagIds(trx, tenant, user, [clientId])).length) {
    const decide = await createClientAccessDecider(trx, tenant, user, 'update');
    const { allowed, redactedFields } = await decide({ client_id: clientId });
    if (allowed && !isClientTagFieldHidden(redactedFields)) return;
  }
  throw new Error('Permission denied: Cannot update client tags');
}
