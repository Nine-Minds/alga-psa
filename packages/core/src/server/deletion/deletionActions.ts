import type { Knex } from 'knex';
import type { DeletionValidationResult, DeletionBlockCode } from '@alga-psa/types';
import { getDeletionConfig } from '../../config/deletion/index';
import { validateDeletion } from './deletionValidation';

function buildUnknownEntity(entityType: string): DeletionValidationResult {
  return {
    canDelete: false,
    code: 'UNKNOWN_ENTITY',
    message: `Unknown entity type: ${entityType}`,
    dependencies: [],
    alternatives: []
  };
}

export async function deleteEntityWithValidation(
  entityType: string,
  entityId: string,
  knex: Knex,
  tenant: string,
  performDelete: (trx: Knex.Transaction, tenant: string) => Promise<void>
): Promise<DeletionValidationResult & { deleted?: boolean }> {
  const config = getDeletionConfig(entityType);
  if (!config) {
    return buildUnknownEntity(entityType);
  }

  return knex.transaction(async (trx) => {
    const validation = await validateDeletion(trx, config, entityId, tenant);

    if (!validation.canDelete) {
      return validation;
    }

    if (entityType === 'client') {
      // Web, REST and workflow prechecks can race with setDefaultClient.
      // Its FOR SHARE conflicts with this lock. Read the membership in a
      // separate statement so a waiting delete sees the committed assignment.
      const key = { tenant, client_id: entityId };
      const client = await trx('clients').where(key).forUpdate().first('client_id');
      if (!client) {
        return { ...validation, canDelete: false, code: 'NOT_FOUND' as const, message: 'Client not found.' };
      }
      const defaultCompany = await trx('tenant_companies').where({ ...key, is_default: true }).first('client_id');
      if (defaultCompany) {
        return {
          ...validation, canDelete: false, code: 'IS_DEFAULT' as const,
          message: 'Cannot delete the default client. Please set another client as default in General Settings first.',
        };
      }
      // Citus cannot enforce the reference-to-distributed FK. Remove even
      // soft-deleted memberships in the same transaction as the client.
      await trx('tenant_companies').where(key).delete();
    }

    await performDelete(trx, tenant);

    return { ...validation, deleted: true };
  });
}

export async function validateBulkDeletion(
  entityType: string,
  entityIds: string[],
  knex: Knex,
  tenant: string
): Promise<{
  canDeleteAll: boolean;
  canDelete: Array<{ entityId: string; validation: DeletionValidationResult }>;
  cannotDelete: Array<{ entityId: string; validation: DeletionValidationResult }>;
  code?: DeletionBlockCode;
  message?: string;
}> {
  const config = getDeletionConfig(entityType);
  if (!config) {
    return {
      canDeleteAll: false,
      canDelete: [],
      cannotDelete: [],
      code: 'UNKNOWN_ENTITY',
      message: `Unknown entity type: ${entityType}`
    };
  }

  const results = await knex.transaction(async (trx) => {
    const canDelete: Array<{ entityId: string; validation: DeletionValidationResult }> = [];
    const cannotDelete: Array<{ entityId: string; validation: DeletionValidationResult }> = [];

    for (const entityId of entityIds) {
      const validation = await validateDeletion(trx, config, entityId, tenant);
      if (validation.canDelete) {
        canDelete.push({ entityId, validation });
      } else {
        cannotDelete.push({ entityId, validation });
      }
    }

    return { canDelete, cannotDelete };
  });

  return {
    canDeleteAll: results.cannotDelete.length === 0,
    canDelete: results.canDelete,
    cannotDelete: results.cannotDelete
  };
}
