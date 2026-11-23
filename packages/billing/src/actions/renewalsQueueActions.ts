'use server';

import { randomUUID } from 'node:crypto';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { RenewalWorkItemStatus } from '@alga-psa/types';
import {
  computeNextEvergreenReviewAnchorDate,
  computeRenewalTermEndDate,
  normalizeClientContract,
} from '@alga-psa/shared/billingClients/clientContracts';
import { selectActivePricingSchedule } from '@alga-psa/shared/billingClients/resolveFixedLineRate';
import { getTenantLocalToday } from '@alga-psa/shared/billingClients/tenantLocalDate';
import { getClientLogoUrlsBatch } from '@alga-psa/formatting/avatarUtils';
import { cloneContractLineToContract } from '../repositories/contractLineRepository';
import { completeRenewalActivation } from '../services/renewalActivationService';
import { toDateOnly } from '../lib/prepaidBlockDates';
import {
  RENEWAL_TICKET_MANUAL_RETRY_SOURCE,
  buildRenewalTicketIdempotencyKey,
  createRenewalTicket,
  normalizeOptionalUuid,
  resolveRenewalTicketRouting,
} from '@alga-psa/shared/billingClients/renewalTicket';

const DEFAULT_RENEWALS_HORIZON_DAYS = 90;
const RENEWAL_WORK_ITEM_STATUSES: RenewalWorkItemStatus[] = [
  'pending',
  'renewing',
  'non_renewing',
  'snoozed',
  'completed',
];
const DEFAULT_RENEWAL_DUE_DATE_ACTION_POLICY = 'create_ticket' as const;
const isRenewalWorkItemStatus = (value: unknown): value is RenewalWorkItemStatus =>
  typeof value === 'string' && RENEWAL_WORK_ITEM_STATUSES.includes(value as RenewalWorkItemStatus);
const toRenewalWorkItemStatus = (value: unknown): RenewalWorkItemStatus =>
  isRenewalWorkItemStatus(value) ? value : 'pending';
const getTodayDateOnly = (): string => new Date().toISOString().slice(0, 10);
const requireBillingReadPermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!await hasPermission(user as any, 'billing', 'read')) {
    return permissionError('Permission denied: Cannot read renewals queue', 'msp/contracts:errors.renewals.permissions.read');
  }
  return null;
};
const requireBillingUpdatePermission = async (user: unknown): Promise<ActionPermissionError | null> => {
  if (!await hasPermission(user as any, 'billing', 'update')) {
    return permissionError('Permission denied: Cannot update renewals queue', 'msp/contracts:errors.renewals.permissions.update');
  }
  return null;
};
const resolveActorUserId = (user: unknown): string | null => {
  const candidate = (user as { user_id?: unknown } | null | undefined)?.user_id;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
};
const withActionActor = (
  updateData: Record<string, unknown>,
  actorUserId: string | null
): Record<string, unknown> => (
  { ...updateData, last_action_by: actorUserId }
);
const withActionTimestamp = (
  updateData: Record<string, unknown>,
  actionAt: string
): Record<string, unknown> => (
  { ...updateData, last_action_at: actionAt }
);
const sanitizeActionNoteText = (value: string): string => (
  value
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
);
const normalizeActionNote = (note: string | null | undefined): string | null => {
  if (typeof note !== 'string') {
    return null;
  }
  const trimmed = sanitizeActionNoteText(note);
  return trimmed.length > 0 ? trimmed : null;
};
const withActionNote = (
  updateData: Record<string, unknown>,
  note: string | null
): Record<string, unknown> => (
  note
    ? { ...updateData, last_action_note: note }
    : updateData
);
const withActionLabel = (
  updateData: Record<string, unknown>,
  actionLabel: string
): Record<string, unknown> => (
  { ...updateData, last_action: actionLabel }
);
const resolveOptionalRenewalDueDateActionPolicy = (value: unknown): 'queue_only' | 'create_ticket' | null => (
  value === 'queue_only' || value === 'create_ticket'
    ? value
    : null
);
const resolveRenewalDueDateActionPolicy = (value: unknown): 'queue_only' | 'create_ticket' => (
  resolveOptionalRenewalDueDateActionPolicy(value) ?? DEFAULT_RENEWAL_DUE_DATE_ACTION_POLICY
);
export type RenewalQueueRow = {
  client_contract_id: string;
  contract_id: string;
  contract_name?: string | null;
  client_id: string;
  client_name?: string | null;
  /** Real uploaded client logo URL (batched); null when none. */
  logoUrl?: string | null;
  assigned_to?: string | null;
  status?: RenewalWorkItemStatus;
  contract_type: 'fixed-term' | 'evergreen';
  effective_renewal_mode?: 'none' | 'manual' | 'auto';
  decision_due_date?: string;
  days_until_due?: number;
  renewal_cycle_key?: string;
  evergreen_cycle_anchor_date?: string;
  /** Assignment end date (null for evergreen). */
  end_date?: string | null;
  /** Effective term length of the next renewal, in months (null when only a day length applies). */
  renewal_term_months?: number | null;
  /** Effective-auto fixed-term rows: the day the term extends itself, and through when. */
  auto_renews_on?: string;
  auto_renews_until?: string;
  created_draft_contract_id?: string | null;
  /** Live linked renewal draft (null when the link points at nothing in draft status). */
  created_draft_contract_name?: string | null;
  created_draft_client_contract_id?: string | null;
  created_draft_start_date?: string | null;
  created_draft_end_date?: string | null;
  created_ticket_id?: string | null;
  automation_error?: string | null;
  available_actions: RenewalQueueAction[];
};

export type RenewalQueueView = {
  rows: RenewalQueueRow[];
  /** Read-only: effective-auto assignments whose term already ended. */
  lapsed_auto_renewals: LapsedAutoRenewRow[];
};

/** An effective-auto assignment whose term already ended: read-only, never revived here. */
export type LapsedAutoRenewRow = {
  client_contract_id: string;
  contract_id: string;
  contract_name?: string | null;
  client_id: string;
  client_name?: string | null;
  logoUrl?: string | null;
  status?: RenewalWorkItemStatus;
  start_date?: string | null;
  end_date: string;
  days_since_end: number;
  renewal_term_months?: number | null;
  created_draft_contract_id?: string | null;
  created_draft_contract_name?: string | null;
  created_draft_client_contract_id?: string | null;
  created_draft_start_date?: string | null;
  created_draft_end_date?: string | null;
  available_actions: RenewalQueueAction[];
};

export type RenewalQueueAction =
  | 'mark_renewing'
  | 'mark_non_renewing'
  | 'create_renewal_draft'
  | 'replace_renewal_draft'
  | 'snooze'
  | 'assign_owner';

