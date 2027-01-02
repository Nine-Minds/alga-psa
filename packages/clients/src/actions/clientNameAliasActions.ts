'use server';

import { authorizeRecordMutation } from '@alga-psa/authorization/recordMutationAuthorization';
import { withAuth } from '@alga-psa/auth';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { hasMspPermission } from '../lib/authHelpers';
import { v4 as uuidv4 } from 'uuid';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

type ClientNameAliasActionError = ActionMessageError | ActionPermissionError;

class ExpectedClientNameAliasError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpectedClientNameAliasError';
  }
}

export interface ClientNameAlias {
  id: string;
  client_id: string;
  alias: string;
  created_at?: string;
}

function normalizeAliasInput(raw: string): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim();
}

async function findAliasOwner(
  trx: Knex.Transaction,
  tenant: string,
  alias: string
): Promise<{ client_id: string; client_name: string } | null> {
  const db = tenantDb(trx, tenant);
  const query = db.table('client_name_aliases as a')
    .select('a.client_id', 'c.client_name')
    .andWhereRaw('lower(a.alias) = ?', [alias.toLowerCase()]);
  db.tenantJoin(query, 'clients as c', 'a.client_id', 'c.client_id', { type: 'left' });

  const row = await query.first();

  const clientId = (row as any)?.client_id;
  const clientName = (row as any)?.client_name;
  if (typeof clientId !== 'string' || !clientId) return null;
  return {
    client_id: clientId,
    client_name: typeof clientName === 'string' && clientName ? clientName : clientId,
  };
}

export const listClientNameAliases = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<ClientNameAlias[] | ClientNameAliasActionError> => {
  if (!await hasMspPermission(user, 'client', 'read')) {
    return permissionError('Permission denied: Cannot read clients', 'msp/clients:errors.permissions.readClients');
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const rows = await tenantDb(trx, tenant).table('client_name_aliases')
      .select('id', 'client_id', 'alias', 'created_at')
      .where({ client_id: clientId })
      .orderBy('alias', 'asc');
    return rows as any;
  });
});

export const addClientNameAlias = withAuth(async (
  user,
  { tenant },
  clientId: string,
  rawAlias: string
): Promise<ClientNameAlias | ClientNameAliasActionError> => {
  if (!await hasMspPermission(user, 'client', 'update')) {
    return permissionError('Permission denied: Cannot update clients', 'msp/clients:errors.permissions.updateClients');
  }

  const alias = normalizeAliasInput(rawAlias);
  if (!alias) {
    return actionError('Alias is required', 'msp/clients:errors.alias.required');
  }
  if (alias.length > 255) {
    return actionError('Alias is too long', 'msp/clients:errors.alias.tooLong');
  }

  const { knex } = await createTenantKnex();
  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeRecordMutation(trx, { tenant, user, resourceType: 'client', action: 'update', recordId: clientId });
      try {
        const id = uuidv4();
        const now = new Date().toISOString();
        const [row] = await tenantDb(trx, tenant).table('client_name_aliases')
          .insert({
            tenant,
            id,
            client_id: clientId,
            alias,
            created_at: now,
            updated_at: now,
          })
          .returning(['id', 'client_id', 'alias', 'created_at']);
        return row as any;
      } catch (e: any) {
        // Uniqueness (tenant, lower(alias))
        if (String(e?.code ?? '') === '23505') {
          const owner = await findAliasOwner(trx, tenant, alias);
          if (owner && owner.client_id !== clientId) {
            throw new ExpectedClientNameAliasError(`Alias "${alias}" is already assigned to client "${owner.client_name}".`);
          }
          throw new ExpectedClientNameAliasError(`Alias "${alias}" is already assigned to a client.`);
        }
        throw e;
      }
    });
  } catch (e) {
    if (e instanceof ExpectedClientNameAliasError) {
      return actionError(e.message);
    }
    console.error('Unexpected failure while adding client name alias:', e);
    return actionError('Failed to add client alias. Please try again.', 'msp/clients:errors.alias.addFailed');
  }
});

export const removeClientNameAlias = withAuth(async (
  user,
  { tenant },
  clientId: string,
  aliasId: string
): Promise<{ success: true } | ClientNameAliasActionError> => {
  if (!await hasMspPermission(user, 'client', 'update')) {
    return permissionError('Permission denied: Cannot update clients', 'msp/clients:errors.permissions.updateClients');
  }

  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
      await authorizeRecordMutation(trx, { tenant, user, resourceType: 'client', action: 'update', recordId: clientId });
    const deleted = await tenantDb(trx, tenant).table('client_name_aliases')
      .where({ client_id: clientId, id: aliasId })
      .delete();
    if (deleted === 0) {
      return actionError('Alias not found.', 'msp/clients:errors.alias.notFound');
    }
    return { success: true as const };
  });
});
