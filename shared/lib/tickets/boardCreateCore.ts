/**
 * The one board create, below every package that needs it (F111 of
 * `ee/plans/2026-11-21-itil-remediation`).
 *
 * A board is built here and nowhere else: the kind check (R1), the default priority (R3 and R7),
 * the row, the ITIL setup, the statuses and the `BOARD_CREATED` event. `@alga-psa/tickets` wraps
 * this for the settings screen, the REST board service and the reference-data import (which
 * reaches it through the creator the tickets package registers at startup); the Temporal worker,
 * which cannot import that package, calls this directly when it provisions a co-managed
 * workspace. Whoever calls, the board comes out the same.
 *
 * Two things are injected rather than imported, because they live above this module:
 *
 * - `setupItilBoard` — the ITIL standards setup (`ItilStandardsService`). A caller that asks for
 *   an ITIL board without it is refused, so no runtime can create an ITIL board that has no
 *   standard categories or priorities.
 * - `seedStatuses` — only when the caller brings its own status list or copies another board's.
 *   With no hook the board gets the tenant's standard ticket statuses.
 */

import type { Knex } from 'knex';
import { tenantDb, registerAfterCommit } from '@alga-psa/db';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import { boardFieldKind, defaultPriorityForBoardRow, type BoardFieldKind } from './boardFieldRules';
import { seedBoardTicketStatusesFromStandards } from '../boardTicketDefaults';

/** Who the write is attributed to. A background runtime has no user and passes null. */
export interface BoardCreateActor {
  userId: string | null;
}

/**
 * What a refusal is about, so every transport can answer it the same way: `invalid` is a payload
 * the caller can fix (400), `not_found` is a board this tenant does not have (404).
 */
export type BoardRefusalKind = 'invalid' | 'not_found';

/**
 * A refusal a caller is expected to show its user (a mixed board, a default priority of the wrong
 * family, a board that is not there). The code is what callers match on: `boardActionErrorFrom`
 * turns it into a returned `actionError`, and the REST layer into the 4xx that `refusal` names.
 * Anything else thrown here is a fault.
 */
export class BoardLifecycleError extends Error {
  readonly code = 'BOARD_LIFECYCLE_REFUSED';
  constructor(
    message: string,
    readonly messageKey?: string,
    readonly messageParams?: Record<string, string | number>,
    readonly refusal: BoardRefusalKind = 'invalid'
  ) {
    super(message);
    this.name = 'BoardLifecycleError';
  }
}

export function isBoardLifecycleError(error: unknown): error is BoardLifecycleError {
  return error instanceof Error && (error as { code?: unknown }).code === 'BOARD_LIFECYCLE_REFUSED';
}

export const BOARD_NOT_FOUND_MESSAGE = 'Board not found';

/**
 * The board the caller named is not this tenant's. Every lifecycle function reports it this way, so
 * the web actions keep showing the same message and REST keeps answering 404 (not a 500).
 */
export function boardNotFoundError(): BoardLifecycleError {
  return new BoardLifecycleError(BOARD_NOT_FOUND_MESSAGE, undefined, undefined, 'not_found');
}

export const MIXED_BOARD_KINDS_MESSAGE =
  'A board uses the standard ITIL categories and priorities together, or its own of both: set category_type and priority_type to the same value.';

/** The board columns a create writes. Everything else on the row is settled by the table. */
export interface BoardCreateFields {
  /** Only for a caller that reserved the id up front (co-managed provisioning). */
  board_id?: string;
  board_name: string;
  description?: string | null;
  display_order?: number;
  is_inactive?: boolean;
  is_default?: boolean;
  category_type?: string | null;
  priority_type?: string | null;
  default_assigned_to?: string | null;
  default_assigned_team_id?: string | null;
  default_priority_id?: string | null;
  manager_user_id?: string | null;
  sla_policy_id?: string | null;
  inbound_reply_reopen_enabled?: boolean;
  inbound_reply_reopen_email_conversations_enabled?: boolean;
  inbound_reply_reopen_cutoff_hours?: number;
  inbound_reply_reopen_status_id?: string | null;
  inbound_reply_ai_ack_suppression_enabled?: boolean;
  /** Already resolved by the caller: `@alga-psa/tickets/lib/boardLiveTicketTimer` owns the default. */
  enable_live_ticket_timer?: boolean;
  client_portal_visible?: boolean;
  use_client_default_contact_group?: boolean;
  is_pinned?: boolean;
}

