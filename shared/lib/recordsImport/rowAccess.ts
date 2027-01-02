import type { Knex } from 'knex';
import { createClientScopeContext, type ClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { authorizeRecordCreate } from '@alga-psa/authorization/recordCreateAuthorization';
import type { RecordsImportRowContext } from './definition';
import { RecordsImportRowError } from './types';

/**
 * The one refusal for a record the user cannot reach. It is the same whatever the record is and whether or
 * not it exists, so it says nothing about what the user cannot see.
 */
export const ROW_NOT_PERMITTED = {
  text: 'You do not have permission to import this row.',
  key: 'common:recordsImport.rowNotPermitted',
} as const;

export const TAGS_NOT_PERMITTED = {
  text: 'You do not have permission to change these tags. The row was not imported.',
  key: 'common:recordsImport.tagsNotPermitted',
} as const;

export const TAGS_NOT_SAVED = {
  text: 'The tags could not be saved.',
  key: 'common:recordsImport.tagsNotSaved',
} as const;

export function refuseRow(): never {
  throw new RecordsImportRowError(ROW_NOT_PERMITTED);
}

export function isPermissionDenied(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Permission denied');
}

type RecordResource = Parameters<ClientScopeContext['permits']>[0] & Parameters<typeof authorizeRecordCreate>[1]['resourceType'];

export interface RowAccess {
  scope: ClientScopeContext;
  /** Refuses the row unless the user may read and update this record, under each client it has or will have. */
  assertWritable(resource: RecordResource, id: string, clientIds: Array<string | null>): Promise<void>;
  can(resource: string, action: string): Promise<boolean>;
}

/** Built anew for every row, so access removed during a long import stops the rows that follow. */
export async function createRowAccess({ trx, tenant, user }: RecordsImportRowContext): Promise<RowAccess> {
  const requestCache = new RequestLocalAuthorizationCache();
  const scope = await createClientScopeContext(trx, tenant, user, requestCache);
  return {
    scope,
    async assertWritable(resourceType, id, clientIds) {
      if (!await scope.permits(resourceType, id)) refuseRow();
      for (const clientId of new Set(clientIds)) {
        const decision = await authorizeRecordCreate(
          trx, { tenant, user, resourceType, record: { id, clientId }, requestCache }, 'update',
        );
        if (!decision.allowed) refuseRow();
      }
    },
    can: (resource, action) => hasPermission({ ...user, tenant }, resource, action, trx),
  };
}

export interface NamedClient {
  client_id: string;
  client_name: string;
}

/**
 * Clients with this name, ignoring case: names that differ only in case are the same client. An exact spelling
 * wins over the others, so a tenant that already has "Acme" and "acme" keeps telling them apart.
 */
export async function findClientsByName(
  db: { table(name: string): Knex.QueryBuilder },
  name: string,
): Promise<NamedClient[]> {
  const matches: NamedClient[] = await db.table('clients')
    .whereRaw('lower(client_name) = lower(?)', [name.trim()])
    .select('client_id', 'client_name');
  const exact = matches.filter((client) => client.client_name === name.trim());
  return exact.length > 0 ? exact : matches;
}
