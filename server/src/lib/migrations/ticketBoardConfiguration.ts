import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { listCategoriesForBoard, listPrioritiesForBoard, loadBoard } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { ticketBoardSelectionErrors, type TicketBoardChoices } from './ticketBoardSelections';
export type { TicketBoardChoices } from './ticketBoardSelections';
import type { TicketMigrationConfiguration } from './types';

/** Same board ownership and priority-family queries used by ticket forms. */
export async function loadTicketBoardChoices(knex: Knex, tenant: string, boardId: string): Promise<TicketBoardChoices> {
  const [statuses, priorities, categories] = await Promise.all([
    tenantDb(knex, tenant).table('statuses').where({ board_id: boardId, status_type: 'ticket' }).orderBy('order_number').select('status_id', 'name'),
    listPrioritiesForBoard(knex, tenant, boardId, 'ticket'),
    listCategoriesForBoard(knex, tenant, boardId),
  ]);
  return {
    statuses: statuses.map((row) => ({ id: row.status_id, name: row.name })),
    priorities: priorities.map((row) => ({ id: row.priority_id, name: row.priority_name })),
    categories: categories.map((row) => ({ id: row.category_id, name: row.category_name, parentId: row.parent_category ?? null })),
  };
}

export async function validateTicketBoardConfiguration(knex: Knex, tenant: string, config: TicketMigrationConfiguration): Promise<string[]> {
  if (!config.boardId || !(await loadBoard(knex, tenant, config.boardId))) return ['Select a destination board in this tenant.'];
  return ticketBoardSelectionErrors(config, await loadTicketBoardChoices(knex, tenant, config.boardId));
}