export type RenewalQueueMutationResult = {
  client_contract_id: string;
  previous_status: RenewalWorkItemStatus;
  status: RenewalWorkItemStatus;
  updated_at: string;
};

export type RenewalDraftCreationResult = {
  client_contract_id: string;
  created_draft_contract_id: string;
  draft_client_contract_id: string;
  /** Successor term dates (end is null for an evergreen source). */
  start_date?: string;
  end_date?: string | null;
  /** True when a draft was already linked and was handed back untouched. */
  reused_existing_draft?: boolean;
};

export type RenewalSnoozeResult = RenewalQueueMutationResult & {
  snoozed_until: string;
};

export type RenewalAssignmentResult = {
  client_contract_id: string;
  status: RenewalWorkItemStatus;
  assigned_to: string | null;
  updated_at: string;
};

export type RenewalCompletionResult = RenewalQueueMutationResult & {
  activated_contract_id: string;
};

export type RenewalTicketRetryResult = {
  client_contract_id: string;
  created_ticket_id: string | null;
  automation_error: string | null;
  retried: boolean;
};

type RenewalQueueActionError = ActionMessageError | ActionPermissionError;

function renewalQueueActionErrorFrom(error: unknown): RenewalQueueActionError | null {
  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied')) {
      return permissionError(error.message);
    }

    switch (error.message) {
      case 'Client contract id is required':
        return actionError('Client contract id is required.', 'msp/contracts:errors.renewals.clientContractIdRequired');
      case 'Renewal work item not found':
        return actionError('Renewal work item not found. It may have been updated or deleted. Please refresh and try again.', 'msp/contracts:errors.renewals.workItemNotFound');
      case 'Snooze target date is required':
        return actionError('Choose a snooze date before saving.', 'msp/contracts:errors.renewals.snoozeDateRequired');
      case 'Snooze target date is invalid':
        return actionError('Choose a valid snooze date.', 'msp/contracts:errors.renewals.snoozeDateInvalid');
      case 'Snooze target date must be in the future':
        return actionError('Choose a future snooze date.', 'msp/contracts:errors.renewals.snoozeDateFuture');
      case 'Assigned owner must be a user id string or null':
        return actionError('Choose a valid renewal owner.', 'msp/contracts:errors.renewals.ownerInvalid');
      case 'Assigned owner was not found in this tenant':
        return actionError('The selected renewal owner is no longer available. Please refresh and try again.', 'msp/contracts:errors.renewals.ownerUnavailable');
      case 'Cross-tenant owner identifier is not allowed':
        return permissionError('Permission denied: Cannot assign renewals to a user from another tenant.', 'msp/contracts:errors.renewals.permissions.ownerOtherTenant');
      case 'Activated renewal contract id is required':
        return actionError('Activated renewal contract id is required.', 'msp/contracts:errors.renewals.activatedContractIdRequired');
      case 'Cross-tenant activated contract identifier is not allowed':
        return permissionError('Permission denied: Cannot complete renewal with a contract from another tenant.', 'msp/contracts:errors.renewals.permissions.contractOtherTenant');
      case 'Activated renewal contract was not found in active status':
        return actionError('The activated renewal contract is no longer active. Please refresh and try again.', 'msp/contracts:errors.renewals.contractNotActive');
      case 'Manual retry is only available for due renewal cycles':
        return actionError('Manual retry is only available for due renewal cycles.', 'msp/contracts:errors.renewals.manualRetryDueOnly');
    }

    if (error.message.startsWith('Only ') || error.message.startsWith('Cannot snooze renewal work item')) {
      return actionError(error.message);
    }
    if (error.message.startsWith('Renewal draft can only be created')) {
      return actionError(error.message);
    }
  }

  return null;
}

/**
 * A row with a live linked draft never offers "Create renewal draft" (it would hand the
 * same draft back): it links to the draft and offers the explicit replacement instead.
 */
const getAvailableActionsForStatus = (
  status: RenewalWorkItemStatus,
  options: { hasLiveDraft?: boolean } = {}
): RenewalQueueAction[] => {
  const draftAction: RenewalQueueAction = options.hasLiveDraft ? 'replace_renewal_draft' : 'create_renewal_draft';
  if (status === 'pending') {
    return ['mark_renewing', 'mark_non_renewing', draftAction, 'snooze', 'assign_owner'];
  }
  if (status === 'renewing') {
    return ['mark_non_renewing', draftAction, 'snooze', 'assign_owner'];
  }
  if (status === 'non_renewing') {
    return ['mark_renewing', 'assign_owner'];
  }
  if (status === 'snoozed') {
    return ['mark_renewing', 'mark_non_renewing', draftAction, 'assign_owner'];
  }
  return ['assign_owner'];
};

type LinkedRenewalDraft = {
  contract_id: string;
  contract_name: string | null;
  client_contract_id: string | null;
  start_date: string | null;
  end_date: string | null;
};

/** Linked drafts that still exist in `draft` status, keyed by contract id. */
async function loadLinkedRenewalDrafts(
  db: ReturnType<typeof tenantDb>,
  draftContractIds: string[]
): Promise<Map<string, LinkedRenewalDraft>> {
  const unique = Array.from(new Set(draftContractIds.filter((id): id is string => Boolean(id))));
  if (unique.length === 0) return new Map();

  const drafts = await db.table('contracts')
    .whereIn('contract_id', unique)
    .andWhere({ status: 'draft' })
    .select('contract_id', 'contract_name');
  if (drafts.length === 0) return new Map();

  const draftIds = drafts.map((row: any) => row.contract_id as string);
  const assignments = await db.table('client_contracts')
    .whereIn('contract_id', draftIds)
    .select('contract_id', 'client_contract_id', 'start_date', 'end_date');
  const assignmentByContract = new Map<string, any>(
    assignments.map((row: any) => [row.contract_id as string, row])
  );

  return new Map(
    drafts.map((row: any) => {
      const assignment = assignmentByContract.get(row.contract_id);
      return [row.contract_id as string, {
        contract_id: row.contract_id,
        contract_name: row.contract_name ?? null,
        client_contract_id: assignment?.client_contract_id ?? null,
        start_date: toDateOnly(assignment?.start_date) ?? null,
        end_date: toDateOnly(assignment?.end_date) ?? null,
      }];
    })
  );
}

/**
 * The renewals queue view: the rows due inside the horizon, plus the read-only list of
 * effective-auto assignments whose term already ended. One action, so one authorization
 * decision covers everything the renewals screen reads.
 */
