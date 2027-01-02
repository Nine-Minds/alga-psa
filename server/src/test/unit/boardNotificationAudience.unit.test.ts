import { beforeEach, describe, expect, it, vi } from 'vitest';

const getUserWithRoles = vi.fn();
const hasPermission = vi.fn();
const authorizeTicketRecordAccess = vi.fn();
const loadTicketRecordRow = vi.fn();
const resolveTicketNotificationRecipients = vi.fn();

vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@alga-psa/db', () => ({ getUserWithRoles: (...a: any[]) => getUserWithRoles(...a) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: (...a: any[]) => hasPermission(...a) }));
vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: (...a: any[]) => authorizeTicketRecordAccess(...a),
  loadTicketRecordRow: (...a: any[]) => loadTicketRecordRow(...a),
}));
vi.mock('@alga-psa/shared/lib/notificationAudience', () => ({
  resolveTicketNotificationRecipients: (...a: any[]) => resolveTicketNotificationRecipients(...a),
  recipientInScope: (recipient: any) => !recipient.seat || recipient.reader.kind === 'seat',
}));

import {
  filterRecipientsWhoCanReadTicket, filterUserIdsWhoCanReadTicket,
} from '../../lib/notifications/boardNotificationAudience';

const recipients = [{ userId: 'u1' }, { userId: 'u2' }] as any[];
const run = () => filterRecipientsWhoCanReadTicket({} as any, 'tenant', 'ticket', recipients);
const ticketRow = { ticket_id: 'ticket', client_id: 'client', board_id: 'board' };

const outOfScope = { seat: true, reader: { kind: 'requester' } };
const inScope = { seat: true, reader: { kind: 'seat' } };
const notSeat = { seat: false };

beforeEach(() => {
  vi.resetAllMocks();
  getUserWithRoles.mockImplementation(async (id: string) => ({ user_id: id }));
  hasPermission.mockResolvedValue(true);
  authorizeTicketRecordAccess.mockResolvedValue({});
  loadTicketRecordRow.mockResolvedValue(ticketRow);
  resolveTicketNotificationRecipients.mockImplementation(async (_db, _tenant, _ticket, keys: any[]) => keys.map(() => notSeat));
});

describe('filterRecipientsWhoCanReadTicket', () => {
  it('keeps recipients that pass both checks', async () => {
    expect(await run()).toHaveLength(2);
  });

  it('drops a recipient denied by RBAC or by the record policy', async () => {
    hasPermission.mockImplementation(async (user: any) => user.user_id !== 'u1');
    expect((await run()).map((r) => r.userId)).toEqual(['u2']);

    hasPermission.mockResolvedValue(true);
    authorizeTicketRecordAccess.mockImplementation(async ({ user }: any) => {
      if (user.user_id === 'u2') throw new Error('Permission denied: Cannot access ticket');
      return {};
    });
    expect((await run()).map((r) => r.userId)).toEqual(['u1']);
  });

  it('drops a recipient that no longer resolves to a user', async () => {
    getUserWithRoles.mockResolvedValueOnce(null);
    expect((await run()).map((r) => r.userId)).toEqual(['u2']);
  });

  it('drops an inactive user', async () => {
    getUserWithRoles.mockImplementation(async (id: string) => ({ user_id: id, is_inactive: id === 'u1' }));
    expect((await run()).map((r) => r.userId)).toEqual(['u2']);
  });

  it('refuses an out-of-scope seat technician who cannot read the ticket', async () => {
    authorizeTicketRecordAccess.mockRejectedValue(new Error('Permission denied: Cannot access ticket'));
    resolveTicketNotificationRecipients.mockResolvedValue([outOfScope, outOfScope]);
    expect(await run()).toEqual([]);
    expect(resolveTicketNotificationRecipients).not.toHaveBeenCalled();
  });

  it('propagates any error that is not an access denial (e.g. a database error)', async () => {
    authorizeTicketRecordAccess.mockRejectedValue(new Error('current transaction is aborted, commands ignored until end of transaction block'));
    await expect(run()).rejects.toThrow('transaction is aborted');

    authorizeTicketRecordAccess.mockResolvedValue({});
    hasPermission.mockRejectedValue(new Error('connection terminated'));
    await expect(run()).rejects.toThrow('connection terminated');
  });
});

describe('filterUserIdsWhoCanReadTicket', () => {
  const filter = (userIds: string[], outOfScopeSeats: 'refuse' | 'external' = 'refuse') =>
    filterUserIdsWhoCanReadTicket({} as any, 'tenant', 'ticket', userIds, { outOfScopeSeats });

  it('deduplicates the candidates and keeps their order', async () => {
    expect(await filter(['b', 'a', 'b', 'c', 'a'])).toEqual(['b', 'a', 'c']);
    expect(getUserWithRoles).toHaveBeenCalledTimes(3);
  });

  it('loads the ticket once and hands the row to every record decision', async () => {
    await filter(['u1', 'u2', 'u3']);
    expect(loadTicketRecordRow).toHaveBeenCalledTimes(1);
    expect(authorizeTicketRecordAccess).toHaveBeenCalledTimes(3);
    for (const [input] of authorizeTicketRecordAccess.mock.calls) expect(input.ticketRow).toBe(ticketRow);
  });

  it('reads nothing when there is nobody to check, and admits nobody for a ticket that is gone', async () => {
    expect(await filter([])).toEqual([]);
    expect(loadTicketRecordRow).not.toHaveBeenCalled();

    loadTicketRecordRow.mockResolvedValue(null);
    expect(await filter(['u1'])).toEqual([]);
    expect(getUserWithRoles).not.toHaveBeenCalled();
  });

  it("'external' admits an out-of-scope seat technician, and still checks everyone else", async () => {
    resolveTicketNotificationRecipients.mockResolvedValue([outOfScope, inScope, notSeat, notSeat]);
    authorizeTicketRecordAccess.mockImplementation(async ({ user }: any) => {
      if (user.user_id !== 'staff') throw new Error('Permission denied: Cannot access ticket');
      return {};
    });
    expect(await filter(['external-seat', 'seat', 'restricted', 'staff'], 'external')).toEqual(['external-seat', 'staff']);
  });

  it("'external' does not admit an inactive out-of-scope technician", async () => {
    resolveTicketNotificationRecipients.mockResolvedValue([outOfScope]);
    getUserWithRoles.mockResolvedValue({ user_id: 'u1', is_inactive: true });
    expect(await filter(['u1'], 'external')).toEqual([]);
  });
});