export interface BoardCreateHooks {
  setupItilBoard?: (
    trx: Knex.Transaction,
    tenant: string,
    userId: string | null,
    boardId: string,
    categoryType: string,
    priorityType: string
  ) => Promise<void>;
  seedStatuses?: (
    trx: Knex.Transaction,
    tenant: string,
    boardId: string,
    userId: string | null
  ) => Promise<void>;
}

/** R3: the board's default priority is a ticket priority of the family the board uses. */
export async function assertDefaultPriorityFitsKind(
  trx: Knex | Knex.Transaction,
  tenant: string,
  priorityId: string,
  kind: BoardFieldKind
): Promise<void> {
  const priority = await tenantDb(trx, tenant)
    .table('priorities')
    .where({ priority_id: priorityId })
    .first('priority_name', 'item_type', 'is_from_itil_standard');
  if (!priority) {
    throw new BoardLifecycleError(
      'The selected default priority no longer exists',
      'features/tickets:errors.board.defaultPriorityMissing'
    );
  }
  if ((priority.item_type ?? 'ticket') !== 'ticket') {
    throw new BoardLifecycleError(
      `Priority ‘${priority.priority_name}’ is not a ticket priority`,
      'features/tickets:errors.board.defaultPriorityNotTicket',
      { priority: priority.priority_name }
    );
  }
  if (Boolean(priority.is_from_itil_standard) !== (kind === 'itil')) {
    throw new BoardLifecycleError(
      kind === 'itil'
        ? `Priority ‘${priority.priority_name}’ is not an ITIL priority, so it cannot be the default of a board that uses ITIL priorities`
        : `Priority ‘${priority.priority_name}’ is an ITIL priority, so it cannot be the default of a board that uses this tenant’s own priorities`,
      kind === 'itil' ? 'features/tickets:errors.board.defaultPriorityRequiresItil' : 'features/tickets:errors.board.defaultPriorityRequiresCustom',
      { priority: priority.priority_name }
    );
  }
}

/**
 * Insert the board, run the ITIL setup, settle the default priority, then seed the statuses — in
 * that order, because the first ITIL board of a tenant has no ITIL priorities to default to until
 * its setup has run.
 */