export const listRenewalQueueRows = withAuth(async (
  user,
  { tenant },
  horizonDays: number = DEFAULT_RENEWALS_HORIZON_DAYS
): Promise<RenewalQueueView | ActionPermissionError> => {
  const denied = await requireBillingReadPermission(user);
  if (denied) return denied;

  const { knex } = await createTenantKnex();
  const resolvedHorizonDays =
    Number.isInteger(horizonDays) && horizonDays > 0
      ? Math.trunc(horizonDays)
      : DEFAULT_RENEWALS_HORIZON_DAYS;
  const db = tenantDb(knex, tenant);

  await db.table('client_contracts')
    .where({
      is_active: true,
      status: 'snoozed',
    })
    .andWhereNot('status', 'completed')
    .whereNotNull('snoozed_until')
    .andWhere('snoozed_until', '<=', getTodayDateOnly())
    .update({
      status: 'pending',
      snoozed_until: null,
      updated_at: new Date().toISOString(),
    });

  const defaultSelections: string[] = [
    'dbs.default_renewal_mode as tenant_default_renewal_mode',
    'dbs.default_notice_period_days as tenant_default_notice_period_days',
  ];

  let query = db.table('client_contracts as cc')
    .where({ 'cc.is_active': true })
    .select([
      'cc.*',
      'c.contract_name',
      'c.status as contract_status',
      'cl.client_name',
      ...defaultSelections,
    ]);

  db.tenantJoin(query, 'contracts as c', 'cc.contract_id', 'c.contract_id', { type: 'left' });
  db.tenantJoin(query, 'clients as cl', 'cc.client_id', 'cl.client_id', { type: 'left' });
  query = db.tenantJoin(query, 'default_billing_settings as dbs', 'cc.tenant', 'dbs.tenant', { type: 'left' });

  const rows = await query;
  // The same business date the extension pass runs on, so a term's last day is still a
  // queue row (and not yet lapsed) for tenants west of UTC.
  const today = await getTenantLocalToday(knex, tenant);

  const visibleRows = rows
    .map((row) => normalizeClientContract(row))
    .filter((row) => {
      if (!row.decision_due_date || typeof row.days_until_due !== 'number') return false;
      if (row.days_until_due > resolvedHorizonDays) return false;
      if (row.days_until_due >= 0) return true;
      // The decision date has passed: a fixed-term row stays on the queue while the term
      // itself runs, so an upcoming auto-renewal can still be marked non-renewing in time.
      return Boolean(row.end_date) && (row.end_date as string) >= today;
    });

  const linkedDrafts = await loadLinkedRenewalDrafts(
    db,
    visibleRows.map((row) => (row as any).created_draft_contract_id as string)
  );

  const queueRows = visibleRows
    .map((row) => {
      const status = toRenewalWorkItemStatus((row as any).status);
      const linkedDraftContractId = (row as any).created_draft_contract_id ?? null;
      const linkedDraft = linkedDraftContractId ? linkedDrafts.get(linkedDraftContractId) ?? null : null;
      // Upcoming auto-renewal, shown before it happens: the date the term extends itself
      // and the term it extends to (the same helper the extension pass uses).
      const renewalTerm =
        row.end_date && row.start_date && row.effective_renewal_mode === 'auto'
          ? computeRenewalTermEndDate({
              currentStartDate: row.start_date as string,
              currentEndDate: row.end_date as string,
              renewalTermMonths: row.renewal_term_months ?? null,
            })
          : undefined;

      return {
        client_contract_id: row.client_contract_id,
        contract_id: row.contract_id,
        contract_name: (row as any).contract_name ?? null,
        client_id: row.client_id,
        client_name: (row as any).client_name ?? null,
        assigned_to: (row as any).assigned_to ?? null,
        status,
        contract_type: row.end_date ? ('fixed-term' as const) : ('evergreen' as const),
        effective_renewal_mode: row.effective_renewal_mode,
        decision_due_date: row.decision_due_date ?? undefined,
        days_until_due: row.days_until_due,
        renewal_cycle_key: row.renewal_cycle_key,
        evergreen_cycle_anchor_date:
          row.end_date
            ? undefined
            : (row as any).evergreen_review_anchor_date ?? row.renewal_cycle_end ?? undefined,
        end_date: row.end_date ?? null,
        renewal_term_months: renewalTerm?.termMonths ?? row.renewal_term_months ?? null,
        auto_renews_on: renewalTerm?.startDate,
        auto_renews_until: renewalTerm?.endDate,
        created_draft_contract_id: linkedDraftContractId,
        created_draft_contract_name: linkedDraft?.contract_name ?? null,
        created_draft_client_contract_id: linkedDraft?.client_contract_id ?? null,
        created_draft_start_date: linkedDraft?.start_date ?? null,
        created_draft_end_date: linkedDraft?.end_date ?? null,
        created_ticket_id: (row as any).created_ticket_id ?? null,
        automation_error: (row as any).automation_error ?? null,
        available_actions: getAvailableActionsForStatus(status, { hasLiveDraft: Boolean(linkedDraft) }),
      };
    })
    .sort((a, b) => (a.decision_due_date ?? '').localeCompare(b.decision_due_date ?? ''));

  const clientIds = Array.from(
    new Set(queueRows.map((row) => row.client_id).filter((clientId): clientId is string => Boolean(clientId)))
  );
  const lapsedRows = await loadLapsedAutoRenewAssignments(db, today);
  const logoUrlsMap = await getClientLogoUrlsBatch(
    Array.from(new Set([...clientIds, ...lapsedRows.map((row) => row.client_id)])),
    tenant
  );
  const withLogo = <T extends { client_id: string }>(row: T): T & { logoUrl: string | null } => ({
    ...row,
    logoUrl: row.client_id ? logoUrlsMap.get(row.client_id) ?? null : null,
  });

  return {
    rows: queueRows.map(withLogo),
    lapsed_auto_renewals: lapsedRows.map(withLogo),
  };
});

/**
 * Read-only listing of effective-auto assignments whose term already ended: the ones that
 * stopped billing silently before auto-renew worked, and anything a future outage misses
 * (the extension pass never looks back, by design). Mutates nothing — reviving a lapsed
 * contract is the operator's call, per client, from the renewal draft this row links to.
 */
