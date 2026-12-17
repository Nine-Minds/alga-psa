import { vi } from 'vitest';

const table = vi.hoisted(() => vi.fn());
/** Permissions the fixture operator lacks, as resource:action. */
const denied = vi.hoisted(() => new Set<string>());
export { denied as deniedPermissions };
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { raw: () => ({ rows: [] }) } }),
  tenantDb: () => ({ table }),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => ({ tenant: 'tenant', user_id: 'operator' }),
}));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async (_user: unknown, resource: string, action: string) => !denied.has(`${resource}:${action}`) }));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: vi.fn() }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: vi.fn() }));

// Exercise the real action's user filters and CSV generation with fixture rows.
// Raw projections (e.g. technician_email) are supplied as columns on each row.
export async function migrationPanelActions(jobId: string, rows: Record<string, Record<string, unknown>[]>) {
  const tables: Record<string, Record<string, unknown>[]> = {
    migration_jobs: [{ migration_job_id: jobId, source_system: 'connectwise-psa' }],
    ...rows,
  };
  table.mockImplementation((name: string) => {
    let records = tables[name] ?? [];
    return {
      where(filters: Record<string, unknown>) {
        records = records.filter(row => Object.entries(filters).every(([key, value]) => row[key] === value));
        return this;
      },
      whereIn(key: string, values: unknown[]) {
        records = records.filter(row => values.includes(row[key]));
        return this;
      },
      whereNotIn(key: string, query: { pluck(key: string): unknown[] }) {
        const excluded = query.pluck(key);
        records = records.filter(row => !excluded.includes(row[key]));
        return this;
      },
      pluck(key: string) { return records.map(row => row[key]); },
      whereNull(key: string) { return this.where({ [key]: null }); },
      whereRaw() { return this; },
      distinct() { return this; },
      select() { return this; },
      orderBy() { return this; },
      first() { return records[0]; },
      then(resolve: (rows: typeof records) => void) { resolve(records); },
    };
  });
  return vi.importActual<typeof import('@/lib/migrations/migrationActions')>('@/lib/migrations/migrationActions');
}