export async function createBoardRecord<Row extends Record<string, any> = Record<string, any>>(
  trx: Knex.Transaction,
  tenant: string,
  actor: BoardCreateActor,
  board: BoardCreateFields,
  hooks: BoardCreateHooks = {}
): Promise<Row> {
  const tenantScopedTable = <T extends object = Record<string, any>>(table: string) =>
    tenantDb(trx, tenant).table<T>(table);

  // R1/F107: a board's categories and priorities are of the same kind. The settings screen offers
  // one switch for both; a caller that sends them apart is refused rather than producing a mixed
  // board for which no picker can offer a consistent list.
  const categoryType = board.category_type || 'custom';
  const priorityType = board.priority_type || 'custom';
  const categoryKind = boardFieldKind(categoryType);
  const priorityKind = boardFieldKind(priorityType);
  if (categoryKind !== priorityKind) {
    throw new BoardLifecycleError(MIXED_BOARD_KINDS_MESSAGE);
  }
  if (categoryKind === 'itil' && !hooks.setupItilBoard) {
    throw new Error(
      'An ITIL board needs the ITIL standards setup. Call createBoardCore from @alga-psa/tickets, ' +
        'or pass setupItilBoard.'
    );
  }

  // F106: a supplied default priority has to be one this board can offer (R3).
  if (board.default_priority_id) {
    await assertDefaultPriorityFitsKind(trx, tenant, board.default_priority_id, priorityKind);
  }

  let displayOrder = board.display_order;
  if (displayOrder === undefined || displayOrder === 0) {
    const maxOrder = await tenantScopedTable('boards').max('display_order as max').first();
    displayOrder = ((maxOrder as { max?: number } | undefined)?.max || 0) + 1;
  }

  const isDefault = board.is_default || false;
  if (isDefault) {
    const existingDefault = await tenantScopedTable('boards').where({ is_default: true }).first();
    if (existingDefault) {
      await tenantScopedTable('boards').where({ is_default: true }).update({ is_default: false });
    }
  }

  const [newBoard] = (await tenantScopedTable('boards')
    .insert({
      ...(board.board_id ? { board_id: board.board_id } : {}),
      board_name: board.board_name,
      description: board.description || null,
      display_order: displayOrder,
      is_inactive: board.is_inactive || false,
      is_default: isDefault,
      category_type: categoryType,
      priority_type: priorityType,
      default_assigned_to: board.default_assigned_to || null,
      // F109: the settings screen sends a default team, and the insert used to drop it.
      default_assigned_team_id: board.default_assigned_team_id || null,
      // The default priority is settled after ITIL setup, below: on a tenant's first ITIL board
      // the ITIL priorities do not exist yet when this row is written.
      default_priority_id: board.default_priority_id || null,
      manager_user_id: board.manager_user_id || null,
      sla_policy_id: board.sla_policy_id || null,
      inbound_reply_reopen_enabled: board.inbound_reply_reopen_enabled ?? false,
      ...(board.inbound_reply_reopen_email_conversations_enabled !== undefined && {
        inbound_reply_reopen_email_conversations_enabled: board.inbound_reply_reopen_email_conversations_enabled,
      }),
      inbound_reply_reopen_cutoff_hours: board.inbound_reply_reopen_cutoff_hours ?? 168,
      inbound_reply_reopen_status_id: board.inbound_reply_reopen_status_id || null,
      inbound_reply_ai_ack_suppression_enabled: board.inbound_reply_ai_ack_suppression_enabled ?? false,
      // Left to the table when the caller has no opinion: the read-side default lives in
      // `@alga-psa/tickets/lib/boardLiveTicketTimer`.
      ...(board.enable_live_ticket_timer === undefined
        ? {}
        : { enable_live_ticket_timer: board.enable_live_ticket_timer }),
      client_portal_visible: board.client_portal_visible ?? true,
      use_client_default_contact_group: board.use_client_default_contact_group ?? true,
      // A new board is pinned by default: it was just created deliberately, so it earns a tab
      // until an admin decides otherwise. list_view_settings starts NULL — a new board inherits
      // the tenant view rather than freezing a copy of it at creation time.
      is_pinned: board.is_pinned ?? true,
      tenant,
    })
    .returning('*')) as Array<Record<string, any>>;
  const newBoardId = newBoard?.board_id as string | undefined;
  if (!newBoardId) {
    throw new Error('Board insert completed without returning a board ID.');
  }

  if (hooks.setupItilBoard) {
    await hooks.setupItilBoard(trx, tenant, actor.userId, newBoardId, categoryType, priorityType);
  }

  // R7/F105, after ITIL setup so a brand-new ITIL board can take an ITIL default: the board's own
  // default when it fits, otherwise the level-3 ITIL priority or the tenant's lowest-order own
  // priority. A supplied one was checked against the board's family above.
  const defaultPriorityId = await defaultPriorityForBoardRow(trx, tenant, {
    board_id: newBoardId,
    board_name: (newBoard.board_name as string) ?? '',
    priority_type: newBoard.priority_type,
    default_priority_id: (newBoard.default_priority_id as string | null) ?? null,
  });
  if ((defaultPriorityId ?? null) !== ((newBoard.default_priority_id as string | null) ?? null)) {
    await tenantScopedTable('boards')
      .where({ board_id: newBoardId })
      .update({ default_priority_id: defaultPriorityId });
  }

  if (hooks.seedStatuses) {
    await hooks.seedStatuses(trx, tenant, newBoardId, actor.userId);
  } else {
    await seedBoardTicketStatusesFromStandards(trx, tenant, newBoardId, actor.userId);
  }

  // F110: the row as it is after setup — with its default priority, and with the SLA policy the
  // ITIL setup assigned — not the row as it was inserted.
  const createdBoard = ((await tenantScopedTable('boards').where({ board_id: newBoardId }).first()) ??
    newBoard) as Row;

  registerAfterCommit(trx, () => publishEvent({
    eventType: 'BOARD_CREATED',
    payload: {
      tenantId: tenant,
      boardId: newBoardId,
      userId: actor.userId ?? undefined,
      changes: { after: createdBoard },
      timestamp: new Date().toISOString(),
    },
  }));

  return createdBoard;
}
