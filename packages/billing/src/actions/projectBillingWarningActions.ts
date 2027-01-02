'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { IUserWithRoles, ProjectPaymentWarning, ProjectPaymentWarningKind } from '@alga-psa/types';
import type { Knex } from 'knex';
import { withProjectBillingActionErrors } from './projectBillingActionErrors';
import { requireReadableProject } from './projectBillingAuthorization';

// DTOs live in @alga-psa/types; re-exported here for existing consumers.

interface PaymentWarningRow {
  invoice_id: string;
  invoice_number: string;
  invoice_status: string;
  schedule_description: string;
}

function warningKind(status: string): ProjectPaymentWarningKind {
  if (status === 'draft' || status === 'pending') return 'invoice_preparation';
  if (status === 'cancelled' || status === 'void') return 'replacement_needed';
  return 'payment_outstanding';
}

async function assertProjectWarningReadPermission(user: IUserWithRoles): Promise<void> {
  if (user.user_type === 'client') {
    throw new Error('Permission denied: project payment work warnings are for internal users');
  }
  if (!await hasPermission(user, 'project', 'read')) {
    throw new Error('Permission denied: Cannot view project');
  }
}

async function findPaymentWarning(
  connection: Knex | Knex.Transaction,
  tenant: string,
  projectId: string,
): Promise<PaymentWarningRow | null> {
  const db = tenantDb(connection, tenant);
  const query = db.table('project_billing_schedule_entries as entry');
  db.tenantJoin(query, 'project_billing_configs as config', 'config.config_id', 'entry.config_id');
  db.tenantJoin(query, 'invoices as invoice', 'invoice.invoice_id', 'entry.invoice_id');
  const row = await query
    .where('config.project_id', projectId)
    .andWhere('entry.requires_payment_before_work', true)
    .whereNot('invoice.status', 'paid')
    .orderBy('entry.display_order', 'asc')
    .orderBy('entry.created_at', 'asc')
    .first<PaymentWarningRow>(
      'invoice.invoice_id',
      'invoice.invoice_number',
      'invoice.status as invoice_status',
      'entry.description as schedule_description',
    );
  return row ?? null;
}

async function resolveTaskProjectId(
  connection: Knex | Knex.Transaction,
  tenant: string,
  taskId: string,
): Promise<string> {
  const db = tenantDb(connection, tenant);
  const query = db.table('project_tasks as task');
  db.tenantJoin(query, 'project_phases as phase', 'phase.phase_id', 'task.phase_id');
  const row = await query
    .where('task.task_id', taskId)
    .first<{ project_id: string }>('phase.project_id');
  if (!row) throw new Error('Project task not found');
  return row.project_id;
}

async function buildPaymentWarningForProject(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  projectId: string,
): Promise<ProjectPaymentWarning | null> {
  const row = await findPaymentWarning(trx, tenant, projectId);
  if (!row) return null;

  const canReadBilling = await hasPermission(user, 'billing', 'read', trx);
  if (!canReadBilling) {
    return {
      kind: warningKind(row.invoice_status),
      has_billing_details: false,
    };
  }
  return {
    kind: warningKind(row.invoice_status),
    has_billing_details: true,
    invoice_id: row.invoice_id,
    invoice_number: row.invoice_number,
    invoice_status: row.invoice_status,
    schedule_description: row.schedule_description,
  };
}

export const getProjectPaymentWarning = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  projectId: string,
): Promise<ProjectPaymentWarning | null> => {
  await assertProjectWarningReadPermission(user);
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    await requireReadableProject(trx, tenant, user, projectId, 'Project not found');
    return buildPaymentWarningForProject(trx, tenant, user, projectId);
  });
}));

export const getProjectTaskPaymentWarning = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  taskId: string,
): Promise<ProjectPaymentWarning | null> => {
  await assertProjectWarningReadPermission(user);
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx) => {
    const projectId = await resolveTaskProjectId(trx, tenant, taskId);
    await requireReadableProject(trx, tenant, user, projectId, 'Project task not found');
    return buildPaymentWarningForProject(trx, tenant, user, projectId);
  });
}));
