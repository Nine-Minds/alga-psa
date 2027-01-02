'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type {
  IProjectBillingConfig,
  IProjectBillingScheduleEntry,
  IUserWithRoles,
  ProjectBillingScheduleStatus,
} from '@alga-psa/types';
import type { Knex } from 'knex';
import { revalidatePath } from 'next/cache';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import {
  buildProjectBillingConfigUpdatedPayload,
  buildProjectBillingSchedulePayload,
  buildProjectMilestoneReadyPayload,
} from '@alga-psa/workflow-streams';
import ProjectBillingConfig from '../models/projectBillingConfig';
import ProjectBillingScheduleEntry from '../models/projectBillingScheduleEntry';
import {
  createProjectBillingScheduleEntrySchema,
} from '../schemas/projectBillingSchemas';
import {
  computeEntryAmounts,
  validateAllocation,
} from '../services/projectBillingService';
import { persistProjectBillingConfigUpdate } from '../services/projectBillingConfigUpdateService';
import { generateProjectInvoice } from './invoiceGeneration';
import {
  assertProjectBillingMutationPermission,
  type ReadyQueueRow,
} from './projectBillingConfigActions';
import type { ScheduleEntryView } from '@alga-psa/types';
import { withProjectBillingActionErrors } from './projectBillingActionErrors';
import { requireReadableProject } from './projectBillingAuthorization';

export interface CreateScheduleEntryActionInput {
  entry_type: 'milestone' | 'deposit';
  description: string;
  amount?: number;
  percentage?: number;
  trigger_type: 'phase' | 'date' | 'manual';
  phase_id?: string | null;
  trigger_date?: string | null;
  requires_payment_before_work?: boolean;
  increase_total?: boolean;
}

export type UpdateScheduleEntryActionInput = Partial<Omit<CreateScheduleEntryActionInput, 'increase_total'>>;

export interface CreateScheduleEntryResult {
  entry: ScheduleEntryView;
  config: IProjectBillingConfig;
}

interface EntryContext {
  entry: IProjectBillingScheduleEntry;
  config: IProjectBillingConfig;
  projectId: string;
}

interface ApprovedEntryResult {
  entry: ScheduleEntryView;
  allocation_warning: string | null;
  projectId: string;
  config: IProjectBillingConfig;
}

function revalidateProjectBilling(projectId: string): void {
  revalidatePath(`/msp/projects/${projectId}`);
  revalidatePath('/msp/billing');
}

type ProjectBillingScheduleEventType =
  | 'PROJECT_BILLING_SCHEDULE_ENTRY_CREATED'
  | 'PROJECT_BILLING_SCHEDULE_ENTRY_UPDATED'
  | 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED'
  | 'PROJECT_BILLING_SCHEDULE_ENTRY_DELETED';

async function publishScheduleEvent(input: {
  eventType: ProjectBillingScheduleEventType;
  tenant: string;
  userId: string;
  projectId: string;
  entry: IProjectBillingScheduleEntry;
  previousStatus?: ProjectBillingScheduleStatus | null;
  changes?: Record<string, unknown>;
}): Promise<void> {
  await publishWorkflowEvent({
    eventType: input.eventType,
    payload: buildProjectBillingSchedulePayload({
      projectId: input.projectId,
      configId: input.entry.config_id,
      entryId: input.entry.schedule_entry_id,
      description: input.entry.description,
      status: input.entry.status,
      previousStatus: input.previousStatus,
      requiresPaymentBeforeWork: input.entry.requires_payment_before_work,
      userId: input.userId,
      changes: input.changes,
    }),
    ctx: { tenantId: input.tenant, actor: { actorType: 'USER', actorUserId: input.userId } },
  });
}

async function assertBillingReadPermission(user: IUserWithRoles): Promise<void> {
  if (!await hasPermission(user, 'billing', 'read')) {
    throw new Error('Permission denied: Cannot view project billing');
  }
}

