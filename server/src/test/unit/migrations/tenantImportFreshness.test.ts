import { describe, expect, it } from 'vitest';
import { AMP_ENTITY_TABLES } from '@alga-psa/migration-spec';
import { WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
import { pricingTables } from '@alga-psa/jobs/lib/migrations/workspacePricing';
import { uncarriedArea } from '@alga-psa/jobs/lib/migrations/uncarriedRecords';
import { DEPENDENT_TABLES, OWN_WORK_TABLES, SETUP_TABLES } from '@alga-psa/jobs/lib/migrations/tenantImportFreshness';
import reviewed from './fixtures/tablesNotDeclaredByTransfer.json';

const written = [...new Set<string>([
  ...Object.values(WORKSPACE_MAPPING).map(mapping => mapping.table), ...Object.keys(pricingTables), ...reviewed['Carried with other records'],
])];
const decided = [...Object.keys(OWN_WORK_TABLES), ...DEPENDENT_TABLES, ...SETUP_TABLES];

describe('what a new tenant may hold before it receives an import', () => {
  // A new AMP entity fails here until someone decides: work of the tenant's own, which
  // refuses the import, a part of such work, or setup that every new tenant may have.
  it('has a decision for each table an import writes to', () => {
    expect(written.filter(table => !decided.includes(table)).sort()).toEqual([]);
  });

  it('decides once per table', () => {
    expect(decided.filter((table, index) => decided.indexOf(table) !== index)).toEqual([]);
  });

  it('decides about no table that is neither written nor declared as left behind', () => {
    expect(decided.filter(table => !written.includes(table) && !uncarriedArea(table))).toEqual([]);
  });

  it('names every kind of own work with a label the screens have', () => {
    for (const { area } of Object.values(OWN_WORK_TABLES)) {
      expect((AMP_ENTITY_TABLES as readonly string[]).includes(area) || Boolean(uncarriedArea(area)), area).toBe(true);
    }
  });
});