async function loadLapsedAutoRenewAssignments(
  db: ReturnType<typeof tenantDb>,
  today: string
): Promise<LapsedAutoRenewRow[]> {
  let query = db.table('client_contracts as cc')
    .where({ 'cc.is_active': true })
    .whereNotNull('cc.end_date')
    .andWhere('cc.end_date', '<', today)
    .select([
      'cc.*',
      'c.contract_name',
      'c.status as contract_status',
      'cl.client_name',
      'dbs.default_renewal_mode as tenant_default_renewal_mode',
      'dbs.default_notice_period_days as tenant_default_notice_period_days',
    ]);

  db.tenantJoin(query, 'contracts as c', 'cc.contract_id', 'c.contract_id', { type: 'left' });
  db.tenantJoin(query, 'clients as cl', 'cc.client_id', 'cl.client_id', { type: 'left' });
  query = db.tenantJoin(query, 'default_billing_settings as dbs', 'cc.tenant', 'dbs.tenant', { type: 'left' });

  const rows = await query;
  const lapsed = rows
    .map((row) => normalizeClientContract(row))
    .filter((row) => {
      if (row.effective_renewal_mode !== 'auto') return false;
      const status = toRenewalWorkItemStatus((row as any).status);
      // A recorded non-renewal decision is not a lapse.
      return status !== 'non_renewing' && status !== 'completed';
    });

  const linkedDrafts = await loadLinkedRenewalDrafts(
    db,
    lapsed.map((row) => (row as any).created_draft_contract_id as string)
  );

  const lapsedRows: LapsedAutoRenewRow[] = lapsed
    .map((row) => {
      const endDate = row.end_date as string;
      const linkedDraftContractId = (row as any).created_draft_contract_id ?? null;
      const linkedDraft = linkedDraftContractId ? linkedDrafts.get(linkedDraftContractId) ?? null : null;
      const status = toRenewalWorkItemStatus((row as any).status);
      return {
        client_contract_id: row.client_contract_id,
        contract_id: row.contract_id,
        contract_name: (row as any).contract_name ?? null,
        client_id: row.client_id,
        client_name: (row as any).client_name ?? null,
        status,
        start_date: (row.start_date as string) ?? null,
        end_date: endDate,
        days_since_end: Math.max(
          0,
          Math.round(
            (new Date(`${today}T00:00:00.000Z`).getTime() - new Date(`${endDate}T00:00:00.000Z`).getTime()) / 86400000
          )
        ),
        renewal_term_months: row.renewal_term_months ?? null,
        created_draft_contract_id: linkedDraftContractId,
        created_draft_contract_name: linkedDraft?.contract_name ?? null,
        created_draft_client_contract_id: linkedDraft?.client_contract_id ?? null,
        created_draft_start_date: linkedDraft?.start_date ?? null,
        created_draft_end_date: linkedDraft?.end_date ?? null,
        available_actions: getAvailableActionsForStatus(status, { hasLiveDraft: Boolean(linkedDraft) })
          .filter((action) => action === 'create_renewal_draft' || action === 'replace_renewal_draft'),
      };
    })
    .sort((a, b) => a.end_date.localeCompare(b.end_date));

  return lapsedRows;
}