async function loadEntryContext(
  connection: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  entryId: string,
): Promise<EntryContext> {
  const entry = await ProjectBillingScheduleEntry.getById(entryId, connection);
  if (!entry) throw new Error('Project billing schedule entry not found');
  const config = await ProjectBillingConfig.getById(entry.config_id, connection);
  if (!config) throw new Error('Project billing schedule entry not found');
  await requireReadableProject(connection, tenant, user, config.project_id, 'Project billing schedule entry not found');
  return { entry, config, projectId: config.project_id };
}

async function moveLinkedProductsToHold(
  connection: Knex | Knex.Transaction,
  tenant: string,
  entryId: string,
): Promise<number> {
  return tenantDb(connection, tenant).table('project_materials')
    .where({
      billing_schedule_entry_id: entryId,
      billing_destination: 'schedule_entry',
      is_billed: false,
    })
    .update({
      billing_destination: 'on_hold',
      billing_schedule_entry_id: null,
      updated_at: new Date().toISOString(),
    });
}

async function assertValidTrigger(
  connection: Knex | Knex.Transaction,
  tenant: string,
  projectId: string,
  input: {
    trigger_type: 'phase' | 'date' | 'manual';
    phase_id: string | null;
    trigger_date: string | null;
  },
): Promise<void> {
  if (input.trigger_type === 'phase') {
    if (!input.phase_id) throw new Error('phase_id is required for a phase trigger');
    const phase = await tenantDb(connection, tenant).table('project_phases')
      .where({ phase_id: input.phase_id, project_id: projectId })
      .select('phase_id')
      .first();
    if (!phase) throw new Error('Selected phase does not belong to this project');
    if (input.trigger_date != null) throw new Error('trigger_date is only valid for a date trigger');
    return;
  }

  if (input.trigger_type === 'date') {
    if (!input.trigger_date) throw new Error('trigger_date is required for a date trigger');
    if (input.phase_id != null) throw new Error('phase_id is only valid for a phase trigger');
    return;
  }

  if (input.phase_id != null || input.trigger_date != null) {
    throw new Error('Manual triggers cannot have a phase or trigger date');
  }
}

async function scheduleEntryView(
  connection: Knex | Knex.Transaction,
  tenant: string,
  entryId: string,
  config: IProjectBillingConfig,
): Promise<ScheduleEntryView> {
  const entry = await ProjectBillingScheduleEntry.getById(entryId, connection);
  if (!entry) throw new Error('Project billing schedule entry not found');
  const entries = await ProjectBillingScheduleEntry.listByConfig(config.config_id, connection);
  const entryIndex = entries.findIndex((item) => item.schedule_entry_id === entryId);
  if (entryIndex < 0) throw new Error('Project billing schedule entry not found');
  const amounts = computeEntryAmounts(config, entries);
  const [phase, invoice] = await Promise.all([
    entry.phase_id
      ? tenantDb(connection, tenant).table('project_phases')
        .where({ phase_id: entry.phase_id })
        .select('phase_name', 'end_date')
        .first<{ phase_name: string; end_date: Date | string | null }>()
      : null,
    entry.invoice_id
      ? tenantDb(connection, tenant).table('invoices')
        .where({ invoice_id: entry.invoice_id })
        .select('invoice_number')
        .first<{ invoice_number: string }>()
      : null,
  ]);
  const phaseDeleted = entry.trigger_type === 'phase'
    && (entry.phase_id === null || !phase);
  return {
    ...entry,
    trigger_type: phaseDeleted ? 'manual' : entry.trigger_type,
    computed_amount: amounts[entryIndex],
    phase_name: phase?.phase_name ?? null,
    phase_end_date: phase?.end_date ?? null,
    invoice_number: invoice?.invoice_number ?? null,
    phase_deleted: phaseDeleted,
  };
}

function allocationWarning(delta: number): string {
  const direction = delta > 0 ? 'under-allocated' : 'over-allocated';
  return `Schedule is ${direction} by ${Math.abs(delta)} cents.`;
}

