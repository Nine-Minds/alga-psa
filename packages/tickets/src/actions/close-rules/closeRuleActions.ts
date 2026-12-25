'use server'

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { isMspPrincipalUserType } from '@alga-psa/types';
import { Knex } from 'knex';
import {
  CLOSE_RULE_REQUIRED_FIELDS,
  evaluateTicketCloseRules,
  pickCloseRulePendingFields,
  type CloseRuleFailure,
  type CloseRuleRequiredField,
} from '../../lib/validateTicketClosure';
import { boardActionErrorFrom, type BoardActionError } from '../board-actions/boardActionErrors';
import { authorizeTicketRecordAccessConcealed } from '../../lib/ticketRecordAuthorization';

/**
 * Per-board close rule configuration (validation gates) and auto-close rules.
 * See docs/plans/2026-06-10-ticket-close-rules/PRD.md §5.1 / §5.3.
 */

export interface IBoardCloseRules {
  board_id: string;
  require_resolution_comment: boolean;
  require_time_entry: boolean;
  require_checklist_complete: boolean;
  require_no_open_children: boolean;
  required_fields: CloseRuleRequiredField[];
  is_enabled: boolean;
}

export interface BoardCloseRulesInput {
  require_resolution_comment?: boolean;
  require_time_entry?: boolean;
  require_checklist_complete?: boolean;
  require_no_open_children?: boolean;
  required_fields?: string[];
  is_enabled?: boolean;
}

export interface IBoardAutoCloseRule {
  rule_id: string;
  board_id: string;
  trigger_status_id: string;
  inactivity_days: number;
  warning_days_before: number | null;
  close_to_status_id: string;
  is_enabled: boolean;
  suppress_contact_notifications: boolean;
  suppress_internal_notifications: boolean;
}

export interface BoardAutoCloseRuleInput {
  trigger_status_id: string;
  inactivity_days: number;
  warning_days_before?: number | null;
  close_to_status_id: string;
  is_enabled?: boolean;
  suppress_contact_notifications?: boolean;
  suppress_internal_notifications?: boolean;
}

const DEFAULT_CLOSE_RULES: Omit<IBoardCloseRules, 'board_id'> = {
  require_resolution_comment: false,
  require_time_entry: false,
  require_checklist_complete: false,
  require_no_open_children: false,
  required_fields: [],
  is_enabled: true,
};

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

function parseRequiredFields(value: unknown): CloseRuleRequiredField[] {
  const raw = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(raw)) return [];
  return raw.filter((f): f is CloseRuleRequiredField =>
    (CLOSE_RULE_REQUIRED_FIELDS as readonly string[]).includes(f)
  );
}

function validateRequiredFields(fields: string[]): CloseRuleRequiredField[] {
  const invalid = fields.filter(
    (f) => !(CLOSE_RULE_REQUIRED_FIELDS as readonly string[]).includes(f)
  );
  if (invalid.length > 0) {
    throw new Error(
      `Invalid required fields: ${invalid.join(', ')}. Allowed: ${CLOSE_RULE_REQUIRED_FIELDS.join(', ')}`
    );
  }
  return fields as CloseRuleRequiredField[];
}

async function requireTicketPolicyAdmin(
  user: { user_type?: string },
  action: 'create' | 'read' | 'update' | 'delete'
): Promise<void> {
  if (!isMspPrincipalUserType(user.user_type)) {
    throw new Error('Permission denied: Ticket policy settings are available to internal users only');
  }
  if (!await hasPermission(user as any, 'ticket_settings', action)) {
    throw new Error(`Permission denied: Cannot ${action} ticket policy settings`);
  }
}

function ticketNotFoundResult(): TicketClosureCheckResult {
  return {
    wouldClose: true,
    allowed: false,
    failures: [
      {
        rule: 'required_fields',
        message: 'Ticket not found. It may have been deleted. Please refresh and try again.',
      },
    ],
    canOverride: false,
  };
}

export const getBoardCloseRules = withAuth(
  async (_user, { tenant }, boardId: string): Promise<IBoardCloseRules> => {
    await requireTicketPolicyAdmin(_user, 'read');
    const { knex: db } = await createTenantKnex();
    const row = await tenantScopedTable(db, 'board_close_rules', tenant)
      .where({ board_id: boardId })
      .first();

    if (!row) {
      return { board_id: boardId, ...DEFAULT_CLOSE_RULES };
    }

    return {
      board_id: row.board_id,
      require_resolution_comment: row.require_resolution_comment,
      require_time_entry: row.require_time_entry,
      require_checklist_complete: row.require_checklist_complete,
      require_no_open_children: row.require_no_open_children,
      required_fields: parseRequiredFields(row.required_fields),
      is_enabled: row.is_enabled,
    };
  }
);

