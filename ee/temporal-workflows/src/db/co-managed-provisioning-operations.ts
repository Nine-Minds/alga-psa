import { randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { runCoManagedProvisioningStep, finalizeCoManagedProvisioning, type CoManagedProvisioningOperation } from '@alga-psa/co-managed';
import { createBoardRecord } from '@alga-psa/shared/lib/tickets/boardCreateCore.js';
import { createTenantInDB, setupTenantDataInDB, type CoManagedBootstrapOperation } from './tenant-operations.js';
import { runOnboardingSeeds } from './onboarding-seeds-operations.js';
import type { TenantBootstrapLog } from './tenant-bootstrap-context.js';

/** Bootstrap using the same tenant, seed, settings and board engines as normal
 * onboarding. The sponsor owns only request/progress; all operational data and
 * the invitation token belong to the new customer. No customer password exists. */
export async function bootstrapCoManagedWorkspace(db: Knex, sponsorTenant: string, operationId: string,
  log: TenantBootstrapLog): Promise<void> {
  const existing = await tenantDb(db, sponsorTenant).table('co_managed_provisioning_operations').where('operation_id', operationId).first();
  if (existing?.state === 'pending_acceptance') return;
  await runCoManagedProvisioningStep(db, sponsorTenant, operationId, 'tenant', async (trx, operation) => {
    const { request } = operation;
    await createTenantInDB({ tenantId: operation.customer_tenant, tenantName: request.workspaceName,
      companyName: request.workspaceName, clientName: request.workspaceName, email: request.administrator.email,
      licenseCount: request.seats, plan: 'pro', productCode: 'co_managed', billingSource: 'manual',
    }, { transaction: trx, log, coManagedOperation: reservedOperation(sponsorTenant, operationId) });
  });
  await runCoManagedProvisioningStep(db, sponsorTenant, operationId, 'seeds', async (trx, operation) => {
    await runOnboardingSeeds(operation.customer_tenant, 'co_managed', { transaction: trx, log });
  });
  await runCoManagedProvisioningStep(db, sponsorTenant, operationId, 'settings', async (trx, operation) => {
    const tenant = operation.customer_tenant;
    const customer = tenantDb(trx, tenant);
    await setupTenantDataInDB({ tenantId: tenant, clientId: operation.customer_client_id }, { transaction: trx, log });
    // The workspace's priorities are written before its board, because the one board create
    // settles the board's default priority from them (R7 of ee/plans/2026-11-21-itil-remediation).
    const priorities = await customer.table('standard_priorities').where({ item_type: 'ticket', is_itil_standard: false }).orderBy('order_number');
    if (!priorities.length) throw new Error('Standard ticket priorities must be installed before provisioning a customer workspace');
    await customer.table('priorities').insert(priorities.map(priority => ({ tenant,
      priority_name: priority.priority_name, order_number: priority.order_number, color: priority.color,
      item_type: 'ticket', created_by: null,
    })));
    // F111: one board create. A provisioned Service Desk is the board the settings screen would
    // make — its kind, its standard statuses and its default priority — because it goes through
    // the same core; this runtime cannot import @alga-psa/tickets, so it calls the core in shared.
    const board = await createBoardRecord(trx, tenant, { userId: null }, {
      board_id: operation.customer_board_id, board_name: 'Service Desk', is_default: true,
      is_inactive: false, category_type: 'custom', priority_type: 'custom',
    });
    if (!await customer.table('statuses').where({ board_id: operation.customer_board_id, status_type: 'ticket' }).first('status_id')) {
      throw new Error('Standard ticket statuses must be installed before provisioning a customer workspace');
    }
    if (!board.default_priority_id) throw new Error('The provisioned board has no default ticket priority');
    await customer.table('next_number').insert({ tenant, entity_type: 'TICKET', prefix: '', padding_length: 6,
      last_number: 0, initial_value: 1 }).onConflict(['tenant', 'entity_type']).ignore();
    await customer.table('contacts').insert({ tenant, client_id: operation.customer_client_id,
      full_name: `${operation.request.administrator.firstName} ${operation.request.administrator.lastName}`,
      email: operation.request.administrator.email, role: 'IT Administrator', is_inactive: false,
    });
  });
  await runCoManagedProvisioningStep(db, sponsorTenant, operationId, 'administrator_invitation', async (trx, operation) => {
    await createInitialAdministratorInvitation(trx, operation);
  });
  await finalizeCoManagedProvisioning(db, sponsorTenant, operationId);
}

/** The reservation guard handed to the generic tenant bootstrap: the call must
 * match the durable operation exactly, and adopts the reserved client id. */
function reservedOperation(sponsorTenant: string, operationId: string): CoManagedBootstrapOperation {
  return {
    async verify(trx, input) {
      const operation = await tenantDb(trx, sponsorTenant).table('co_managed_provisioning_operations')
        .where('operation_id', operationId).first();
      if (!operation || !['queued', 'provisioning', 'failed'].includes(operation.state) || operation.step !== null ||
          operation.customer_tenant !== input.tenantId || operation.request.workspaceName !== input.tenantName ||
          operation.request.administrator.email !== input.email.toLowerCase() || operation.request.seats !== input.licenseCount) {
        throw new Error('Co-managed bootstrap does not match its reserved operation');
      }
      return { clientId: operation.customer_client_id };
    },
  };
}

async function createInitialAdministratorInvitation(trx: Knex.Transaction, operation: CoManagedProvisioningOperation): Promise<void> {
  const customer = tenantDb(trx, operation.customer_tenant);
  const role = await customer.table('roles').where({ role_name: 'Admin', msp: true, client: false }).first();
  if (!role) throw new Error('Customer administrator role is missing');
  const administrator = operation.request.administrator;
  const normalizedEmail = administrator.email.trim().toLowerCase();
  await customer.table('user_invitations').insert({ tenant: operation.customer_tenant,
    invitation_id: operation.administrator_invitation_id, email: administrator.email,
    email_normalized: administrator.email.trim().toLowerCase(), invited_user_id: null,
    first_name: administrator.firstName, last_name: administrator.lastName, role_id: role.role_id,
    token: randomBytes(32).toString('hex'), expires_at: trx.raw("now() + interval '24 hours'"),
    metadata: { co_managed_initial_admin: true, co_managed_relationship_id: operation.relationship_id,
      sponsor_tenant: operation.tenant, invited_by_user_id: operation.requested_by },
  });
}