export const markRenewalQueueItemRenewing = withAuth(async (
  user,
  { tenant },
  clientContractId: string,
  note?: string
): Promise<RenewalQueueMutationResult | RenewalQueueActionError> => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) return denied;

  try {
    if (typeof clientContractId !== 'string' || clientContractId.trim().length === 0) {
      throw new Error('Client contract id is required');
    }

    const { knex } = await createTenantKnex();
    const actorUserId = resolveActorUserId(user);
    const normalizedNote = normalizeActionNote(note);

    return knex.transaction(async (trx) => {
      const db = tenantDb(trx, tenant);
      const row = await db.table('client_contracts')
        .where({
          client_contract_id: clientContractId,
          is_active: true,
        })
        .select('client_contract_id', 'status')
        .first();

      if (!row) {
        throw new Error('Renewal work item not found');
      }

      const previousStatus = toRenewalWorkItemStatus((row as any).status);
      if (previousStatus !== 'pending' && previousStatus !== 'non_renewing' && previousStatus !== 'snoozed') {
        throw new Error(
          `Only pending, non_renewing, or snoozed renewal work items can transition to renewing (current: ${previousStatus})`
        );
      }

      const updatedAt = new Date().toISOString();
      await db.table('client_contracts')
        .where({
          client_contract_id: clientContractId,
        })
        .update(
          withActionTimestamp(
            withActionNote(
              withActionActor(
                withActionLabel({
                  status: 'renewing',
                  updated_at: updatedAt,
                }, 'mark_renewing'), actorUserId
              ), normalizedNote
            ), updatedAt
          )
        );

      return {
        client_contract_id: clientContractId,
        previous_status: previousStatus,
        status: 'renewing',
        updated_at: updatedAt,
      };
    });
  } catch (error) {
    const expected = renewalQueueActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const markRenewalQueueItemNonRenewing = withAuth(async (
  user,
  { tenant },
  clientContractId: string,
  note?: string
): Promise<RenewalQueueMutationResult | RenewalQueueActionError> => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) return denied;

  try {
    if (typeof clientContractId !== 'string' || clientContractId.trim().length === 0) {
      throw new Error('Client contract id is required');
    }

    const { knex } = await createTenantKnex();
    const actorUserId = resolveActorUserId(user);
    const normalizedNote = normalizeActionNote(note);

    return knex.transaction(async (trx) => {
      const db = tenantDb(trx, tenant);
      const row = await db.table('client_contracts')
        .where({
          client_contract_id: clientContractId,
          is_active: true,
        })
        .select('client_contract_id', 'status')
        .first();

      if (!row) {
        throw new Error('Renewal work item not found');
      }

      const previousStatus = toRenewalWorkItemStatus((row as any).status);
      if (previousStatus !== 'pending' && previousStatus !== 'renewing' && previousStatus !== 'snoozed') {
        throw new Error(
          `Only pending, renewing, or snoozed renewal work items can transition to non_renewing (current: ${previousStatus})`
        );
      }

      const updatedAt = new Date().toISOString();
      await db.table('client_contracts')
        .where({
          client_contract_id: clientContractId,
        })
        .update(
          withActionTimestamp(
            withActionNote(
              withActionActor(
                withActionLabel({
                  status: 'non_renewing',
                  updated_at: updatedAt,
                }, 'mark_non_renewing'), actorUserId
              ), normalizedNote
            ), updatedAt
          )
        );

      return {
        client_contract_id: clientContractId,
        previous_status: previousStatus,
        status: 'non_renewing',
        updated_at: updatedAt,
      };
    });
  } catch (error) {
    const expected = renewalQueueActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

/**
 * The renewal draft: a reviewable SUCCESSOR of the expiring term, not an empty header.
 * It starts the day after the expiring term ends and runs `renewal_term_months` (falling
 * back to the expiring term's own length); an evergreen source yields an open-ended draft
 * starting at its next review anchor. Every line of the source is cloned with its services,
 * configuration, typed rates, pools, prepaid-block overlay and unit-pricing state
 * (`cloneContractLineToContract`), so the draft bills what the source billed.
 *
 * `contract_pricing_schedules` are NOT copied: they are term-scoped step pricing the engine
 * still needs untouched on the source for the final old-term periods. The step in force at
 * the draft's start date is baked into the successor line's opening `custom_rate` instead.
 *
 * PO fields stay reset; the billing profile carries over.
 */
async function createRenewalDraftInTransaction(
  trx: any,
  tenant: string,
  params: {
    clientContractId: string;
    actorUserId: string | null;
    note: string | null;
    hasTemplateContractIdColumn: boolean;
    /** Replace: unlink a linked draft on both sides and create a fresh one. */
    replaceExisting: boolean;
  }
): Promise<RenewalDraftCreationResult> {
  const { clientContractId } = params;
  const db = tenantDb(trx, tenant);
  const sourceQuery = db.table('client_contracts as cc');
  db.tenantJoin(sourceQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id');

  const source = await sourceQuery
    .where({
      'cc.client_contract_id': clientContractId,
      'cc.is_active': true,
    })
    .select([
      'cc.client_contract_id',
      'cc.client_id',
      'cc.contract_id',
      'cc.start_date',
      'cc.end_date',
      'cc.status',
      'cc.created_draft_contract_id',
      ...(params.hasTemplateContractIdColumn ? ['cc.template_contract_id'] : []),
      'cc.renewal_mode',
      'cc.notice_period_days',
      'cc.renewal_term_months',
      'cc.use_tenant_renewal_defaults',
      'cc.billing_profile_id',
      'c.contract_name',
      'c.contract_description',
      'c.billing_frequency',
      'c.currency_code',
      'c.is_system_managed_default',
    ])
    .first();

  if (!source) {
    throw new Error('Renewal work item not found');
  }

  if ((source as any).is_system_managed_default === true) {
    throw new Error('Renewal draft can only be created for authorable contracts; system-managed default contracts are attribution-only');
  }

  const currentStatus = toRenewalWorkItemStatus((source as any).status);
  if (currentStatus !== 'pending' && currentStatus !== 'renewing' && currentStatus !== 'snoozed') {
    throw new Error(`Renewal draft can only be created for pending, renewing or snoozed work items (current: ${currentStatus})`);
  }

  const linkedDraftContractId =
    typeof (source as any).created_draft_contract_id === 'string' && (source as any).created_draft_contract_id.length > 0
      ? ((source as any).created_draft_contract_id as string)
      : null;
  if (linkedDraftContractId) {
    const existingDraft = await db.table('contracts')
      .where({
        contract_id: linkedDraftContractId,
        status: 'draft',
      })
      .first('contract_id');

    if (existingDraft && !params.replaceExisting) {
      // A linked draft the operator may already have re-dated and edited is handed back
      // as it is; only an explicit "Replace renewal draft" unlinks it (below).
      const existingDraftAssignment = await db.table('client_contracts')
        .where({
          contract_id: existingDraft.contract_id,
        })
        .first('client_contract_id');

      return {
        client_contract_id: clientContractId,
        created_draft_contract_id: existingDraft.contract_id,
        draft_client_contract_id: existingDraftAssignment?.client_contract_id ?? '',
        reused_existing_draft: true,
      };
    }

    if (existingDraft && params.replaceExisting) {
      // Unlink BOTH sides: the old draft becomes an ordinary draft contract that no
      // activation hook will ever fire for, so it can never complete this work item.
      await db.table('contracts')
        .where({ contract_id: existingDraft.contract_id })
        .update({ renewal_of_contract_id: null, updated_at: new Date().toISOString() });
    }
  }

  const sourceStartDate = toDateOnly((source as any).start_date);
  const sourceEndDate = toDateOnly((source as any).end_date);

  let draftStartDate: string | null = null;
  let draftEndDate: string | null = null;
  if (sourceEndDate && sourceStartDate) {
    const term = computeRenewalTermEndDate({
      currentStartDate: sourceStartDate,
      currentEndDate: sourceEndDate,
      renewalTermMonths: (source as any).renewal_term_months ?? null,
    });
    if (!term) {
      throw new Error('Renewal draft dates could not be computed from the expiring term');
    }
    draftStartDate = term.startDate;
    draftEndDate = term.endDate;
  } else if (sourceStartDate) {
    // Evergreen: the successor opens at the next review anchor and stays open-ended.
    draftStartDate = computeNextEvergreenReviewAnchorDate({ startDate: sourceStartDate }) ?? sourceStartDate;
    draftEndDate = null;
  } else {
    throw new Error('Renewal draft dates could not be computed from the expiring term');
  }

  const nowIso = new Date().toISOString();
  const draftContractId = randomUUID();
  const draftClientContractId = randomUUID();

  await db.table('contracts').insert({
    tenant,
    contract_id: draftContractId,
    contract_name: `${(source as any).contract_name ?? (source as any).contract_id} (Renewal Draft)`,
    contract_description: (source as any).contract_description ?? null,
    owner_client_id: (source as any).client_id,
    billing_frequency: (source as any).billing_frequency ?? 'monthly',
    currency_code: (source as any).currency_code ?? 'USD',
    is_active: false,
    status: 'draft',
    is_template: false,
    // Durable renewal marker (the source's created_draft_contract_id link is nulled on cycle change).
    renewal_of_contract_id: (source as any).contract_id,
    created_at: nowIso,
    updated_at: nowIso,
  });

  const clientContractInsert: Record<string, unknown> = {
    tenant,
    client_contract_id: draftClientContractId,
    client_id: (source as any).client_id,
    contract_id: draftContractId,
    // The successor picks up the day after the expiring term ends: no overlap, no gap.
    start_date: draftStartDate,
    end_date: draftEndDate,
    is_active: false,
    created_at: nowIso,
    updated_at: nowIso,
    po_required: false,
    po_number: null,
    po_amount: null,
    // A renewal keeps billing where the expiring term billed it.
    billing_profile_id: (source as any).billing_profile_id ?? null,
  };

  if (params.hasTemplateContractIdColumn) {
    clientContractInsert.template_contract_id = (source as any).template_contract_id ?? null;
  }
  clientContractInsert.renewal_mode = (source as any).renewal_mode ?? null;
  clientContractInsert.notice_period_days = (source as any).notice_period_days ?? null;
  clientContractInsert.renewal_term_months = (source as any).renewal_term_months ?? null;
  clientContractInsert.use_tenant_renewal_defaults = (source as any).use_tenant_renewal_defaults ?? true;

  await db.table('client_contracts').insert(clientContractInsert);

  await cloneContractLinesForRenewalDraft(trx, tenant, {
    sourceContractId: (source as any).contract_id,
    draftContractId,
    draftStartDate,
  });

  const sourceWorkItemUpdate: Record<string, unknown> = {
    updated_at: nowIso,
  };
  sourceWorkItemUpdate.created_draft_contract_id = draftContractId;

  await db.table('client_contracts')
    .where({
      client_contract_id: clientContractId,
    })
    .update(
      withActionTimestamp(
        withActionNote(
          withActionActor(
            withActionLabel(sourceWorkItemUpdate, params.replaceExisting ? 'replace_renewal_draft' : 'create_renewal_draft'),
            params.actorUserId
          ), params.note
        ), nowIso
      )
    );

  return {
    client_contract_id: clientContractId,
    created_draft_contract_id: draftContractId,
    draft_client_contract_id: draftClientContractId,
    start_date: draftStartDate,
    end_date: draftEndDate,
    reused_existing_draft: false,
  };
}

/**
 * Clone every line of the expiring contract onto the draft. The opening line rate is the
 * rate in force at the draft's start date: the pricing-schedule step that governs then
 * (baked in as `custom`, since schedules stay with the old term) and otherwise the source
 * line's own rate and provenance, verbatim.
 */
async function cloneContractLinesForRenewalDraft(
  trx: any,
  tenant: string,
  params: { sourceContractId: string; draftContractId: string; draftStartDate: string }
): Promise<void> {
  const db = tenantDb(trx, tenant);
  const sourceLines = await db.table('contract_lines')
    .where({ contract_id: params.sourceContractId })
    .orderBy('display_order', 'asc')
    .select('contract_line_id', 'display_order');
  if (sourceLines.length === 0) return;

  const schedules = await db.table('contract_pricing_schedules')
    .where({ contract_id: params.sourceContractId })
    .select('schedule_id', 'contract_id', 'contract_line_id', 'effective_date', 'end_date', 'custom_rate');

  const openingDay = {
    start: params.draftStartDate,
    end: new Date(new Date(`${params.draftStartDate}T00:00:00.000Z`).getTime() + 86400000)
      .toISOString()
      .slice(0, 10),
  };

  for (const line of sourceLines as Array<{ contract_line_id: string; display_order: number | null }>) {
    const activeSchedule = schedules.length > 0
      ? selectActivePricingSchedule(schedules as any[], line.contract_line_id, openingDay)
      : null;
    const scheduledRate =
      activeSchedule && activeSchedule.custom_rate !== null && activeSchedule.custom_rate !== undefined
        ? Number(activeSchedule.custom_rate)
        : null;

    await cloneContractLineToContract(trx, tenant, line.contract_line_id, params.draftContractId, {
      ...(scheduledRate !== null && Number.isFinite(scheduledRate)
        ? { customRate: scheduledRate, rateProvenance: 'custom' }
        : {}),
      displayOrder: line.display_order ?? 0,
      unitPricingEffectiveDate: params.draftStartDate,
    });
  }
}

export const createRenewalDraftForQueueItem = withAuth(async (
  user,
  { tenant },
  clientContractId: string,
  note?: string
): Promise<RenewalDraftCreationResult | ActionPermissionError> => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) return denied;

  if (typeof clientContractId !== 'string' || clientContractId.trim().length === 0) {
    throw new Error('Client contract id is required');
  }

  const { knex } = await createTenantKnex();
  const schema = knex.schema as any;
  const hasTemplateContractIdColumn = await (schema?.hasColumn?.('client_contracts', 'template_contract_id') ?? false);
  const actorUserId = resolveActorUserId(user);
  const normalizedNote = normalizeActionNote(note);

  return knex.transaction(async (trx) => createRenewalDraftInTransaction(trx, tenant, {
    clientContractId,
    actorUserId,
    note: normalizedNote,
    hasTemplateContractIdColumn,
    replaceExisting: false,
  }));
});

/**
 * Explicit replacement of a linked renewal draft (the queue's "Replace renewal draft"):
 * the linked draft is unlinked on both sides — it stays as an ordinary draft contract the
 * operator can keep or delete, and never completes this work item on activation — and a
 * fresh draft is created for the term now ending.
 */
export const replaceRenewalDraftForQueueItem = withAuth(async (
  user,
  { tenant },
  clientContractId: string,
  note?: string
): Promise<RenewalDraftCreationResult | ActionPermissionError> => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) return denied;

  if (typeof clientContractId !== 'string' || clientContractId.trim().length === 0) {
    throw new Error('Client contract id is required');
  }

  const { knex } = await createTenantKnex();
  const schema = knex.schema as any;
  const hasTemplateContractIdColumn = await (schema?.hasColumn?.('client_contracts', 'template_contract_id') ?? false);
  const actorUserId = resolveActorUserId(user);
  const normalizedNote = normalizeActionNote(note);

  return knex.transaction(async (trx) => createRenewalDraftInTransaction(trx, tenant, {
    clientContractId,
    actorUserId,
    note: normalizedNote,
    hasTemplateContractIdColumn,
    replaceExisting: true,
  }));
});

