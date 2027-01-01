import { expect, it, vi } from 'vitest';
import { addAvailabilityException, getAvailabilityExceptions } from '../src/actions/availabilitySettingsActions';

const { table } = vi.hoisted(() => ({ table: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({ table }),
  withTransaction: async (_db: unknown, callback: (trx: unknown) => unknown) => callback({}),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
    action({}, { tenant: 'tenant-1' }, ...args),
  hasPermission: async () => true,
}));

it('writes a date-only value and returns a date-only string from Postgres DATE rows', async () => {
  // pg reads DATE as local midnight in the server process.
  const row = { exception_id: 'exception-1', date: new Date(2026, 11, 25), is_available: false };
  const insert = vi.fn();
  table
    .mockReturnValueOnce({ where: () => ({ whereNull: () => ({ first: async () => undefined }) }) })
    .mockReturnValueOnce({ insert })
    .mockReturnValueOnce({ where: () => ({ first: async () => row }) })
    .mockReturnValueOnce({ orderBy: async () => [row] });

  const added = await addAvailabilityException({ date: '2026-12-25', is_available: false });
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({ date: '2026-12-25' }));
  expect(added).toMatchObject({ success: true, data: { date: '2026-12-25' } });

  const listed = await getAvailabilityExceptions();
  expect(listed).toMatchObject({ success: true, data: [{ date: '2026-12-25' }] });
});

it('returns a translation key for an unexpected exception write failure', async () => {
  table.mockReturnValueOnce({ where: () => ({ whereNull: () => ({ first: async () => undefined }) }) })
    .mockReturnValueOnce({ insert: vi.fn().mockRejectedValue(new Error('Database unavailable')) });

  expect(await addAvailabilityException({ date: '2026-12-25', is_available: false })).toEqual({
    success: false,
    error: 'Failed to add availability exception',
    messageKey: 'availabilitySettings.exceptions.feedback.addError',
  });
});