async function approveEntryInTransaction(
  user: IUserWithRoles,
  tenant: string,
  trx: Knex.Transaction,
  entryId: string,
  existingContext?: EntryContext,
): Promise<ApprovedEntryResult> {
  const context = existingContext ?? await loadEntryContext(trx, tenant, user, entryId);
  if (context.entry.status !== 'ready') {
    throw new Error('Only ready schedule entries can be approved');
  }

  const entries = await ProjectBillingScheduleEntry.listByConfig(context.config.config_id, trx);
  const entryIndex = entries.findIndex((entry) => entry.schedule_entry_id === entryId);
  if (entryIndex < 0) {
    throw new Error('Project billing schedule entry not found');
  }
  const frozenAmount = computeEntryAmounts(context.config, entries)[entryIndex];
  const allocation = validateAllocation(context.config, entries);
  if (allocation.isFinalEntryBlocked) {
    throw new Error(allocationWarning(allocation.delta));
  }

  const approvedAt = new Date().toISOString();
  const approved = await ProjectBillingScheduleEntry.transitionStatus(
    entryId,
    'ready',
    'approved',
    {
      approved_by: user.user_id,
      approved_at: approvedAt,
      frozen_amount: frozenAmount,
    },
    trx,
  );
  if (!approved) {
    throw new Error('Schedule entry status changed before it could be approved');
  }

  return {
    entry: await scheduleEntryView(trx, tenant, entryId, context.config),
    allocation_warning: allocation.ok ? null : allocationWarning(allocation.delta),
    projectId: context.projectId,
    config: context.config,
  };
}

async function transitionEntry(
  user: IUserWithRoles,
  tenant: string,
  trx: Knex.Transaction,
  entryId: string,
  from: ProjectBillingScheduleStatus,
  to: ProjectBillingScheduleStatus,
  extra: Partial<IProjectBillingScheduleEntry> = {},
  existingContext?: EntryContext,
): Promise<{ entry: ScheduleEntryView; projectId: string }> {
  const context = existingContext ?? await loadEntryContext(trx, tenant, user, entryId);
  if (context.entry.status !== from) {
    throw new Error(`Schedule entry must be ${from} before it can become ${to}`);
  }
  const transitioned = await ProjectBillingScheduleEntry.transitionStatus(
    entryId,
    from,
    to,
    extra,
    trx,
  );
  if (!transitioned) {
    throw new Error(`Schedule entry status changed before it could become ${to}`);
  }
  return {
    entry: await scheduleEntryView(trx, tenant, entryId, context.config),
    projectId: context.projectId,
  };
}

function invoiceIdFrom(result: unknown): string {
  if (result && typeof result === 'object') {
    const invoiceId = (result as Record<string, unknown>).invoice_id;
    if (typeof invoiceId === 'string' && invoiceId.length > 0) return invoiceId;

    const actionError = (result as Record<string, unknown>).actionError;
    const permissionError = (result as Record<string, unknown>).permissionError;
    if (typeof actionError === 'string') throw new Error(actionError);
    if (typeof permissionError === 'string') throw new Error(permissionError);
  }
  throw new Error('Project invoice generation did not return an invoice');
}

