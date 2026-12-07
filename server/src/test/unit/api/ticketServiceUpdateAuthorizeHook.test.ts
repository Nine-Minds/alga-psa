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
  children: [] as Array<Record<string, any>>,
  committed: true,
  bundleSettings: null as { mode: string } | null,
}));

vi.mock('@alga-psa/tickets/lib/ticketCreateAuthorization', () => ({ assertTicketUpdateAllowed: vi.fn() }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  const builder = (table: string) => {
    let isMasterChildrenQuery = false;
    const b: any = {
      where: (criteria: any) => {
        if (criteria && typeof criteria === 'object' && 'master_ticket_id' in criteria) {
          isMasterChildrenQuery = true;
        }
        return b;
      },
      whereIn: () => b,
      select: () => b,
      orderBy: () => b,
      forUpdate: () => { state.ops.push(`lock:${table}${isMasterChildrenQuery ? ':children' : ''}`); return b; },
      first: async () => {
        state.ops.push(`read:${table}`);
        return table === 'tickets' ? { ...state.row } : table === 'ticket_bundle_settings' ? state.bundleSettings : null;
      },
      update: (patch: any) => { state.ops.push(`write:${table}`); Object.assign(state.row, patch); return b; },
      delete: async () => { state.ops.push(`delete:${table}`); },
      del: async () => { state.ops.push(`delete:${table}`); },
      insert: async () => { state.ops.push(`insert:${table}`); },
      returning: async () => [state.row],
      then: (resolve: any, reject: any) => {
        const result = table === 'tickets' && isMasterChildrenQuery ? state.children.map((c) => ({ ...c })) : [];
        return Promise.resolve(result).then(resolve, reject);
      },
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
    tenantDb: vi.fn(() => ({
      table: (t: string) => builder(t),
      scoped: (t: string) => builder(t),
      tenantJoin: (q: any) => q,
    })),
  };
});

import { TicketService } from '../../../lib/api/services/TicketService';

describe('TicketService.update authorize hook', () => {
  beforeEach(() => {
    state.ops = [];
    state.bundleSettings = null;
    state.children = [];
    state.row = { ticket_id: 't1', tenant: 'tenant-1', assigned_to: 'old-user', status_id: 's1' };
  });

  it.each([undefined, null, 'new-user'])('rejects implicit team-lead assignment on an unassigned sync child (principal: %s)', async assignedTo => {
    state.row.assigned_to = null;
    state.row.master_ticket_id = 'master';
    state.bundleSettings = { mode: 'sync_updates' };
    const service = new TicketService() as any;
    service.getKnex = async () => ({ knex: {} });
    await expect(service.update('t1', { assigned_team_id: 'team', assigned_to: assignedTo }, { tenant: 'tenant-1', userId: 'u1' }))
      .rejects.toMatchObject({ statusCode: 400, details: [expect.objectContaining({ path: ['assigned_to'], message: expect.stringContaining('workflow fields are locked') })] });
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
      service.update('t1', { assigned_to: 'new-user' }, { tenant: 'tenant-1', userId: 'u1' }, { authorize })
    ).rejects.toThrow('denied');

    expect(authorize).toHaveBeenCalledTimes(1);
    expect(state.ops).toContain('lock:tickets');
    expect(state.ops.indexOf('lock:tickets')).toBeLessThan(state.ops.indexOf('authorize'));
    expect(state.ops.filter((o) => o.startsWith('write:') || o.startsWith('delete:') || o.startsWith('insert:'))).toEqual([]);
    expect(state.row.assigned_to).toBe('old-user');
  });

  it('T004: runs authorizeBundleChildren on locked child rows before any UPDATE when propagating a sync_updates master', async () => {
    state.bundleSettings = { mode: 'sync_updates' };
    state.children = [
      { ticket_id: 'c1', master_ticket_id: 't1', status_id: 's1', is_closed: false, assigned_to: 'old-user' },
      { ticket_id: 'c2', master_ticket_id: 't1', status_id: 's1', is_closed: false, assigned_to: 'old-user' },
    ];
    const service = new TicketService() as any;
    service.getKnex = async () => ({ knex: { raw: () => new Date() } });

    const authorize = vi.fn(async () => {
      state.ops.push('authorize:master');
    });
    const authorizeBundleChildren = vi.fn(async (writeSet: ReadonlyArray<{ ticket_id: string }>) => {
      state.ops.push(`authorize:children:${writeSet.map((c) => c.ticket_id).join(',')}`);
      throw new Error('Shared bundle workflow edits require authority for every child ticket');
    });

    await expect(
      service.update(
        't1',
        { assigned_to: 'new-user' },
        { tenant: 'tenant-1', userId: 'u1' },
        { authorize, authorizeBundleChildren },
      ),
    ).rejects.toThrow('Shared bundle workflow edits require authority for every child ticket');

    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorizeBundleChildren).toHaveBeenCalledTimes(1);
    expect(state.ops).toContain('lock:tickets:children');
    expect(state.ops.indexOf('lock:tickets:children')).toBeLessThan(
      state.ops.indexOf('authorize:children:c1,c2'),
    );
    expect(state.ops.filter((o) => o.startsWith('write:') || o.startsWith('delete:') || o.startsWith('insert:'))).toEqual([]);
    expect(state.row.assigned_to).toBe('old-user');
  });
});
