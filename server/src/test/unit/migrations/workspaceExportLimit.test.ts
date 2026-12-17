import { expect, it, vi } from 'vitest';
import { AMP_LIMITS } from '@alga-psa/migration-spec';
import { WORKSPACE_EXPORT_ROWS_PER_ENTITY } from '@alga-psa/jobs/lib/migrations/types';
const mocked = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock('@alga-psa/db', () => ({ tenantDb: () => ({ table: () => {
  const query = { select: () => query, orderBy: () => query, limit: mocked.limit };
  return query;
} }) }));
vi.mock('@alga-psa/co-managed/timeEntryBillingMode', () => ({ readTimeEntryBillingMode: vi.fn() }));
import { exportWorkspaceRecords, WorkspaceExportLimitError } from '@alga-psa/jobs/lib/migrations/workspaceExport';

it('T019 refuses export at 500,001 despite the raised import limit', async () => {
  const trx = Object.assign(() => ({ columnInfo: async () => ({}) }), { schema: { hasTable: async () => true } });
  mocked.limit.mockResolvedValue({ length: 500_001 });
  expect(AMP_LIMITS.rowsPerEntity).toBe(5_000_000);
  expect(WORKSPACE_EXPORT_ROWS_PER_ENTITY).toBe(500_000);
  // The refusal names the writer's own budget, not the limit a package may be
  // read at, so the dialog's estimate and this failure quote the same number.
  const error = await exportWorkspaceRecords(trx as any, 'tenant', {}).catch(caught => caught);
  expect(error).toBeInstanceOf(WorkspaceExportLimitError);
  expect(error).toMatchObject({ limit: 'rowsPerEntity', value: WORKSPACE_EXPORT_ROWS_PER_ENTITY });
  expect(mocked.limit).toHaveBeenCalledWith(500_001);
});
