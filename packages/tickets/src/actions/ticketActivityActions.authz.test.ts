// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getTicketActivityRows, getTicketTimelineEntries } from './ticketActivityActions';

let currentUser: any;
const calls: string[] = [];
const hasPermissionMock = vi.fn();
const authorizeMock = vi.fn();
const buildTimelineMock = vi.fn();
const readActivityMock = vi.fn();
const seatAudienceMock = vi.fn();
const canSearchTicketOriginsMock = vi.fn();

vi.mock('@alga-psa/authorization/ticketSearchAuthorization', () => ({
  canSearchTicketOrigins: (...args: any[]) => canSearchTicketOriginsMock(...args),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_knex: any, fn: any) => fn({ isTransaction: true }),
}));
vi.mock('../lib/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccessConcealed: (...args: any[]) => authorizeMock(...args),
}));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({
  resolveSeatAssigneeAudience: (...args: any[]) => seatAudienceMock(...args),
}));
vi.mock('@alga-psa/shared/lib/ticketActivity', () => ({
  buildUnifiedTicketTimeline: (...args: any[]) => buildTimelineMock(...args),
  readTicketActivity: (...args: any[]) => readActivityMock(...args),
}));

const actions: Array<[string, (id: string) => Promise<any>]> = [
  ['getTicketTimelineEntries', (id) => (getTicketTimelineEntries as any)(id)],
  ['getTicketActivityRows', (id) => (getTicketActivityRows as any)(id)],
];

describe.each(actions)('%s record-level authorization', (_name, run) => {
  beforeEach(() => {
    currentUser = { user_id: 'u1', user_type: 'internal' };
    calls.length = 0;
    canSearchTicketOriginsMock.mockReset().mockResolvedValue(true);
    hasPermissionMock.mockReset().mockImplementation(async () => { calls.push('rbac'); return true; });
    authorizeMock.mockReset().mockImplementation(async (i: any) => { calls.push('kernel'); return { ticket_id: i.ticketId }; });
    buildTimelineMock.mockReset().mockImplementation(async () => { calls.push('builder'); return [{ id: 'row' }]; });
    readActivityMock.mockReset().mockImplementation(async () => { calls.push('builder'); return [{ id: 'row' }]; });
  });

  const builders = () => [buildTimelineMock, readActivityMock];

  it('returns TICKET_NOT_FOUND and reads nothing when the kernel denies an internal user', async () => {
    authorizeMock.mockRejectedValue(new Error('Ticket not found'));
    const result = await run('t1');
    expect(result).toMatchObject({ actionError: expect.stringContaining('Ticket not found'), messageKey: 'features/tickets:errors.action.ticketNotFound' });
    builders().forEach((b) => expect(b).not.toHaveBeenCalled());
  });

  it('asks the helper for read access with conceal: all', async () => {
    await run('t1');
    expect(authorizeMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenant: 'tenant-1', ticketId: 't1', action: 'read', conceal: 'all' }),
    );
  });

  it('gives identical payloads for a missing and a policy-hidden ticket', async () => {
    // Helper: missing ticket throws 'Ticket not found'; with conceal 'all' a kernel denial
    // is remapped to the very same error.
    authorizeMock.mockRejectedValue(new Error('Ticket not found'));
    const missing = await run('missing');
    authorizeMock.mockRejectedValue(new Error('Ticket not found'));
    const hidden = await run('hidden');
    expect(hidden).toEqual(missing);
  });

  it('passes the authorized ticket id to the builder and returns its rows', async () => {
    authorizeMock.mockResolvedValue({ ticket_id: 'authorized-id' });
    const result = await run('t1');
    expect(result).toEqual([{ id: 'row' }]);
    const used = [buildTimelineMock, readActivityMock].find((b) => b.mock.calls.length)!;
    expect(used.mock.calls[0][2]).toBe('authorized-id');
  });

  it.each([true, false])('passes the identity policy (%s) to the activity reader', async (readable) => {
    canSearchTicketOriginsMock.mockResolvedValue(readable);
    await run('t1');
    expect(canSearchTicketOriginsMock).toHaveBeenCalledWith(
      { isTransaction: true }, 'tenant-1', currentUser,
    );
    const used = builders().find((b) => b.mock.calls.length)!;
    expect(used.mock.calls[0][3]).toMatchObject({ includeExternalLinkActivity: readable });
  });

  it('fails closed if identity policy resolution fails', async () => {
    canSearchTicketOriginsMock.mockRejectedValue(new Error('Policy unavailable'));
    await expect(run('t1')).rejects.toThrow('Policy unavailable');
    builders().forEach((b) => expect(b).not.toHaveBeenCalled());
  });

  it('rejects client principals before the kernel is consulted', async () => {
    currentUser = { user_id: 'c1', user_type: 'client' };
    expect(await run('t1')).toEqual({ permissionError: 'Permission denied: timeline is internal-only in v1' });
    expect(authorizeMock).not.toHaveBeenCalled();
    builders().forEach((b) => expect(b).not.toHaveBeenCalled());
  });

  it('runs ticket:read, then the kernel, then the builder', async () => {
    await run('t1');
    expect(calls).toEqual(['rbac', 'kernel', 'builder']);
  });

  it('does not call the kernel when ticket:read fails', async () => {
    hasPermissionMock.mockResolvedValue(false);
    expect(await run('t1')).toMatchObject({ permissionError: expect.stringMatching(/Permission denied/) });
    expect(authorizeMock).not.toHaveBeenCalled();
    builders().forEach((b) => expect(b).not.toHaveBeenCalled());
  });
});