export const createScheduleEntry = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  configId: string,
  input: CreateScheduleEntryActionInput,
): Promise<CreateScheduleEntryResult> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const parsed = createProjectBillingScheduleEntrySchema.parse({
    ...input,
    config_id: configId,
    amount: input.amount ?? null,
    percentage: input.percentage ?? null,
    phase_id: input.phase_id ?? null,
    trigger_date: input.trigger_date ?? null,
    status: 'pending',
    requires_payment_before_work: input.requires_payment_before_work ?? false,
    increase_total: input.increase_total ?? false,
  });

  const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const config = await ProjectBillingConfig.getById(configId, trx);
    if (!config) throw new Error('Project billing config not found');
    await requireReadableProject(trx, tenant, user, config.project_id, 'Project billing config not found');
    if (parsed.increase_total && parsed.amount == null) {
      throw new Error('Only amount-based schedule entries can increase the project total');
    }
    if (parsed.increase_total && config.total_price == null) {
      throw new Error('A project total is required before it can be increased');
    }
    await assertValidTrigger(trx, tenant, config.project_id, {
      trigger_type: parsed.trigger_type,
      phase_id: parsed.phase_id ?? null,
      trigger_date: parsed.trigger_date ?? null,
    });
    const lastEntry = await tenantDb(trx, tenant).table('project_billing_schedule_entries')
      .where({ config_id: configId })
      .max<{ max_order: string | number | null }>({ max_order: 'display_order' })
      .first();
    const displayOrder = Number(lastEntry?.max_order ?? -1) + 1;
    const entry = await ProjectBillingScheduleEntry.insert({
      config_id: configId,
      entry_type: parsed.entry_type,
      description: parsed.description,
      amount: parsed.amount ?? null,
      percentage: parsed.percentage ?? null,
      trigger_type: parsed.trigger_type,
      phase_id: parsed.phase_id ?? null,
      trigger_date: parsed.trigger_date ?? null,
      status: 'pending',
      requires_payment_before_work: parsed.requires_payment_before_work,
      display_order: displayOrder,
    }, trx);
    let updatedConfig = config;
    if (parsed.increase_total) {
      const entries = await ProjectBillingScheduleEntry.listByConfig(configId, trx);
      const nextTotal = config.total_price! + parsed.amount!;
      updatedConfig = await persistProjectBillingConfigUpdate(
        configId,
        { total_price: nextTotal },
        entries,
        trx,
      );
    }
    return {
      entry: await scheduleEntryView(trx, tenant, entry.schedule_entry_id, updatedConfig),
      config: updatedConfig,
      projectId: config.project_id,
    };
  });
  revalidateProjectBilling(result.projectId);
  await publishScheduleEvent({
    eventType: 'PROJECT_BILLING_SCHEDULE_ENTRY_CREATED',
    tenant,
    userId: user.user_id,
    projectId: result.projectId,
    entry: result.entry,
  });
  if (parsed.increase_total) {
    await publishWorkflowEvent({
      eventType: 'PROJECT_BILLING_CONFIG_UPDATED',
      payload: buildProjectBillingConfigUpdatedPayload({
        projectId: result.projectId,
        configId: result.config.config_id,
        billingModel: result.config.billing_model,
        invoiceMode: result.config.invoice_mode,
        userId: user.user_id,
        changes: { total_price: result.config.total_price, source: 'schedule_add_on' },
      }),
      ctx: { tenantId: tenant, actor: { actorType: 'USER', actorUserId: user.user_id } },
    });
  }
  return { entry: result.entry, config: result.config };
}));

export const updateScheduleEntry = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryId: string,
  updates: UpdateScheduleEntryActionInput,
): Promise<ScheduleEntryView> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);

  const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const context = await loadEntryContext(trx, tenant, user, entryId);
    if (context.entry.status !== 'pending') {
      throw new Error('Only pending schedule entries can be edited');
    }

    const amountProvided = updates.amount !== undefined;
    const percentageProvided = updates.percentage !== undefined;
    if (amountProvided && percentageProvided) {
      throw new Error('Exactly one of amount or percentage can be set');
    }
    const amount = amountProvided
      ? updates.amount ?? null
      : percentageProvided ? null : context.entry.amount;
    const percentage = percentageProvided
      ? updates.percentage ?? null
      : amountProvided ? null : context.entry.percentage;
    const existingTriggerType = context.entry.trigger_type === 'phase' && context.entry.phase_id === null
      ? 'manual'
      : context.entry.trigger_type;
    const triggerType = updates.trigger_type ?? existingTriggerType;
    const phaseId = triggerType === 'phase'
      ? updates.phase_id !== undefined ? updates.phase_id : context.entry.phase_id
      : null;
    const triggerDate = triggerType === 'date'
      ? updates.trigger_date !== undefined ? updates.trigger_date : context.entry.trigger_date
      : null;

    const parsed = createProjectBillingScheduleEntrySchema.parse({
      config_id: context.entry.config_id,
      entry_type: updates.entry_type ?? context.entry.entry_type,
      description: updates.description ?? context.entry.description,
      amount,
      percentage,
      trigger_type: triggerType,
      phase_id: phaseId,
      trigger_date: triggerDate,
      status: 'pending',
      requires_payment_before_work:
        updates.requires_payment_before_work ?? context.entry.requires_payment_before_work,
      display_order: context.entry.display_order,
    });
    await assertValidTrigger(trx, tenant, context.projectId, {
      trigger_type: parsed.trigger_type,
      phase_id: parsed.phase_id ?? null,
      trigger_date: parsed.trigger_date ?? null,
    });

    const updated = await ProjectBillingScheduleEntry.update(entryId, {
      entry_type: parsed.entry_type,
      description: parsed.description,
      amount: parsed.amount ?? null,
      percentage: parsed.percentage ?? null,
      trigger_type: parsed.trigger_type,
      phase_id: parsed.phase_id ?? null,
      trigger_date: parsed.trigger_date ?? null,
      requires_payment_before_work: parsed.requires_payment_before_work,
    }, trx);
    if (!updated) throw new Error('Project billing schedule entry not found');
    return {
      entry: await scheduleEntryView(trx, tenant, entryId, context.config),
      projectId: context.projectId,
    };
  });
  revalidateProjectBilling(result.projectId);
  await publishScheduleEvent({
    eventType: 'PROJECT_BILLING_SCHEDULE_ENTRY_UPDATED',
    tenant,
    userId: user.user_id,
    projectId: result.projectId,
    entry: result.entry,
    changes: updates,
  });
  return result.entry;
}));

