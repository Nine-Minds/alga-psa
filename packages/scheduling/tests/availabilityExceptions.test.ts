import { expect, it, vi } from 'vitest';
import { addAvailabilityException, getAvailabilityExceptions } from '../src/actions/availabilitySettingsActions';

const { table } = vi.hoisted(() => ({ table: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: () => ({ table }),
  withTransaction: async (_db: unknown, callback: (trx: unknown) => unknown) => callback({ raw: vi.fn() }),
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
  const lookup = (found: unknown) => ({ first: async () => found });
  const ordered: Record<string, unknown> = {
    select: () => ordered,
    orderBy: () => ordered,
    then: (resolve: (rows: unknown[]) => unknown) => resolve([row]),
  };
  table
    .mockReturnValueOnce({ whereNull: () => ({ where: () => lookup(undefined) }) })
    .mockReturnValueOnce({ insert })
    .mockReturnValueOnce({ where: () => lookup(row) })
    .mockReturnValueOnce(ordered);

  const added = await addAvailabilityException({ date: '2026-12-25', is_available: false });
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({ date: '2026-12-25' }));
  expect(added).toMatchObject({ success: true, data: { date: '2026-12-25' } });

  const listed = await getAvailabilityExceptions();
  expect(listed).toMatchObject({ success: true, data: [{ date: '2026-12-25' }] });
});
