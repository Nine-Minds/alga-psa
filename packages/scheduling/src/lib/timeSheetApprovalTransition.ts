import { v4 as uuidv4 } from 'uuid';
import { withTransaction, tenantDb } from '@alga-psa/db';
import { assertHumanWorkOwner } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import type { Knex } from 'knex';
import { commercialEntriesOnly } from './timeApprovalScope';
import {
  isSoleTimeApprover,
  SOLE_APPROVER_AUDIT_METADATA,
  SOLE_APPROVER_SELF_APPROVAL_COMMENT,
  TIME_SHEET_APPROVE_PERMISSION,
  type TimeApprovalPermission,
} from './soleTimeApprover';

/**
 * The time-sheet lifecycle engine. Every native change to a sheet's approval state, and every
 * approver review of its entries, runs through `runTimeSheetTransition`: the tenant-scoped sheet
 * row and its entries are locked first, the actor is authorized against the operation's declared
 * policy, the current state is checked against the operation's rule, and the sheet, entries and
 * history are written in one transaction.
 */

export type TimeSheetLifecycleStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'CHANGES_REQUESTED';

export type TimeSheetLifecycleOperation =
  | 'submit'
  | 'approve'
  | 'requestChanges'
  | 'reverse'
  | 'approveEntries'
  | 'requestEntryChanges';

export type TimeSheetTransitionFailure = 'not_found' | 'wrong_state' | 'wrong_owner' | 'invoiced' | 'forbidden' | 'empty';

export class TimeSheetTransitionError extends Error {
  constructor(
    readonly reason: TimeSheetTransitionFailure,
    message: string,
    readonly operation?: TimeSheetLifecycleOperation,
    readonly currentState?: string,
  ) {
    super(message);
    this.name = 'TimeSheetTransitionError';
  }
}

/** @deprecated Reversal failures are ordinary transition failures; kept for existing imports. */
export const TimeSheetReversalError = TimeSheetTransitionError;
export type TimeSheetReversalFailure = TimeSheetTransitionFailure;

export type TimeSheetLifecyclePermission = 'submit' | 'approve' | 'reverse';
export type TimeSheetSubjectRule = 'actOnBehalf' | 'approveSubject';

/**
 * The principal performing a transition. REST and server actions resolve RBAC and delegation
 * differently, so each supplies its own adapter; which checks run is decided by the rule table.
 */
export interface TimeSheetLifecycleActor {
  userId: string;
  /** Set when a service principal acts on behalf of `userId`; approvals record it as `approved_via_principal_id`. */
  viaPrincipalUserId?: string | null;
  /**
   * The permission that makes someone an approver on this surface (default `time_sheet:approve`); the
   * sole-approver decision asks who else holds it.
   */
  approvalPermission?: TimeApprovalPermission;
  hasPermission(permission: TimeSheetLifecyclePermission, trx: Knex.Transaction): Promise<boolean>;
  /**
   * `allowSelfApproval` is decided by the engine inside the locked transition (see `isSoleTimeApprover`) and
   * is true only when the actor owns the time and no other active approver could approve it.
   */
  assertSubject(
    rule: TimeSheetSubjectRule,
    subjectUserId: string,
    trx: Knex.Transaction,
    options?: { allowSelfApproval?: boolean },
  ): Promise<void>;
}

type SheetRow = Record<string, any>;

interface TransitionContext {
  sheet: SheetRow;
  actorId: string;
  now: Date;
  reason?: string;
}

interface TransitionRule {
  /** Sheet states the operation may start from. */
  from: readonly TimeSheetLifecycleStatus[];
  permission: TimeSheetLifecyclePermission;
  subject: TimeSheetSubjectRule;
  /** Approvals must be recorded against a human approver. */
  humanApprover?: boolean;
  /** The sole active approver may approve their own time (audited); everyone else stays blocked. */
  soleApproverMaySelfApprove?: boolean;
  /** Refuse when the sheet has no entries. */
  requireEntries?: boolean;
  /** Refuse when the transition would reopen or resubmit invoiced time. */
  refuseInvoicedSheet?: boolean;
  /** Whole-sheet rewrite or allowed source states for selected entries. */
  entries: 'all' | { from: readonly TimeSheetLifecycleStatus[] };
  /**
   * Operational (seat-technician) time is never approved, so the operation neither moves it
   * nor counts it (S28 / F068). Submission still covers every entry.
   */
  commercialOnly?: boolean;
  entryStatus: TimeSheetLifecycleStatus;
  /** Sheet columns to write, or null to leave the sheet row unchanged. */
  sheetPatch(ctx: TransitionContext): Record<string, unknown> | null;
  /** Approver-authored history is flagged as such. */
  approverHistory: boolean;
  /** Sheet column that records the service principal an approval was made through. */
  viaPrincipalColumn?: string;
  /** History the operation always records, whatever the caller supplies. */
  requiredHistory?(ctx: TransitionContext): string;
  wrongStateMessage(timeSheetId: string, current: string): string;
}