export const deleteScheduleEntry = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryId: string,
): Promise<{ products_moved_to_hold: number }> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const deleted = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const context = await loadEntryContext(trx, tenant, user, entryId);
    if (context.entry.status !== 'pending' && context.entry.status !== 'canceled') {
      throw new Error('Only pending or canceled schedule entries can be deleted');
    }
    const productsMovedToHold = await moveLinkedProductsToHold(trx, tenant, entryId);
    if (!await ProjectBillingScheduleEntry.delete(entryId, trx)) {
      throw new Error('Project billing schedule entry not found');
    }
    return { projectId: context.projectId, entry: context.entry, productsMovedToHold };
  });
  revalidateProjectBilling(deleted.projectId);
  await publishScheduleEvent({
    eventType: 'PROJECT_BILLING_SCHEDULE_ENTRY_DELETED',
    tenant,
    userId: user.user_id,
    projectId: deleted.projectId,
    entry: deleted.entry,
  });
  return { products_moved_to_hold: deleted.productsMovedToHold };
}));

export const markEntryReady = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryId: string,
): Promise<ScheduleEntryView> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const context = await loadEntryContext(trx, tenant, user, entryId);
    const deletedPhaseFallback = context.entry.trigger_type === 'phase'
      && context.entry.phase_id === null;
    if (context.entry.trigger_type !== 'manual' && !deletedPhaseFallback) {
      throw new Error('Only manual schedule entries can be marked ready');
    }
    return transitionEntry(user, tenant, trx, entryId, 'pending', 'ready', {
      ready_at: new Date().toISOString(),
    }, context);
  });
  await publishWorkflowEvent({
    eventType: 'PROJECT_MILESTONE_READY',
    payload: buildProjectMilestoneReadyPayload({
      projectId: result.projectId,
      entryId: result.entry.schedule_entry_id,
      description: result.entry.description,
      computedAmount: result.entry.computed_amount,
      trigger: 'manual',
    }),
    ctx: { tenantId: tenant, actor: { actorType: 'USER', actorUserId: user.user_id } },
  });
  await publishScheduleEvent({
    eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
    tenant,
    userId: user.user_id,
    projectId: result.projectId,
    entry: result.entry,
    previousStatus: 'pending',
  });
  revalidateProjectBilling(result.projectId);
  return result.entry;
}));

export const approveScheduleEntry = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryId: string,
): Promise<{ entry: ScheduleEntryView; allocation_warning: string | null }> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const result = await withTransaction(knex, (trx: Knex.Transaction) => (
    approveEntryInTransaction(user, tenant, trx, entryId)
  ));
  revalidateProjectBilling(result.projectId);
  await publishScheduleEvent({
    eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
    tenant,
    userId: user.user_id,
    projectId: result.projectId,
    entry: result.entry,
    previousStatus: 'ready',
  });
  return { entry: result.entry, allocation_warning: result.allocation_warning };
}));

