import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTenant, createUser } from '../../../../../test-utils/testDataFactory';

export interface SlaCorrectionFixture {
  tenant: string;
  /** A service manager: the actor of corrections. */
  managerId: string;
  /** A second user, so attribution can be told apart. */
  secondManagerId: string;
  clientId: string;
  boardId: string;
  statusId: string;
  priorityId: string;
  mark: string;
}

/** A tenant with two named users and everything a ticket row needs. */
export async function createSlaCorrectionFixture(db: Knex, label: string): Promise<SlaCorrectionFixture> {
  const mark = uuidv4().slice(0, 8);
  const tenant = await createTenant(db, `${label} ${mark}`);
  const managerId = await createUser(db, tenant, { first_name: 'Sam', last_name: 'Manager' });
  const secondManagerId = await createUser(db, tenant, { first_name: 'Dana', last_name: 'Lead' });
  const fixture: SlaCorrectionFixture = {
    tenant, managerId, secondManagerId, mark,
    clientId: uuidv4(), boardId: uuidv4(), statusId: uuidv4(), priorityId: uuidv4(),
  };
  await db('clients').insert({ tenant, client_id: fixture.clientId, client_name: `SLA Client ${mark}`, billing_cycle: 'monthly', is_tax_exempt: false });
  await db('boards').insert({ tenant, board_id: fixture.boardId, board_name: `Support ${mark}`, is_default: true, is_inactive: false });
  await db('priorities').insert({ tenant, priority_id: fixture.priorityId, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: managerId });
  await db('statuses').insert({ tenant, status_id: fixture.statusId, board_id: fixture.boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: managerId });
  return fixture;
}

export async function insertSlaTicket(
  db: Knex,
  fixture: SlaCorrectionFixture,
  label: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const ticketId = uuidv4();
  await db('tickets').insert({
    tenant: fixture.tenant, ticket_id: ticketId, ticket_number: `SLAC-${fixture.mark}-${label}`,
    title: `SLA ticket ${label} ${fixture.mark}`, client_id: fixture.clientId, board_id: fixture.boardId,
    status_id: fixture.statusId, priority_id: fixture.priorityId,
    entered_by: fixture.managerId, assigned_to: fixture.managerId,
    ...extra,
  });
  return ticketId;
}

/** Remove every row of the tenant, retrying tables blocked by foreign keys. */
export async function cleanupTenant(db: Knex, tenant: string): Promise<void> {
  try {
    const { rows } = await db.raw(`SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant'`);
    let pending: string[] = rows.map((r: any) => r.table_name);
    for (let pass = 0; pass < 12 && pending.length; pass++) {
      const blocked: string[] = [];
      for (const table of pending) {
        try { await db.raw('DELETE FROM ?? WHERE tenant = ?::uuid', [table, tenant]); } catch { blocked.push(table); }
      }
      if (blocked.length === pending.length) break;
      pending = blocked;
    }
  } catch (error) {
    process.stderr.write(`sla correction fixture cleanup skipped: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}
