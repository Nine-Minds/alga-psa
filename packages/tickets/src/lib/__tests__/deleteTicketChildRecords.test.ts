import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
  }),
}));

vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({
  deleteEntityTags: vi.fn(async () => undefined),
}));

import { deleteTicketChildRecords } from '../deleteTicketChildRecords';

interface RecordedCall {
  table: string;
  where: unknown[];
  update?: Record<string, unknown>;
  deleted?: boolean;
}

/**
 * A query-builder stand-in that records what each table was asked to do. Every chainable
 * method returns the same builder; the terminal methods resolve so the function under test
 * runs end to end without a database.
 */
function recordingTrx(plucked: Record<string, unknown[]> = {}) {
  const calls: RecordedCall[] = [];
  const trx: any = (table: string) => {
    const call: RecordedCall = { table, where: [] };
    calls.push(call);
    const builder: any = {
      where: (...args: unknown[]) => {
        if (typeof args[0] === 'function') args[0](builder);
        else call.where.push(...args);
        return builder;
      },
      whereIn: (...args: unknown[]) => {
        call.where.push(...args);
        return builder;
      },
      whereNotNull: (...args: unknown[]) => {
        call.where.push(...args);
        return builder;
      },
      orWhereIn: () => builder,
      orWhere: (...args: unknown[]) => {
        call.where.push(...args);
        return builder;
      },
      forUpdate: () => builder,
      select: async () => [],
      pluck: async () => plucked[table] ?? [],
      delete: async () => {
        call.deleted = true;
        return 0;
      },
      update: async (values: Record<string, unknown>) => {
        call.update = values;
        return 0;
      },
    };
    return builder;
  };
  trx.raw = (sql: string) => ({ sql });
  return { trx, calls };
}

describe('deleteTicketChildRecords', () => {
  it('detaches service request submissions instead of deleting them', async () => {
    const { trx, calls } = recordingTrx();

    await deleteTicketChildRecords(trx, 'ticket-1', 'tenant-1', { ticket_number: 'TIC001036' });

    const submissions = calls.filter((call) => call.table === 'service_request_submissions');
    expect(submissions).toHaveLength(1);
    expect(submissions[0].deleted).toBeUndefined();
    expect(submissions[0].where).toEqual([{ created_ticket_id: 'ticket-1' }]);
    expect(submissions[0].update).toMatchObject({ created_ticket_id: null });
    expect(typeof submissions[0].update?.updated_at).toBe('string');
  });

  it('removes named threads before the ticket-owned conversations they reference', async () => {
    const { trx, calls } = recordingTrx();

    await deleteTicketChildRecords(trx, 'ticket-1', 'tenant-1', { ticket_number: null });

    const deleted = calls.filter((call) => call.deleted);
    const threads = deleted.findIndex((call) => call.table === 'comment_threads');
    const conversations = deleted.findIndex((call) => call.table === 'conversations');
    expect(threads).toBeGreaterThan(-1);
    expect(conversations).toBeGreaterThan(threads);
    expect(deleted[threads].where).toEqual([{ ticket_id: 'ticket-1' }, 'conversation_id']);
    expect(deleted[conversations].where).toEqual([{ owner_type: 'ticket', owner_id: 'ticket-1' }]);
  });

  it('removes conversation files, then their receipts, before the conversations', async () => {
    const { trx, calls } = recordingTrx({ conversations: ['conversation-1'] });

    await deleteTicketChildRecords(trx, 'ticket-1', 'tenant-1', { ticket_number: null });

    const deleted = calls.filter((call) => call.deleted);
    const order = ['conversation_files', 'conversation_file_publications', 'conversations']
      .map((table) => deleted.findIndex((call) => call.table === table));
    expect(order.every((position) => position > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(deleted[order[0]].where).toEqual([{ owner_type: 'conversation' }, 'owner_id', ['conversation-1'], { owner_type: 'ticket_message_share', owner_id: 'ticket-1' }]);
  });

  it('removes main-stream share files and lineage even when no named conversation remains', async () => {
    const { trx, calls } = recordingTrx();

    const removeStoredFiles = await deleteTicketChildRecords(trx, 'ticket-1', 'tenant-1', { ticket_number: null });
    await removeStoredFiles({} as never);

    expect(calls.find((call) => call.table === 'conversation_lineage')).toMatchObject({
      where: [{ ticket_id: 'ticket-1' }], deleted: true,
    });
    expect(calls.find((call) => call.table === 'conversation_files' && call.deleted)?.where)
      .toContainEqual({ owner_type: 'ticket_message_share', owner_id: 'ticket-1' });
  });

  it('still removes the child rows that block the ticket delete', async () => {
    const { trx, calls } = recordingTrx();

    await deleteTicketChildRecords(trx, 'ticket-1', 'tenant-1', { ticket_number: null });

    const deletedTables = calls.filter((call) => call.deleted).map((call) => call.table);
    expect(deletedTables).toContain('comments');
    expect(deletedTables).toContain('ticket_audit_logs');
    expect(deletedTables).not.toContain('service_request_submissions');
  });
});