export const snoozeRenewalQueueItem = withAuth(async (
  user,
  { tenant },
  clientContractId: string,
  snoozedUntil: string,
  note?: string
): Promise<RenewalSnoozeResult | ActionPermissionError> => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) return denied;

  if (typeof clientContractId !== 'string' || clientContractId.trim().length === 0) {
    throw new Error('Client contract id is required');
  }
  if (typeof snoozedUntil !== 'string' || snoozedUntil.trim().length === 0) {
    throw new Error('Snooze target date is required');
  }

  const { knex } = await createTenantKnex();
  const actorUserId = resolveActorUserId(user);
  const normalizedNote = normalizeActionNote(note);

  const normalizedSnoozedUntil = snoozedUntil.trim().slice(0, 10);
  const parsedSnoozeDate = new Date(normalizedSnoozedUntil);
  if (Number.isNaN(parsedSnoozeDate.getTime())) {
    throw new Error('Snooze target date is invalid');
  }
  if (normalizedSnoozedUntil <= getTodayDateOnly()) {
    throw new Error('Snooze target date must be in the future');
  }

  return knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);
    const row = await db.table('client_contracts')
      .where({
        client_contract_id: clientContractId,
        is_active: true,
      })
      .select('client_contract_id', 'status')
      .first();

    if (!row) {
      throw new Error('Renewal work item not found');
    }

    const previousStatus = toRenewalWorkItemStatus((row as any).status);
    if (previousStatus === 'completed' || previousStatus === 'non_renewing') {
      throw new Error(`Cannot snooze renewal work item from status ${previousStatus}`);
    }

    const updatedAt = new Date().toISOString();
    await db.table('client_contracts')
      .where({
        client_contract_id: clientContractId,
      })
      .update(
        withActionTimestamp(
          withActionNote(
            withActionActor(
              withActionLabel({
                status: 'snoozed',
                snoozed_until: normalizedSnoozedUntil,
                updated_at: updatedAt,
              }, 'snooze'), actorUserId
            ), normalizedNote
          ), updatedAt
        )
      );

    return {
      client_contract_id: clientContractId,
      previous_status: previousStatus,
      status: 'snoozed',
      updated_at: updatedAt,
      snoozed_until: normalizedSnoozedUntil,
    };
  });
});