export const upsertBoardCloseRules = withAuth(
  async (user, { tenant }, boardId: string, input: BoardCloseRulesInput): Promise<IBoardCloseRules | BoardActionError> => {
    try {
      await requireTicketPolicyAdmin(user, 'update');

      const requiredFields = validateRequiredFields(input.required_fields ?? []);
      const { knex: db } = await createTenantKnex();

      return await withTransaction(db, async (trx: Knex.Transaction) => {
        const board = await tenantScopedTable(trx, 'boards', tenant).where({ board_id: boardId }).first();
        if (!board) {
          throw new Error('Board not found');
        }

        const values = {
          require_resolution_comment: input.require_resolution_comment ?? false,
          require_time_entry: input.require_time_entry ?? false,
          require_checklist_complete: input.require_checklist_complete ?? false,
          require_no_open_children: input.require_no_open_children ?? false,
          required_fields: JSON.stringify(requiredFields),
          is_enabled: input.is_enabled ?? true,
          // Citus rejects STABLE functions (trx.fn.now() → CURRENT_TIMESTAMP) inside
          // ON CONFLICT DO UPDATE SET on distributed tables — must pass a literal.
          updated_at: new Date().toISOString(),
        };

        const [row] = await tenantScopedTable(trx, 'board_close_rules', tenant)
          .insert({ tenant, board_id: boardId, ...values })
          .onConflict(['tenant', 'board_id'])
          .merge(values)
          .returning('*');

        return {
          board_id: row.board_id,
          require_resolution_comment: row.require_resolution_comment,
          require_time_entry: row.require_time_entry,
          require_checklist_complete: row.require_checklist_complete,
          require_no_open_children: row.require_no_open_children,
          required_fields: parseRequiredFields(row.required_fields),
          is_enabled: row.is_enabled,
        };
      });
    } catch (error) {
      const expected = boardActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

async function validateAutoCloseRule(
  trx: Knex.Transaction,
  tenant: string,
  boardId: string,
  input: BoardAutoCloseRuleInput,
  excludeRuleId?: string
): Promise<void> {
  if (!Number.isInteger(input.inactivity_days) || input.inactivity_days < 1) {
    throw new Error('Inactivity days must be a positive whole number');
  }

  if (input.suppress_internal_notifications && !input.suppress_contact_notifications) {
    throw new Error('suppress_internal_notifications requires suppress_contact_notifications');
  }

  const warning = input.warning_days_before ?? null;
  if (warning !== null) {
    if (!Number.isInteger(warning) || warning < 1 || warning >= input.inactivity_days) {
      throw new Error('Warning lead time must be a positive whole number smaller than the inactivity days');
    }
  }

  const [triggerStatus, closeStatus] = await Promise.all([
    tenantScopedTable(trx, 'statuses', tenant)
      .where({ status_id: input.trigger_status_id, board_id: boardId })
      .first(),
    tenantScopedTable(trx, 'statuses', tenant)
      .where({ status_id: input.close_to_status_id, board_id: boardId })
      .first(),
  ]);

  if (!triggerStatus) {
    throw new Error('Trigger status not found on this board');
  }
  if (triggerStatus.is_closed) {
    throw new Error('Trigger status must be an open status — closed tickets cannot age toward auto-close');
  }
  if (!closeStatus) {
    throw new Error('Target status not found on this board');
  }
  if (!closeStatus.is_closed) {
    throw new Error('Target status must be a closed status');
  }

  const duplicate = await tenantScopedTable(trx, 'board_auto_close_rules', tenant)
    .where({ board_id: boardId, trigger_status_id: input.trigger_status_id })
    .modify((qb) => {
      if (excludeRuleId) qb.whereNot('rule_id', excludeRuleId);
    })
    .first();
  if (duplicate) {
    throw new Error('An auto-close rule for this status already exists on this board');
  }
}

export const getBoardAutoCloseRules = withAuth(
  async (_user, { tenant }, boardId: string): Promise<IBoardAutoCloseRule[]> => {
    await requireTicketPolicyAdmin(_user, 'read');
    const { knex: db } = await createTenantKnex();
    return tenantScopedTable(db, 'board_auto_close_rules', tenant)
      .where({ board_id: boardId })
      .orderBy('created_at', 'asc')
      .select(
        'rule_id',
        'board_id',
        'trigger_status_id',
        'inactivity_days',
        'warning_days_before',
        'close_to_status_id',
        'is_enabled',
        'suppress_contact_notifications',
        'suppress_internal_notifications'
      );
  }
);

export const createBoardAutoCloseRule = withAuth(
  async (user, { tenant }, boardId: string, input: BoardAutoCloseRuleInput): Promise<IBoardAutoCloseRule | BoardActionError> => {
    try {
      await requireTicketPolicyAdmin(user, 'create');

      const { knex: db } = await createTenantKnex();
      return await withTransaction(db, async (trx: Knex.Transaction) => {
        const board = await tenantScopedTable(trx, 'boards', tenant).where({ board_id: boardId }).first();
        if (!board) {
          throw new Error('Board not found');
        }

        await validateAutoCloseRule(trx, tenant, boardId, input);

        const [row] = await tenantScopedTable(trx, 'board_auto_close_rules', tenant)
          .insert({
            tenant,
            board_id: boardId,
            trigger_status_id: input.trigger_status_id,
            inactivity_days: input.inactivity_days,
            warning_days_before: input.warning_days_before ?? null,
            close_to_status_id: input.close_to_status_id,
            is_enabled: input.is_enabled ?? true,
            suppress_contact_notifications: input.suppress_contact_notifications ?? false,
            suppress_internal_notifications: input.suppress_internal_notifications ?? false,
          })
          .returning('*');
        return row;
      });
    } catch (error) {
      const expected = boardActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

export const updateBoardAutoCloseRule = withAuth(
  async (user, { tenant }, ruleId: string, input: BoardAutoCloseRuleInput): Promise<IBoardAutoCloseRule | BoardActionError> => {
    try {
      await requireTicketPolicyAdmin(user, 'update');

      const { knex: db } = await createTenantKnex();
      return await withTransaction(db, async (trx: Knex.Transaction) => {
        const existing = await tenantScopedTable(trx, 'board_auto_close_rules', tenant)
          .where({ rule_id: ruleId })
          .first();
        if (!existing) {
          throw new Error('Auto-close rule not found');
        }

        // Validate the values that will actually be persisted: a partial input
        // merged with the existing row can violate internal ⇒ contact even when
        // the raw input alone looks fine (and vice versa).
        const suppressContactNotifications =
          input.suppress_contact_notifications ?? existing.suppress_contact_notifications ?? false;
        const suppressInternalNotifications =
          input.suppress_internal_notifications ?? existing.suppress_internal_notifications ?? false;

        await validateAutoCloseRule(
          trx,
          tenant,
          existing.board_id,
          {
            ...input,
            suppress_contact_notifications: suppressContactNotifications,
            suppress_internal_notifications: suppressInternalNotifications,
          },
          ruleId
        );

        const [row] = await tenantScopedTable(trx, 'board_auto_close_rules', tenant)
          .where({ rule_id: ruleId })
          .update({
            trigger_status_id: input.trigger_status_id,
            inactivity_days: input.inactivity_days,
            warning_days_before: input.warning_days_before ?? null,
            close_to_status_id: input.close_to_status_id,
            is_enabled: input.is_enabled ?? existing.is_enabled,
            suppress_contact_notifications: suppressContactNotifications,
            suppress_internal_notifications: suppressInternalNotifications,
            updated_at: trx.fn.now(),
          })
          .returning('*');
        return row;
      });
    } catch (error) {
      const expected = boardActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

export const deleteBoardAutoCloseRule = withAuth(
  async (user, { tenant }, ruleId: string): Promise<void | BoardActionError> => {
    try {
      await requireTicketPolicyAdmin(user, 'delete');

      const { knex: db } = await createTenantKnex();
      const deleted = await tenantScopedTable(db, 'board_auto_close_rules', tenant).where({ rule_id: ruleId }).del();
      if (!deleted) {
        throw new Error('Auto-close rule not found');
      }
    } catch (error) {
      const expected = boardActionErrorFrom(error);
      if (expected) {
        return expected;
      }
      throw error;
    }
  }
);

export interface TicketClosureCheckResult {
  /** Whether the target status would actually close the ticket. */
  wouldClose: boolean;
  allowed: boolean;
  failures: CloseRuleFailure[];
  /** Whether the current user may use "Close anyway" (ticket:close_override). */
  canOverride: boolean;
}

/**
 * Non-throwing pre-close check used by the UI before submitting a status
 * change to a closed status. The write paths still enforce the rules — this
 * exists so the blocked-close dialog gets structured failures instead of a
 * serialized error message.
 *
 * pendingChanges carries the unsaved required-field values from the same batch
 * (a Save Changes that sets the category and the closing status at once), so
 * the check sees what the write will persist instead of the stale row.
 *
 * `pendingSubmit.resolutionComment` says the same submit writes the resolution the
 * require_resolution_comment gate asks for: the comment and the close commit together, so the row
 * the gate looks for does not exist yet and the check must not report a failure the write will not
 * hit (the write path re-evaluates the gate after inserting that comment).
 * `pendingSubmit.timeEntry` is the same promise for the require_time_entry gate.
 */
export const checkTicketClosure = withAuth(
  async (
    user,
    { tenant },
    ticketId: string,
    targetStatusId: string,
    pendingChanges?: Record<string, unknown> | null,
    pendingSubmit?: { resolutionComment?: boolean; timeEntry?: boolean } | null
  ): Promise<TicketClosureCheckResult> => {
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
      if (!await hasPermission(user, 'ticket', 'read', trx)) {
        throw new Error('Permission denied: Cannot read tickets');
      }

      try {
        await authorizeTicketRecordAccessConcealed({
          trx,
          tenant,
          user,
          ticketId,
          action: 'read',
        });
      } catch (error) {
        if (error instanceof Error && ['Ticket not found', 'Permission denied: Cannot access ticket'].includes(error.message)) {
          return ticketNotFoundResult();
        }
        throw error;
      }

      const ticket = await tenantScopedTable(trx, 'tickets', tenant)
        .where({ ticket_id: ticketId })
        .first([
          'ticket_id',
          'status_id',
          'board_id',
          'category_id',
          'subcategory_id',
          'priority_id',
          'assigned_to',
        ]);
      if (!ticket) return ticketNotFoundResult();

      const [targetStatus, currentStatus] = await Promise.all([
        tenantScopedTable(trx, 'statuses', tenant).where({ status_id: targetStatusId }).first(),
        ticket.status_id
          ? tenantScopedTable(trx, 'statuses', tenant).where({ status_id: ticket.status_id }).first()
          : Promise.resolve(null),
      ]);

      if (!targetStatus) {
        return {
          wouldClose: true,
          allowed: false,
          failures: [
            {
              rule: 'required_fields',
              message: 'Target status not found. It may have been deleted. Please refresh and try again.',
            },
          ],
          canOverride: false,
        };
      }

      const wouldClose = !!targetStatus?.is_closed && !currentStatus?.is_closed;
      if (!wouldClose) {
        return { wouldClose, allowed: true, failures: [], canOverride: false };
      }

      const pending = pickCloseRulePendingFields(pendingChanges);
      const effective = (field: CloseRuleRequiredField): string | null =>
        Object.prototype.hasOwnProperty.call(pending, field)
          ? pending[field] ?? null
          : ticket[field] ?? null;

      const evaluated = await evaluateTicketCloseRules(trx, tenant, {
        ticket_id: ticketId,
        board_id: ticket.board_id ?? null,
        category_id: effective('category_id'),
        subcategory_id: effective('subcategory_id'),
        priority_id: effective('priority_id'),
        assigned_to: effective('assigned_to'),
      });
      // What this submit writes satisfies its gate when the write runs; reporting it here would
      // push a normal resolve-and-close into the override dialog.
      const failures = evaluated.filter((failure) =>
        !(pendingSubmit?.resolutionComment && failure.rule === 'resolution_comment')
        && !(pendingSubmit?.timeEntry && failure.rule === 'time_entry'));

      const canOverride =
        failures.length > 0 ? await hasPermission(user, 'ticket', 'close_override', trx) : false;

      return { wouldClose, allowed: failures.length === 0, failures, canOverride };
    });
  }
);

export interface ITicketAutoCloseState {
  scheduled_close_at: string;
  warning_sent_at: string | null;
}

/** Pending auto-close info for the ticket banner; null when no close is scheduled. */
export const getTicketAutoCloseState = withAuth(
  async (_user, { tenant }, ticketId: string): Promise<ITicketAutoCloseState | null> => {
    const { knex: db } = await createTenantKnex();
    const row = await tenantScopedTable(db, 'ticket_auto_close_state', tenant)
      .where({ ticket_id: ticketId })
      .first('scheduled_close_at', 'warning_sent_at');
    if (!row) return null;
    return {
      scheduled_close_at: new Date(row.scheduled_close_at).toISOString(),
      warning_sent_at: row.warning_sent_at ? new Date(row.warning_sent_at).toISOString() : null,
    };
  }
);
