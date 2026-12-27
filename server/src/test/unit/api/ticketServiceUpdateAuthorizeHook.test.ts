import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * TicketService.update(..., { authorize }) must run the hook inside the transaction, on the
 * locked row, before any write. When the hook throws, no UPDATE is issued, so assigned_to and
 * ticket_resources are untouched (the transaction callback rejects and rolls back).
 * No Postgres is needed: the transaction is faked and every write is recorded.
 */

const state = vi.hoisted(() => ({
  ops: [] as string[],
  row: { ticket_id: 't1', tenant: 'tenant-1', assigned_to: 'old-user', status_id: 's1' } as Record<string, any>,
  committed: true,
  bundleSettings: null as { mode: string } | null,
}));

vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/tickets/lib/ticketRecordAuthorization')>(),
  authorizeTicketRecordMutation: vi.fn(async () => {
    state.ops.push('lock:tickets');
    return { ...state.row };
  }),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  const builder = (table: string) => {
    const b: any = {
      where: () => b,
      whereIn: () => b,
      forUpdate: () => { state.ops.push(`lock:${table}`); return b; },
      first: async () => {
        state.ops.push(`read:${table}`);
        return table === 'tickets' ? { ...state.row } : table === 'ticket_bundle_settings' ? state.bundleSettings : null;
      },
      update: (patch: any) => { state.ops.push(`write:${table}`); Object.assign(state.row, patch); return b; },
      delete: async () => { state.ops.push(`delete:${table}`); },
      del: async () => { state.ops.push(`delete:${table}`); },
      insert: async () => { state.ops.push(`insert:${table}`); },
      returning: async () => [state.row],
    };
    return b;
  };
  return {
    ...actual,
    withTransaction: vi.fn(async (_knex: unknown, cb: (trx: unknown) => Promise<unknown>) => {
      const snapshot = { ...state.row };
      try {
        return await cb({});
      } catch (e) {
        state.row = snapshot; // rollback
        throw e;
      }
    }),
    tenantDb: vi.fn(() => ({ table: (t: string) => builder(t), scoped: (t: string) => builder(t) })),
  };
});

import { TicketService } from '../../../lib/api/services/TicketService';

describe('TicketService.update authorize hook', () => {
  beforeEach(() => {
    state.ops = [];
    state.bundleSettings = null;
    state.row = { ticket_id: 't1', tenant: 'tenant-1', assigned_to: 'old-user', status_id: 's1' };
  });

  it.each([undefined, null, randomUUID()])('rejects generic team assignment (principal: %s)', async assignedTo => {
    state.row.assigned_to = null;
    state.row.master_ticket_id = 'master';
    state.bundleSettings = { mode: 'sync_updates' };
    const service = new TicketService() as any;
    service.getKnex = async () => ({ knex: {} });
    await expect(service.update('t1', { assigned_team_id: randomUUID(), assigned_to: assignedTo }, { tenant: 'tenant-1', userId: 'u1' }))
      .rejects.toMatchObject({ statusCode: 400, details: [expect.objectContaining({ code: 'unrecognized_keys', keys: ['assigned_team_id'] })] });
    expect(state.row.assigned_to).toBeNull();
    expect(state.ops.filter(o => /^(write|delete|insert):/.test(o))).toEqual([]);
  });

  it('runs on the locked row before any write, and a throw leaves assigned_to unchanged with no writes', async () => {
    const service = new TicketService() as any;
    service.getKnex = async () => ({ knex: {} });
    const authorize = vi.fn(async (ticket: Record<string, any>) => {
      state.ops.push('authorize');
      expect(ticket.assigned_to).toBe('old-user');
      throw new Error('denied');
    });

    await expect(
      service.update('t1', { assigned_to: randomUUID() }, { tenant: 'tenant-1', userId: 'u1' }, { authorize })
    ).rejects.toThrow('denied');

    expect(authorize).toHaveBeenCalledTimes(1);
    expect(state.ops).toContain('lock:tickets');
    expect(state.ops.indexOf('lock:tickets')).toBeLessThan(state.ops.indexOf('authorize'));
    expect(state.ops.filter((o) => o.startsWith('write:') || o.startsWith('delete:') || o.startsWith('insert:'))).toEqual([]);
    expect(state.row.assigned_to).toBe('old-user');
  });
});
