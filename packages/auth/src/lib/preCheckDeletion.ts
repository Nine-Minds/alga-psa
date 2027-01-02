'use server';

import type { DeletionValidationResult } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { getDeletionConfig, validateDeletion } from '@alga-psa/core/server';
import { authorizeTicketRecordAccessConcealed } from '@alga-psa/authorization/ticketRecordAuthorization';
import { getCurrentUser } from './getCurrentUser';
import { createProjectActionDecider } from '@alga-psa/authorization/projectReadAuthorization';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { hasPermission, statusDeletionPermissions } from './rbac';

function buildPermissionDenied(message: string): DeletionValidationResult {
  return {
    canDelete: false,
    code: 'PERMISSION_DENIED' as const,
    message,
    dependencies: [],
    alternatives: []
  };
}

function permissionEntityFor(entityType: string): string {
  if (entityType === 'schedule_entry') return 'user_schedule';
  if (entityType === 'survey_template') return 'settings';
  if (entityType === 'status') return 'settings';
  if (entityType === 'role') return 'security_settings';
  if (entityType === 'invoice_template') return 'invoice';
  if (entityType === 'tax_rate') return 'billing';
  if (entityType === 'priority') return 'ticket_settings';
  if (entityType === 'category') return 'ticket_settings';
  if (entityType === 'board') return 'ticket_settings';
  if (entityType === 'contract_line') return 'billing';
  if (entityType === 'team') return 'settings';
  // Interaction types are managed as portal settings; deleteInteractionType gates
  // on settings:update. Without this mapping the check falls through to a
  // non-existent 'interaction_type' resource and denies everyone (incl. Admin).
  if (entityType === 'interaction_type') return 'settings';
  // Quote deletion is a billing operation (deleteQuote requires billing:delete).
  if (entityType === 'quote') return 'billing';
  // Service request definitions are gated by requireServiceRequestPermission,
  // which checks the 'service' resource.
  if (entityType === 'service_request_definition') return 'service';
  return entityType;
}

function permissionActionFor(entityType: string): string {
  if (entityType === 'workflow') return 'manage';
  return 'delete';
}

type RecordDeletionGate = (trx: Knex.Transaction, tenant: string, user: IUserWithRoles, id: string) => Promise<boolean>;

/** What the ticket gate throws to refuse. The project gate returns false instead. */
const EXPECTED_GATE_REFUSALS = ['Ticket not found', 'Permission denied: Cannot access ticket'];

const recordDeletionGates: Partial<Record<string, RecordDeletionGate>> = {
  ticket: async (trx, tenant, user, ticketId) => {
    await authorizeTicketRecordAccessConcealed({ trx, tenant, user, ticketId, action: 'delete' });
    return true;
  },
  project: async (trx, tenant, user, project_id) => {
    const project = await tenantDb(trx, tenant).table('projects').where({ project_id })
      .first('project_id', 'client_id', 'assigned_to');
    if (!project) return false;

    for (const action of ['read', 'delete'] as const) {
      const decision = await (await createProjectActionDecider(trx, tenant, user, action))(project);
      if (!decision.allowed || !projectReadableRecord('project', project, decision.redactedFields)) return false;
    }
    return true;
  },
};

export async function preCheckDeletion(
  entityType: string,
  entityId: string
): Promise<DeletionValidationResult> {
  const user = await getCurrentUser();

  if (!user) {
    return buildPermissionDenied('You must be logged in to perform this action.');
  }

  const config = getDeletionConfig(entityType);
  if (!config) {
    return {
      canDelete: false,
      code: 'UNKNOWN_ENTITY' as const,
      message: `Unknown entity type: ${entityType}`,
      dependencies: [],
      alternatives: []
    };
  }

  const { knex, tenant } = await createTenantKnex(user.tenant);
  if (!tenant) {
    return {
      canDelete: false,
      code: 'VALIDATION_FAILED' as const,
      message: 'Tenant context is missing for deletion validation.',
      dependencies: [],
      alternatives: []
    };
  }

  return withTransaction(knex, async (trx) => {
    const permission = {
      resource: permissionEntityFor(entityType),
      action: permissionActionFor(entityType)
    };

    if (entityType === 'status') {
      const status = await tenantDb(trx, tenant).table('statuses')
        .select('status_type', 'item_type', 'board_id')
        .where({
          status_id: entityId
        })
        .first<{ status_type: string; item_type?: string | null; board_id?: string | null }>();

      if (status) {
        const denied = buildPermissionDenied("You don't have permission to delete status records.");
        const permissions = statusDeletionPermissions(status, user);
        if (!permissions) return denied;
        for (const { resource, action } of permissions) {
          if (!await hasPermission(user, resource, action, trx)) return denied;
        }
        return validateDeletion(trx, config, entityId, tenant);
      }
    }

    if (entityType !== 'ticket' && !await hasPermission(user, permission.resource, permission.action, trx)) {
      return buildPermissionDenied(`You don't have permission to delete ${entityType} records.`);
    }

    const gate = Object.hasOwn(recordDeletionGates, entityType) ? recordDeletionGates[entityType] : undefined;
    if (gate) {
      try {
        if (!await gate(trx, tenant, user as IUserWithRoles, entityId)) {
          return buildPermissionDenied(`You don't have permission to delete ${entityType} records.`);
        }
      } catch (error) {
        // Still fail closed, with no dependency metadata. Anything but a refusal is a fault worth seeing.
        if (!(error instanceof Error) || !EXPECTED_GATE_REFUSALS.includes(error.message)) {
          console.error(`[preCheckDeletion] ${entityType} record check failed:`, error);
        }
        return buildPermissionDenied(`You don't have permission to delete ${entityType} records.`);
      }
    }

    return validateDeletion(trx, config, entityId, tenant);
  });
}