export const unapproveScheduleEntry = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryId: string,
): Promise<ScheduleEntryView> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const result = await withTransaction(knex, (trx: Knex.Transaction) => (
    transitionEntry(user, tenant, trx, entryId, 'approved', 'ready', {
      approved_by: null,
      approved_at: null,
      frozen_amount: null,
    })
  ));
  revalidateProjectBilling(result.projectId);
  await publishScheduleEvent({
    eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
    tenant,
    userId: user.user_id,
    projectId: result.projectId,
    entry: result.entry,
    previousStatus: 'approved',
  });
  return result.entry;
}));

export const approveAndInvoiceNow = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryId: string,
): Promise<{ entry: ScheduleEntryView; invoice_id: string; warnings: string[] }> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const approved = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const context = await loadEntryContext(trx, tenant, user, entryId);
    if (context.config.invoice_mode !== 'standalone') {
      throw new Error('Approve and invoice now is only available for standalone project billing');
    }
    return approveEntryInTransaction(user, tenant, trx, entryId, context);
  });

  let invoice: Awaited<ReturnType<typeof generateProjectInvoice>>;
  let invoiceId: string;
  try {
    invoice = await generateProjectInvoice(approved.projectId, [entryId]);
    invoiceId = invoiceIdFrom(invoice);
  } catch (error) {
    // Approval and invoice generation cross a server-action boundary. Restore
    // the ready state if generation throws or returns a structured action error
    // before the schedule entry is linked.
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      const current = await ProjectBillingScheduleEntry.getById(entryId, trx);
      if (current?.status === 'approved') {
        await ProjectBillingScheduleEntry.transitionStatus(
          entryId,
          'approved',
          'ready',
          { approved_by: null, approved_at: null, frozen_amount: null },
          trx,
        );
      }
    });
    revalidateProjectBilling(approved.projectId);
    throw error;
  }
  const entry = await scheduleEntryView(knex, tenant, entryId, approved.config);
  revalidateProjectBilling(approved.projectId);
  const warnings = invoice && typeof invoice === 'object' && 'warnings' in invoice
    && Array.isArray(invoice.warnings)
    ? invoice.warnings.filter((warning): warning is string => typeof warning === 'string')
    : [];
  return { entry, invoice_id: invoiceId, warnings };
}));

export const holdScheduleEntry = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryId: string,
  reason: string,
): Promise<ScheduleEntryView> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const holdReason = reason.trim();
  if (!holdReason) throw new Error('A hold reason is required');
  const result = await withTransaction(knex, (trx: Knex.Transaction) => (
    transitionEntry(user, tenant, trx, entryId, 'ready', 'held', {
      hold_reason: holdReason,
      held_at: new Date().toISOString(),
      held_by: user.user_id,
    })
  ));
  revalidateProjectBilling(result.projectId);
  await publishScheduleEvent({
    eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
    tenant,
    userId: user.user_id,
    projectId: result.projectId,
    entry: result.entry,
    previousStatus: 'ready',
  });
  return result.entry;
}));

export const releaseScheduleEntryHold = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryId: string,
): Promise<ScheduleEntryView> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const result = await withTransaction(knex, (trx: Knex.Transaction) => (
    transitionEntry(user, tenant, trx, entryId, 'held', 'ready', {
      hold_reason: null,
      held_at: null,
      held_by: null,
    })
  ));
  revalidateProjectBilling(result.projectId);
  await publishScheduleEvent({
    eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
    tenant,
    userId: user.user_id,
    projectId: result.projectId,
    entry: result.entry,
    previousStatus: 'held',
  });
  return result.entry;
}));