const reopenPatch = (): Record<string, unknown> => ({
  approval_status: 'CHANGES_REQUESTED',
  approved_at: null,
  approved_by: null,
});

const TRANSITIONS: Record<TimeSheetLifecycleOperation, TransitionRule> = {
  submit: {
    from: ['DRAFT', 'CHANGES_REQUESTED'],
    permission: 'submit',
    subject: 'actOnBehalf',
    requireEntries: true,
    refuseInvoicedSheet: true,
    entries: 'all',
    entryStatus: 'SUBMITTED',
    sheetPatch: ({ now }) => ({ approval_status: 'SUBMITTED', submitted_at: now }),
    approverHistory: false,
    wrongStateMessage: (_id, current) =>
      `Time sheet cannot be submitted from its current state (current state: ${current})`,
  },
  approve: {
    from: ['SUBMITTED'],
    permission: 'approve',
    subject: 'approveSubject',
    humanApprover: true,
    soleApproverMaySelfApprove: true,
    viaPrincipalColumn: 'approved_via_principal_id',
    entries: 'all',
    commercialOnly: true,
    entryStatus: 'APPROVED',
    sheetPatch: ({ now, actorId }) => ({ approval_status: 'APPROVED', approved_at: now, approved_by: actorId }),
    approverHistory: true,
    wrongStateMessage: (id, current) =>
      `Time sheet ${id} is not in a submitted state (current state: ${current})`,
  },
  requestChanges: {
    from: ['SUBMITTED'],
    permission: 'approve',
    subject: 'approveSubject',
    refuseInvoicedSheet: true,
    entries: 'all',
    entryStatus: 'CHANGES_REQUESTED',
    sheetPatch: reopenPatch,
    approverHistory: true,
    wrongStateMessage: (_id, current) =>
      `Changes can only be requested on a submitted time sheet (current state: ${current})`,
  },
  reverse: {
    from: ['APPROVED'],
    permission: 'reverse',
    subject: 'actOnBehalf',
    refuseInvoicedSheet: true,
    entries: 'all',
    commercialOnly: true,
    entryStatus: 'CHANGES_REQUESTED',
    sheetPatch: ({ now, actorId, reason }) => ({
      ...reopenPatch(),
      reversal_reason: reason,
      reversed_at: now,
      reversed_by: actorId,
    }),
    approverHistory: true,
    requiredHistory: ({ reason }) => `Approval reversed: ${reason}`,
    wrongStateMessage: () => 'Time sheet is not in an approved state',
  },
  approveEntries: {
    from: ['SUBMITTED', 'CHANGES_REQUESTED'],
    permission: 'approve',
    subject: 'approveSubject',
    humanApprover: true,
    soleApproverMaySelfApprove: true,
    entries: { from: ['SUBMITTED'] },
    entryStatus: 'APPROVED',
    sheetPatch: () => null,
    approverHistory: true,
    wrongStateMessage: (_id, current) =>
      `Time entries can only be reviewed on a submitted time sheet (current state: ${current})`,
  },
  requestEntryChanges: {
    from: ['SUBMITTED', 'CHANGES_REQUESTED'],
    permission: 'approve',
    subject: 'approveSubject',
    refuseInvoicedSheet: true,
    entries: { from: ['SUBMITTED'] },
    entryStatus: 'CHANGES_REQUESTED',
    // The first entry sent back returns the submitted sheet to its owner.
    sheetPatch: ({ sheet }) => (sheet.approval_status === 'SUBMITTED' ? reopenPatch() : null),
    approverHistory: true,
    wrongStateMessage: (_id, current) =>
      `Time entries can only be reviewed on a submitted time sheet (current state: ${current})`,
  },
};

