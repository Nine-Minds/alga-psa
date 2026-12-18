import type { Knex } from 'knex';
import type { EntityDeletionConfig } from '@alga-psa/types';

/**
 * Last step before a client is deleted, inside the delete transaction: refuses the default client
 * and removes the client's memberships.
 *
 * Web, REST and workflow prechecks can race with setDefaultClient. Its FOR SHARE conflicts with
 * this lock. The membership is read in a separate statement so a waiting delete sees the
 * committed assignment.
 */
export const releaseClientMemberships: NonNullable<EntityDeletionConfig['beforeDelete']> = async (
  trx: Knex.Transaction,
  { tenant, entityId }
) => {
  const key = { tenant, client_id: entityId };
  const client = await trx('clients').where(key).forUpdate().first('client_id');
  if (!client) return { code: 'NOT_FOUND', message: 'Client not found.' };

  const defaultCompany = await trx('tenant_companies').where({ ...key, is_default: true }).first('client_id');
  if (defaultCompany) {
    return {
      code: 'IS_DEFAULT',
      message: 'Cannot delete the default client. Please set another client as default in General Settings first.',
    };
  }

  // Citus cannot enforce the reference-to-distributed FK. Remove even
  // soft-deleted memberships in the same transaction as the client.
  await trx('tenant_companies').where(key).delete();
};