export const cancelScheduleEntry = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryId: string,
): Promise<ScheduleEntryView & { products_moved_to_hold: number }> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const context = await loadEntryContext(trx, tenant, user, entryId);
    if (context.entry.status === 'invoiced') {
      throw new Error('Invoiced schedule entries cannot be canceled');
    }
    const productsMovedToHold = await moveLinkedProductsToHold(trx, tenant, entryId);
    if (context.entry.status === 'canceled') {
      return {
        entry: await scheduleEntryView(trx, tenant, entryId, context.config),
        projectId: context.projectId,
        previousStatus: context.entry.status,
        productsMovedToHold,
      };
    }
    const transitioned = await transitionEntry(
      user,
      tenant,
      trx,
      entryId,
      context.entry.status,
      'canceled',
      {},
      context,
    );
    return { ...transitioned, previousStatus: context.entry.status, productsMovedToHold };
  });
  revalidateProjectBilling(result.projectId);
  if (result.previousStatus !== 'canceled') {
    await publishScheduleEvent({
      eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
      tenant,
      userId: user.user_id,
      projectId: result.projectId,
      entry: result.entry,
      previousStatus: result.previousStatus,
    });
  }
  return { ...result.entry, products_moved_to_hold: result.productsMovedToHold };
}));

export const bulkApproveEntries = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryIds: string[],
): Promise<{ approved: string[]; failed: { id: string; error: string }[] }> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const approved: string[] = [];
  const failed: { id: string; error: string }[] = [];

  for (const id of entryIds) {
    try {
      const result = await withTransaction(knex, (trx: Knex.Transaction) => (
        approveEntryInTransaction(user, tenant, trx, id)
      ));
      approved.push(id);
      revalidateProjectBilling(result.projectId);
      await publishScheduleEvent({
        eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
        tenant,
        userId: user.user_id,
        projectId: result.projectId,
        entry: result.entry,
        previousStatus: 'ready',
      });
    } catch (error) {
      failed.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { approved, failed };
}));

export const bulkHoldEntries = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
  entryIds: string[],
  reason: string,
): Promise<{ held: string[]; failed: { id: string; error: string }[] }> => {
  const { knex } = await createTenantKnex();
  await assertProjectBillingMutationPermission(user, knex);
  const holdReason = reason.trim();
  if (!holdReason) throw new Error('A hold reason is required');
  const held: string[] = [];
  const failed: { id: string; error: string }[] = [];

  for (const id of entryIds) {
    try {
      const result = await withTransaction(knex, (trx: Knex.Transaction) => (
        transitionEntry(user, tenant, trx, id, 'ready', 'held', {
          hold_reason: holdReason,
          held_at: new Date().toISOString(),
          held_by: user.user_id,
        })
      ));
      held.push(id);
      revalidateProjectBilling(result.projectId);
      await publishScheduleEvent({
        eventType: 'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
        tenant,
        userId: user.user_id,
        projectId: result.projectId,
        entry: result.entry,
        previousStatus: 'ready',
      });
    } catch (error) {
      failed.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { held, failed };
}));

async function listReadableReadyScheduleEntries(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
): Promise<ReadyQueueRow[]> {
  const candidates = await ProjectBillingScheduleEntry.listReadyQueueWithProjectFields(knex);
  if (candidates.length === 0) return [];
  const authorize = await createProjectReadAuthorizer(knex, tenant, user, 'read');
  const allowedByProject = new Map<string, boolean>();
  const visible: ReadyQueueRow[] = [];
  for (const candidate of candidates) {
    const { project_id } = candidate.project;
    let allowed = allowedByProject.get(project_id);
    if (allowed === undefined) {
      allowed = await authorize(candidate.project);
      allowedByProject.set(project_id, allowed);
    }
    if (!allowed) continue;
    const { row } = candidate;
    visible.push({
      ...row,
      entry: {
        ...row.entry,
        phase_deleted: row.entry.phase_deleted
          || (row.entry.trigger_type === 'phase' && row.entry.phase_id === null),
        trigger_type: row.entry.trigger_type === 'phase' && row.entry.phase_id === null
          ? 'manual'
          : row.entry.trigger_type,
      },
    });
  }
  return visible;
}

export const listReadyScheduleEntries = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
): Promise<ReadyQueueRow[]> => {
  await assertBillingReadPermission(user);
  const { knex } = await createTenantKnex();
  return listReadableReadyScheduleEntries(knex, tenant, user);
}));

export const getReadyEntryCount = withAuth(withProjectBillingActionErrors(async (
  user,
  { tenant },
): Promise<number> => {
  await assertBillingReadPermission(user);
  const { knex } = await createTenantKnex();
  return (await listReadableReadyScheduleEntries(knex, tenant, user)).length;
}));
