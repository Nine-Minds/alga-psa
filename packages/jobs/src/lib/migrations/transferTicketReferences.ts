import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Gives tickets that travel without a packaged board, status or priority somewhere to go.
 *
 * Name-mapped placeholders are only a fallback: a workspace package carries its own boards,
 * statuses and priorities, which the workspace appliers create. In a tenant that already has
 * settings (`reuse`) a name that is there is used instead of being created twice.
 */
export async function configureTicketReferences(knex: Knex, tenant: string, jobId: string, { reuse = false } = {}): Promise<void> {
  await knex.transaction(async trx => {
    const own = tenantDb(trx, tenant);
    const job = await own.table('migration_jobs').where({ migration_job_id: jobId }).forUpdate().first();
    const configuration = (typeof job.configuration === 'string' ? JSON.parse(job.configuration) : job.configuration) ?? {};
    const tickets = await own.table('migration_staged_records').where({ migration_job_id: jobId, entity_type: 'tickets' }).select('payload');
    const payloads = tickets.map(row => (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) as Record<string, unknown>);
    if (reuse && !configuration.tickets) {
      const needsBoard = payloads.some(payload => payload.board_package_record_id == null
        || (payload.status_package_record_id == null && payload.status_name));
      configuration.tickets = { boardId: needsBoard ? await fallbackBoard(trx, tenant) : null, statusMapping: {}, priorityMapping: {} };
    }
    for (const [field, table, key, nameColumn, mapping, reference] of [
      ['status_name', 'statuses', 'status_id', 'name', 'statusMapping', 'status_package_record_id'],
      ['priority_name', 'priorities', 'priority_id', 'priority_name', 'priorityMapping', 'priority_package_record_id'],
    ]) {
      const names = new Set(payloads.filter(payload => payload[reference] == null).map(payload => String(payload[field] ?? '')).filter(Boolean));
      // Ticket statuses are unique per (board, order_number): each placeholder takes the next position.
      let position = table === 'statuses' && names.size
        ? Number((await own.table('statuses').where({ board_id: configuration.tickets.boardId, status_type: 'ticket' }).max('order_number as max').first())?.max ?? 0)
        : 0;
      for (const name of names) {
        if (configuration.tickets[mapping][name]) continue;
        const kind = table === 'statuses' ? { status_type: 'ticket', item_type: 'ticket', board_id: configuration.tickets.boardId } : {};
        const existing = reuse
          ? await own.table(table).where({ [nameColumn]: name, item_type: 'ticket', ...(table === 'statuses' ? { board_id: configuration.tickets.boardId } : {}) }).first(key)
          : undefined;
        const id = existing?.[key] ?? randomUUID();
        if (!existing) {
          await own.table(table).insert({ tenant, [key]: id, [nameColumn]: name, ...kind, ...(table === 'statuses' ? { order_number: ++position } : {}),
            ...(reuse && table === 'priorities' ? { item_type: 'ticket', created_by: job.owner_user_id } : {}) });
        }
        configuration.tickets[mapping][name] = id;
      }
    }
    await own.table('migration_jobs').where({ migration_job_id: jobId }).update({ configuration: JSON.stringify(configuration) });
  });
}

/** The destination's default board, or one made for these tickets when it has none. */
async function fallbackBoard(trx: Knex.Transaction, tenant: string): Promise<string> {
  const own = tenantDb(trx, tenant);
  const board = await own.table('boards').where({ is_default: true }).first('board_id');
  if (board) return board.board_id;
  const id = randomUUID();
  await own.table('boards').insert({ tenant, board_id: id, board_name: 'Imported workspace', is_default: true });
  return id;
}