describe('getTicketTimelineEntries SLA events', () => {
  beforeEach(() => {
    currentUser = { user_id: 'u1', user_type: 'internal' };
    hasPermissionMock.mockReset().mockResolvedValue(true);
    authorizeMock.mockReset().mockImplementation(async (i: any) => ({ ticket_id: i.ticketId }));
    buildTimelineMock.mockReset().mockResolvedValue([]);
    seatAudienceMock.mockReset().mockResolvedValue(null);
  });

  const builderOptions = () => buildTimelineMock.mock.calls[0][3];

  it('includes SLA alerts, outcomes and corrections for MSP staff when asked', async () => {
    await (getTicketTimelineEntries as any)('t1', { includeSlaEvents: true });
    expect(builderOptions()).toMatchObject({ includeSlaEvents: true });
  });

  it('withholds them from a seat technician, whose own client is the subject of the SLA', async () => {
    seatAudienceMock.mockResolvedValue(['u1']);
    await (getTicketTimelineEntries as any)('t1', { includeSlaEvents: true });
    expect(builderOptions().includeSlaEvents).toBeUndefined();

    // A seat technician whose seat is not live is still a seat subject.
    buildTimelineMock.mockClear();
    seatAudienceMock.mockResolvedValue([]);
    await (getTicketTimelineEntries as any)('t1', { includeSlaEvents: true });
    expect(builderOptions().includeSlaEvents).toBeUndefined();
  });

  it('does not ask who the reader is, or read SLA events, unless they are requested', async () => {
    await (getTicketTimelineEntries as any)('t1');
    expect(seatAudienceMock).not.toHaveBeenCalled();
    expect(builderOptions().includeSlaEvents).toBeUndefined();
  });

  describe('correction reason and author', () => {
    const REASON = 'Customer confirmed the fix on the phone before the deadline';
    const AUTHOR = 'Morgan Manager';
    const comment = { entryType: 'comment', id: 'c1' };
    const correction = {
      entryType: 'sla',
      id: 's1',
      slaEvent: {
        kind: 'correction',
        correction: { reason: REASON, actorUserId: 'manager-1', actorName: AUTHOR },
      },
    };

    beforeEach(() => {
      // The reader returns SLA entries only when the action asks for them.
      buildTimelineMock.mockImplementation(async (_trx: unknown, _tenant: unknown, _ticketId: unknown, options: any) =>
        options.includeSlaEvents ? [comment, correction] : [comment]);
    });

    it('reach MSP staff who may read the ticket', async () => {
      const entries = await (getTicketTimelineEntries as any)('t1', { includeSlaEvents: true });
      expect(entries).toEqual([comment, correction]);
      expect(JSON.stringify(entries)).toContain(REASON);
      expect(JSON.stringify(entries)).toContain(AUTHOR);
    });

    it.each([
      ['a co-managed technician', ['u1']],
      ['a co-managed technician whose seat is not live', []],
    ])('do not reach %s', async (_label, audience) => {
      seatAudienceMock.mockResolvedValue(audience);
      const entries = await (getTicketTimelineEntries as any)('t1', { includeSlaEvents: true });
      expect(entries).toEqual([comment]);
      const payload = JSON.stringify(entries);
      expect(payload).not.toContain(REASON);
      expect(payload).not.toContain(AUTHOR);
      expect(payload).not.toContain('manager-1');
    });
  });
});