const PERMISSION_DENIED: Record<TimeSheetLifecycleOperation, string> = {
  submit: 'Permission denied: Cannot submit timesheets',
  approve: 'Permission denied: Cannot approve timesheets',
  requestChanges: 'Permission denied: Cannot request changes for timesheets',
  reverse: 'Permission denied: Cannot reverse timesheet approvals',
  approveEntries: 'Permission denied: Cannot update time entry approval status',
  requestEntryChanges: 'Permission denied: Cannot update time entry approval status',
};

export interface TimeSheetTransitionResult {
  timeSheetId: string | null;
  employeeId: string;
  previousStatus: TimeSheetLifecycleStatus;
  sheet: SheetRow;
  entryCount: number | string;
  totalHours: number | string | null;
}

export async function runTimeSheetTransition(input: {
  /** A connection or an enclosing transaction; an enclosing transaction is reused. */
  knex: Knex | Knex.Transaction;
  tenant: string;
  /**
   * The sheet to transition. `null` reviews entries that belong to no sheet (entry operations only): there is
   * no sheet to lock, move or annotate, so the entries themselves are locked, authorized and moved.
   */
  timeSheetId: string | null;
  operation: TimeSheetLifecycleOperation;
  actor: TimeSheetLifecycleActor;
  /** History comment written with the transition. */
  comment?: string;
  /** Reversal reason (reverse only). */
  reason?: string;
  /** Entries under review (entry operations only; required when `timeSheetId` is null). */
  entryIds?: string[];
  /**
   * Entry operations: authorize each targeted entry (its work item, bundle rules) after the sheet
   * and entries are locked and before any write. Throw to refuse.
   */
  authorizeEntry?: (
    trx: Knex.Transaction,
    entry: { entry_id: string; user_id: string; work_item_type?: string | null; work_item_id?: string | null },
    options: { allowSelfApproval: boolean },
  ) => Promise<void>;
  /** Structured submission / approval history row (`time_sheet_notes`), written in the same transaction. */
  note?: {
    kind: 'submission' | 'approval' | 'request_changes' | 'reverse_approval';
    note: string | null;
    detail?: string | null;
  };
}): Promise<TimeSheetTransitionResult> {
  const { knex, tenant, timeSheetId, operation, actor, comment, reason } = input;
  const rule = TRANSITIONS[operation];
  let result!: TimeSheetTransitionResult;

  await withTransaction(knex as Knex, async (trx) => {
    const scopedDb = tenantDb(trx, tenant);
    // Lock order shared with entry writes and invoicing: sheet first, then entries.
    const sheetless = timeSheetId === null;
    if (sheetless && (rule.entries === 'all' || !input.entryIds?.length)) {
      throw new TimeSheetTransitionError('not_found', 'Time entry not found', operation);
    }
    const sheetRow = sheetless ? null : await scopedDb.table('time_sheets').where({ id: timeSheetId }).forUpdate().first();
    if (!sheetless && !sheetRow) throw new TimeSheetTransitionError('not_found', 'Time sheet not found', operation);
    const entries = () => (sheetless
      ? scopedDb.table('time_entries').whereNull('time_sheet_id').whereIn('entry_id', input.entryIds!)
      : scopedDb.table('time_entries').where({ time_sheet_id: timeSheetId }));
    const lockedEntries: Array<{
      entry_id: string;
      user_id: string;
      approval_status: TimeSheetLifecycleStatus;
      invoiced: boolean;
      billing_mode?: string | null;
      work_item_type?: string | null;
      work_item_id?: string | null;
    }> = await entries().forUpdate().select(
      'entry_id', 'user_id', 'approval_status', 'invoiced', 'billing_mode', 'work_item_type', 'work_item_id',
    );

    // A sheetless review has no sheet row: the entries' owner and state stand in for the sheet's.
    if (sheetless && lockedEntries.length === 0) {
      throw new TimeSheetTransitionError('not_found', 'Time entry not found', operation);
    }
    const sheet: SheetRow = sheetRow ?? { user_id: lockedEntries[0].user_id, approval_status: lockedEntries[0].approval_status };

    // The approver is the caller, so naming a non-human principal discloses nothing; it is refused
    // with its own typed error ahead of the permission and subject checks.
    if (rule.humanApprover) {
      await assertHumanWorkOwner(trx, tenant, actor.userId, 'approved_by');
    }
    if (!await actor.hasPermission(rule.permission, trx)) {
      throw new TimeSheetTransitionError('forbidden', PERMISSION_DENIED[operation], operation);
    }
    // Decided here, under the sheet and entry locks, so it cannot go stale before the write below.
    const allowSelfApproval = rule.soleApproverMaySelfApprove === true
      && sheet.user_id === actor.userId
      && await isSoleTimeApprover(trx, tenant, sheet.user_id, actor.approvalPermission ?? TIME_SHEET_APPROVE_PERMISSION);
    await actor.assertSubject(rule.subject, sheet.user_id, trx, { allowSelfApproval });

    const current = sheet.approval_status as TimeSheetLifecycleStatus;
    if (!sheetless && !rule.from.includes(current)) {
      throw new TimeSheetTransitionError('wrong_state', rule.wrongStateMessage(timeSheetId ?? '', current), operation, current);
    }

    if (lockedEntries.some((entry) => entry.user_id !== sheet.user_id)) {
      throw new TimeSheetTransitionError('wrong_owner', 'Time entry user does not match time sheet owner', operation, current);
    }

    const entryRule = rule.entries;
    let targetIds: string[];
    if (entryRule === 'all') {
      targetIds = lockedEntries
        .filter((entry) => !rule.commercialOnly || entry.billing_mode !== 'operational')
        .map((entry) => entry.entry_id);
    } else {
      const selected = new Set(input.entryIds);
      const targets = lockedEntries.filter((entry) => selected.has(entry.entry_id));
      if (selected.size === 0 || targets.length !== selected.size) {
        throw new TimeSheetTransitionError('not_found', 'Time entry not found', operation, current);
      }
      const invalid = targets.find((entry) => !entryRule.from.includes(entry.approval_status));
      if (invalid) {
        throw new TimeSheetTransitionError(
          'wrong_state',
          `Time entry ${invalid.entry_id} cannot be reviewed from its current state (current state: ${invalid.approval_status})`,
          operation,
          invalid.approval_status,
        );
      }
      targetIds = targets.map((entry) => entry.entry_id);
      if (targets.some((entry) => entry.billing_mode === 'operational')) {
        throw new TimeSheetTransitionError('wrong_state', 'Operational time entries are not part of approval', operation, current);
      }
      for (const target of targets) await input.authorizeEntry?.(trx, target, { allowSelfApproval });
      const selectedLinked = await scopedDb.table('invoice_time_entries').whereIn('entry_id', targetIds).first('entry_id');
      if (targets.some((entry) => entry.invoiced) || selectedLinked) {
        throw new TimeSheetTransitionError('invoiced', 'This time entry has already been invoiced and cannot be modified.', operation, current);
      }
    }

    if (rule.requireEntries && lockedEntries.length === 0) {
      throw new TimeSheetTransitionError('empty', 'Cannot submit time sheet without time entries', operation, current);
    }
    if (rule.refuseInvoicedSheet) {
      const sheetEntryIds = lockedEntries.map((entry) => entry.entry_id);
      const linked = sheetEntryIds.length
        ? await scopedDb.table('invoice_time_entries').whereIn('entry_id', sheetEntryIds).first('entry_id')
        : undefined;
      if (lockedEntries.some((entry) => entry.invoiced) || linked) {
        throw new TimeSheetTransitionError('invoiced', 'This time sheet contains invoiced time and cannot be reopened.', operation, current);
      }
    }

    const now = new Date();
    const basePatch = rule.sheetPatch({ sheet, actorId: actor.userId, now, reason });
    const patch = basePatch && rule.viaPrincipalColumn && actor.viaPrincipalUserId
      ? { ...basePatch, [rule.viaPrincipalColumn]: actor.viaPrincipalUserId }
      : basePatch;
    let updatedSheet: SheetRow = sheet;
    if (patch && !sheetless) {
      [updatedSheet] = await scopedDb.table('time_sheets').where({ id: timeSheetId }).update(patch).returning('*');
    }
    if (targetIds.length) {
      await entries().whereIn('entry_id', targetIds).update({
        approval_status: rule.entryStatus,
        updated_at: now,
        ...(entryRule !== 'all'
          ? {
            updated_by: actor.userId,
            ...(actor.viaPrincipalUserId ? { updated_via_principal_id: actor.viaPrincipalUserId } : {}),
          }
          : {}),
      });
    }
    if (input.note && !sheetless) {
      await scopedDb.table('time_sheet_notes').insert({
        tenant,
        time_sheet_id: timeSheetId,
        kind: input.note.kind,
        note: input.note.note,
        detail: input.note.detail ?? null,
        created_by: actor.userId,
        created_at: now,
      });
    }
    const history = rule.requiredHistory?.({ sheet, actorId: actor.userId, now, reason }) ?? comment;
    if (history && !sheetless) {
      await scopedDb.table('time_sheet_comments').insert({
        comment_id: uuidv4(),
        time_sheet_id: timeSheetId,
        user_id: actor.userId,
        comment: history,
        created_at: trx.fn.now(),
        is_approver: rule.approverHistory,
        tenant,
      });
    }

    // Every self-approval is audited in audit_logs (same store and metadata shape as the quote precedent):
    // one row per approved entry when sheetless, otherwise one on the sheet. A sheet also gets the visible comment.
    if (allowSelfApproval) {
      const auditedIds = sheetless ? targetIds : [timeSheetId as string];
      for (const recordId of auditedIds) {
        await scopedDb.table('audit_logs').insert({
          audit_id: uuidv4(),
          tenant,
          // Written out here, not held in a variable, so the audit-policy scanner can read both tables.
          table_name: sheetless ? 'time_entries' : 'time_sheets',
          operation: 'time_self_approval',
          record_id: recordId,
          user_id: actor.userId,
          changed_data: JSON.stringify({ operation, ...SOLE_APPROVER_AUDIT_METADATA }),
          details: JSON.stringify({ ...SOLE_APPROVER_AUDIT_METADATA, comment: SOLE_APPROVER_SELF_APPROVAL_COMMENT }),
          timestamp: trx.fn.now(),
        });
      }
    }
    if (allowSelfApproval && !sheetless) {
      await scopedDb.table('time_sheet_comments').insert({
        comment_id: uuidv4(),
        time_sheet_id: timeSheetId,
        user_id: actor.userId,
        comment: SOLE_APPROVER_SELF_APPROVAL_COMMENT,
        created_at: trx.fn.now(),
        is_approver: true,
        tenant,
      });
    }

    const totalsQuery = entries();
    if (rule.commercialOnly) commercialEntriesOnly(totalsQuery);
    const totals = await totalsQuery
      .select(trx.raw('COUNT(*) as entry_count'), trx.raw('SUM(billable_duration) / 60 as total_hours'))
      .first();
    result = {
      timeSheetId,
      employeeId: sheet.user_id,
      previousStatus: current,
      sheet: updatedSheet,
      entryCount: totals?.entry_count ?? 0,
      totalHours: totals?.total_hours ?? 0,
    };
  });

  return result;
}

export interface TimeSheetApprovalResult {
  timeSheetId: string;
  employeeId: string;
  entryCount: number | string;
  totalHours: number | string | null;
}

/** Approve a submitted sheet through the lifecycle engine. */
export async function approveSubmittedTimeSheet(input: {
  knex: Knex | Knex.Transaction;
  tenant: string;
  timeSheetId: string;
  actor: TimeSheetLifecycleActor;
  comment?: string;
}): Promise<TimeSheetApprovalResult> {
  const { employeeId, entryCount, totalHours } = await runTimeSheetTransition({ ...input, operation: 'approve' });
  return { timeSheetId: input.timeSheetId, employeeId, entryCount, totalHours };
}

/** Reopen an approved, uninvoiced sheet through the lifecycle engine. */
export async function reverseApprovedTimeSheet(input: {
  knex: Knex | Knex.Transaction;
  tenant: string;
  timeSheetId: string;
  actor: TimeSheetLifecycleActor;
  reason: string;
}): Promise<void> {
  await runTimeSheetTransition({ ...input, operation: 'reverse' });
}
