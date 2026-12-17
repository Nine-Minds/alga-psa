import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { createClientScopeContext, type ClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { authorizeRecordCreate } from '@alga-psa/authorization/recordCreateAuthorization';
import { CsvImportRowError, type CsvImportRowResult } from '@alga-psa/shared/lib/csvImport/types';

/** What the import job passes to a row importer: the row's own transaction and the user it acts for. */
export interface CsvRowContext {
  trx: Knex.Transaction;
  tenant: string;
  user: IUserWithRoles;
  updateExisting: boolean;
}

export interface CsvRowImporter {
  /** Writes one row and returns its outcome. Throwing undoes everything the row wrote. */
  importRow(context: CsvRowContext, payload: Record<string, unknown>): Promise<CsvImportRowResult>;
  /** The stored message for an error `importRow` threw; null for one that is not about the row's content. */
  describeError(error: unknown): CsvImportRowResult['message'] | null;
}

/**
 * The one refusal for a record the user cannot reach. It is the same whatever the record is and whether or
 * not it exists, so it says nothing about what the user cannot see.
 */
export const ROW_NOT_PERMITTED = {
  text: 'You do not have permission to import this row.',
  key: 'common:csvImport.rowNotPermitted',
} as const;

export const TAGS_NOT_PERMITTED = {
  text: 'You do not have permission to change these tags. The row was not imported.',
  key: 'common:csvImport.tagsNotPermitted',
} as const;

export const TAGS_NOT_SAVED = {
  text: 'The tags could not be saved.',
  key: 'common:csvImport.tagsNotSaved',
} as const;

export function refuseRow(): never {
  throw new CsvImportRowError(ROW_NOT_PERMITTED);
}

export function isPermissionDenied(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Permission denied');
}

export interface RowAccess {
  scope: ClientScopeContext;
  /** Refuses the row unless the user may read and update this client. */
  assertClientWritable(clientId: string): Promise<void>;
  /** Refuses the row unless the user may read and update this contact, where it is and where it is going. */
  assertContactWritable(contactId: string, clientIds: Array<string | null>): Promise<void>;
  can(resource: string, action: string): Promise<boolean>;
}

/** Built anew for every row, so access removed during a long import stops the rows that follow. */
export async function createRowAccess({ trx, tenant, user }: CsvRowContext): Promise<RowAccess> {
  const requestCache = new RequestLocalAuthorizationCache();
  const scope = await createClientScopeContext(trx, tenant, user, requestCache);
  const assertUpdate = async (resourceType: 'client' | 'contact', id: string, clientId: string | null) => {
    const decision = await authorizeRecordCreate(
      trx, { tenant, user, resourceType, record: { id, clientId }, requestCache }, 'update',
    );
    if (!decision.allowed) refuseRow();
  };
  return {
    scope,
    async assertClientWritable(clientId) {
      if (!await scope.permits('client', clientId)) refuseRow();
      await assertUpdate('client', clientId, clientId);
    },
    async assertContactWritable(contactId, clientIds) {
      if (!await scope.permits('contact', contactId)) refuseRow();
      for (const clientId of new Set(clientIds)) await assertUpdate('contact', contactId, clientId);
    },
    can: (resource, action) => hasPermission({ ...user, tenant }, resource, action, trx),
  };
}