export const assignRenewalQueueItemOwner = withAuth(async (
  user,
  { tenant },
  clientContractId: string,
  assignedTo: string | null,
  note?: string
): Promise<RenewalAssignmentResult | ActionPermissionError> => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) return denied;

  if (typeof clientContractId !== 'string' || clientContractId.trim().length === 0) {
    throw new Error('Client contract id is required');
  }
  if (assignedTo !== null && typeof assignedTo !== 'string') {
    throw new Error('Assigned owner must be a user id string or null');
  }

  const { knex } = await createTenantKnex();
  const actorUserId = resolveActorUserId(user);
  const normalizedNote = normalizeActionNote(note);

  const normalizedAssignedTo = typeof assignedTo === 'string' && assignedTo.trim().length > 0
    ? assignedTo.trim()
    : null;

  return knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);
    if (normalizedAssignedTo) {
      const ownerInTenant = await db.table('users')
        .where({
          user_id: normalizedAssignedTo,
        })
        .first('user_id');
      if (!ownerInTenant) {
        const ownerInAnotherTenant = await db
          .unscoped('users', 'Reject cross-tenant owner identifiers in renewal queue assignment')
          .where({ user_id: normalizedAssignedTo })
          .whereNot({ tenant })
          .first('user_id');
        if (ownerInAnotherTenant) {
          throw new Error('Cross-tenant owner identifier is not allowed');
        }
        throw new Error('Assigned owner was not found in this tenant');
      }
    }

    const row = await db.table('client_contracts')
      .where({
        client_contract_id: clientContractId,
        is_active: true,
      })
      .select('client_contract_id', 'status')
      .first();

    if (!row) {
      throw new Error('Renewal work item not found');
    }

    const currentStatus = toRenewalWorkItemStatus((row as any).status);
    const updatedAt = new Date().toISOString();
    await db.table('client_contracts')
      .where({
        client_contract_id: clientContractId,
      })
      .update(
        withActionTimestamp(
          withActionNote(
            withActionActor(
              withActionLabel({
                assigned_to: normalizedAssignedTo,
                updated_at: updatedAt,
              }, 'assign_owner'), actorUserId
            ), normalizedNote
          ), updatedAt
        )
      );

    return {
      client_contract_id: clientContractId,
      status: currentStatus,
      assigned_to: normalizedAssignedTo,
      updated_at: updatedAt,
    };
  });
});

export const completeRenewalQueueItemForActivation = withAuth(async (
  user,
  { tenant },
  clientContractId: string,
  activatedContractId?: string,
  note?: string
): Promise<RenewalCompletionResult | ActionPermissionError> => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) return denied;

  if (typeof clientContractId !== 'string' || clientContractId.trim().length === 0) {
    throw new Error('Client contract id is required');
  }

  const { knex } = await createTenantKnex();
  const actorUserId = resolveActorUserId(user);
  const normalizedNote = normalizeActionNote(note);

  return knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);
    const sourceRow = await db.table('client_contracts')
      .where({
        client_contract_id: clientContractId,
        is_active: true,
      })
      .select([
        'client_contract_id',
        'status',
        'created_draft_contract_id',
      ])
      .first();

    if (!sourceRow) {
      throw new Error('Renewal work item not found');
    }

    // Activation is itself the renewal decision: it completes the item from any open
    // status (pending, renewing, snoozed, even non_renewing — the explicit activation is
    // the newer intent). The old `renewing`-only refusal is gone.
    const previousStatus = toRenewalWorkItemStatus((sourceRow as any).status);

    const resolvedActivatedContractId =
      typeof activatedContractId === 'string' && activatedContractId.trim().length > 0
        ? activatedContractId.trim()
        : (sourceRow as any).created_draft_contract_id;

    if (typeof resolvedActivatedContractId !== 'string' || resolvedActivatedContractId.length === 0) {
      throw new Error('Activated renewal contract id is required');
    }

    const crossTenantActivatedContract = await db
      .unscoped('contracts', 'Reject cross-tenant activated renewal contract identifiers')
      .where({
        contract_id: resolvedActivatedContractId,
      })
      .whereNot({
        tenant,
      })
      .first('contract_id');
    if (crossTenantActivatedContract) {
      throw new Error('Cross-tenant activated contract identifier is not allowed');
    }

    const activeRenewalContract = await db.table('contracts')
      .where({
        contract_id: resolvedActivatedContractId,
        status: 'active',
      })
      .first('contract_id');

    if (!activeRenewalContract) {
      throw new Error('Activated renewal contract was not found in active status');
    }

    // One shared completion for every activation path (see renewalActivationService):
    // Prepaid Block carry-over, truncation of an auto-extended source term, and the
    // work item itself.
    const completion = await completeRenewalActivation(trx, tenant, {
      activatedContractId: resolvedActivatedContractId,
      actorUserId,
      note: normalizedNote,
    });

    if (!completion.completed && completion.reason === 'no_successor_assignment') {
      throw new Error('Activated renewal contract has no active assignment yet; activate the assignment to complete the renewal');
    }
    if (!completion.completed && completion.reason !== 'already_completed') {
      throw new Error('Activated renewal contract is not linked to this renewal work item');
    }
    if (completion.source_client_contract_id && completion.source_client_contract_id !== clientContractId) {
      throw new Error('Activated renewal contract is not linked to this renewal work item');
    }

    return {
      client_contract_id: clientContractId,
      previous_status: previousStatus,
      status: 'completed',
      updated_at: new Date().toISOString(),
      activated_contract_id: resolvedActivatedContractId,
    };
  });
});

export const completeRenewalQueueItemForNonRenewal = withAuth(async (
  user,
  { tenant },
  clientContractId: string,
  note?: string
): Promise<RenewalQueueMutationResult | ActionPermissionError> => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) return denied;

  if (typeof clientContractId !== 'string' || clientContractId.trim().length === 0) {
    throw new Error('Client contract id is required');
  }

  const { knex } = await createTenantKnex();
  const actorUserId = resolveActorUserId(user);
  const normalizedNote = normalizeActionNote(note);

  return knex.transaction(async (trx) => {
    const db = tenantDb(trx, tenant);
    const sourceRow = await db.table('client_contracts')
      .where({
        client_contract_id: clientContractId,
        is_active: true,
      })
      .select('client_contract_id', 'status')
      .first();

    if (!sourceRow) {
      throw new Error('Renewal work item not found');
    }

    const previousStatus = toRenewalWorkItemStatus((sourceRow as any).status);
    if (previousStatus !== 'non_renewing') {
      throw new Error(`Only non_renewing work items can be completed after non-renewal finalization (current: ${previousStatus})`);
    }

    const updatedAt = new Date().toISOString();
    await db.table('client_contracts')
      .where({
        client_contract_id: clientContractId,
      })
      .update(
        withActionTimestamp(
          withActionNote(
            withActionActor(
              withActionLabel({
                status: 'completed',
                updated_at: updatedAt,
              }, 'complete_after_non_renewal'), actorUserId
            ), normalizedNote
          ), updatedAt
        )
      );

    return {
      client_contract_id: clientContractId,
      previous_status: previousStatus,
      status: 'completed',
      updated_at: updatedAt,
    };
  });
});

