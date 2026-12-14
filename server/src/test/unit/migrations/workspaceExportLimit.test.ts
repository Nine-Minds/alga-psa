import { expect, it, vi } from 'vitest';
import { AMP_LIMITS } from '@alga-psa/migration-spec';
const mocked = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ tenantDb: () => ({ table: () => {
  const query = { select: () => query, orderBy: () => query, limit: mocked.limit };
  return query;
} }) }));
vi.mock('@alga-psa/co-managed/timeEntryBillingMode', () => ({ readTimeEntryBillingMode: vi.fn() }));
import { exportWorkspaceRecords } from '@/lib/migrations/workspaceExport';

it('T019 refuses export at 500,001 despite the raised import limit', async () => {
  const trx = Object.assign(() => ({ columnInfo: async () => ({}) }), { schema: { hasTable: async () => true } });
  mocked.limit.mockResolvedValue({ length: 500_001 });
  expect(AMP_LIMITS.rowsPerEntity).toBe(5_000_000);
  await expect(exportWorkspaceRecords(trx as any, 'tenant', {})).rejects.toThrow('row limit exceeded');
  expect(mocked.limit).toHaveBeenCalledWith(500_001);
});