export const retryRenewalQueueTicketCreation = withAuth(async (
  user,
  { tenant },
  clientContractId: string
): Promise<RenewalTicketRetryResult | ActionPermissionError> => {
  const denied = await requireBillingUpdatePermission(user);
  if (denied) return denied;

  if (typeof clientContractId !== 'string' || clientContractId.trim().length === 0) {
    throw new Error('Client contract id is required');
  }

  const { knex } = await createTenantKnex();

  // withTransaction owns the frame so the after-commit ticket events flush.
  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    const defaultSelections: string[] = [
      'dbs.renewal_due_date_action_policy as tenant_renewal_due_date_action_policy',
      'dbs.renewal_ticket_board_id as tenant_renewal_ticket_board_id',
      'dbs.renewal_ticket_status_id as tenant_renewal_ticket_status_id',
      'dbs.renewal_ticket_priority as tenant_renewal_ticket_priority',
      'dbs.renewal_ticket_assignee_id as tenant_renewal_ticket_assignee_id',
    ];

    let rowQuery = db.table('client_contracts as cc')
      .where({
        'cc.client_contract_id': clientContractId,
        'cc.is_active': true,
        'c.status': 'active',
      })
      .select([
        'cc.*',
        'c.contract_name',
        'c.status as contract_status',
        'cl.client_name',
        ...defaultSelections,
      ]);

    db.tenantJoin(rowQuery, 'contracts as c', 'cc.contract_id', 'c.contract_id', { type: 'left' });
    db.tenantJoin(rowQuery, 'clients as cl', 'cc.client_id', 'cl.client_id', { type: 'left' });
    rowQuery = db.tenantJoin(rowQuery, 'default_billing_settings as dbs', 'cc.tenant', 'dbs.tenant', { type: 'left' });

    const sourceRow = await rowQuery.first();
    if (!sourceRow) {
      throw new Error('Renewal work item not found');
    }

    const existingTicketId = normalizeOptionalUuid((sourceRow as any).created_ticket_id);
    if (existingTicketId) {
      return {
        client_contract_id: clientContractId,
        created_ticket_id: existingTicketId,
        automation_error: null,
        retried: false,
      };
    }

    const normalized = normalizeClientContract(sourceRow as any) as unknown as Record<string, unknown>;
    const decisionDueDate = typeof normalized.decision_due_date === 'string' ? normalized.decision_due_date : null;
    if (!decisionDueDate || decisionDueDate > getTodayDateOnly()) {
      throw new Error('Manual retry is only available for due renewal cycles');
    }

    const useTenantRenewalDefaults = (sourceRow as any).use_tenant_renewal_defaults !== false;
    const tenantPolicy = resolveRenewalDueDateActionPolicy((sourceRow as any).tenant_renewal_due_date_action_policy);
    const contractPolicy = resolveOptionalRenewalDueDateActionPolicy((sourceRow as any).renewal_due_date_action_policy);
    const effectivePolicy = useTenantRenewalDefaults ? tenantPolicy : (contractPolicy ?? tenantPolicy);

    if (effectivePolicy !== 'create_ticket') {
      return {
        client_contract_id: clientContractId,
        created_ticket_id: null,
        automation_error: null,
        retried: false,
      };
    }

    const routing = resolveRenewalTicketRouting(sourceRow as Record<string, unknown>, useTenantRenewalDefaults);
    const { clientId, boardId, statusId, priorityId } = routing;

    if (!clientId || !boardId || !statusId || !priorityId) {
      const missingDefaultsError = 'Missing renewal ticket routing defaults for create_ticket policy';
      await db.table('client_contracts')
        .where({ client_contract_id: clientContractId })
        .update({ automation_error: missingDefaultsError, updated_at: new Date().toISOString() });
      return {
        client_contract_id: clientContractId,
        created_ticket_id: null,
        automation_error: missingDefaultsError,
        retried: false,
      };
    }

    const cycleKey = typeof normalized.renewal_cycle_key === 'string' && normalized.renewal_cycle_key.length > 0
      ? normalized.renewal_cycle_key
      : decisionDueDate;
    const idempotencyKey = buildRenewalTicketIdempotencyKey({
      tenantId: tenant,
      clientContractId,
      cycleKey,
    });
    const existingIdempotentTicket = await db.table('tickets')
      .whereRaw("(attributes::jsonb ->> 'idempotency_key') = ?", [idempotencyKey])
      .first('ticket_id');
    const idempotentTicketId = normalizeOptionalUuid(existingIdempotentTicket?.ticket_id);

    if (idempotentTicketId) {
      await db.table('client_contracts')
        .where({ client_contract_id: clientContractId })
        .update({
          created_ticket_id: idempotentTicketId,
          automation_error: null,
          updated_at: new Date().toISOString(),
        });
      return {
        client_contract_id: clientContractId,
        created_ticket_id: idempotentTicketId,
        automation_error: null,
        retried: true,
      };
    }

    try {
      const createdTicket = await createRenewalTicket(trx, tenant, {
        row: sourceRow as Record<string, unknown>,
        normalized,
        decisionDueDate,
        cycleKey,
        routing,
        actor: { type: 'user', userId: user.user_id },
        source: RENEWAL_TICKET_MANUAL_RETRY_SOURCE,
      });

      await db.table('client_contracts')
        .where({ client_contract_id: clientContractId })
        .update({
          created_ticket_id: createdTicket.ticketId,
          automation_error: null,
          updated_at: new Date().toISOString(),
        });

      return {
        client_contract_id: clientContractId,
        created_ticket_id: createdTicket.ticketId,
        automation_error: null,
        retried: true,
      };
    } catch (error) {
      console.error('Failed to retry renewal due date automation:', error);
      const errorMessage = 'Failed to create the renewal ticket. Please try again.';
      await db.table('client_contracts')
        .where({ client_contract_id: clientContractId })
        .update({
          automation_error: errorMessage,
          updated_at: new Date().toISOString(),
        });

      return {
        client_contract_id: clientContractId,
        created_ticket_id: null,
        automation_error: errorMessage,
        retried: true,
      };
    }
  });
});
