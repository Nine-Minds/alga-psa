import { describe, expect, it } from 'vitest';
import { TENANT_TABLE_MANIFEST } from '../../../../../ee/temporal-workflows/src/db/tenantTableManifest';
import { tenantTableMetadata } from '../../../../../packages/db/src/lib/tenantTableMetadata';
import { WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
import { pricingTables } from '@alga-psa/jobs/lib/migrations/workspacePricing';
import {
  UNCARRIED_BILLING_TABLES,
  UNCARRIED_PARENT_SCOPED_TABLES,
  UNCARRIED_USAGE_TABLES,
} from '@alga-psa/jobs/lib/migrations/workspaceTableCoverage';
import reviewed from './fixtures/tablesOutsideBillingTransfer.json';

const known = new Set([
  ...TENANT_TABLE_MANIFEST.map(entry => entry.table),
  ...Object.entries(tenantTableMetadata).filter(([, scope]) => scope.scope === 'tenant' || scope.scope === 'tenantViaParent').map(([table]) => table),
]);
const carried = new Set<string>([...Object.values(WORKSPACE_MAPPING).map(mapping => mapping.table), ...Object.keys(pricingTables)]);
const declared = new Set([...UNCARRIED_BILLING_TABLES, ...UNCARRIED_USAGE_TABLES, ...Object.keys(UNCARRIED_PARENT_SCOPED_TABLES)]);
const outside = new Set(Object.values(reviewed).flat());

describe('a tenant transfer accounts for every tenant table', () => {
  // A new table fails here until someone decides: give it an AMP entity, list
  // it in workspaceTableCoverage.ts so preflight refuses a tenant that uses it,
  // or record in the fixture that it holds no billing data and why.
  it('has a decision for each table in the manifest', () => {
    expect([...known].filter(table => !carried.has(table) && !declared.has(table) && !outside.has(table)).sort()).toEqual([]);
  });

  it('makes one decision per table and names none that is gone', () => {
    expect([...declared, ...outside].filter(table => carried.has(table))).toEqual([]);
    expect([...declared].filter(table => outside.has(table))).toEqual([]);
    expect([...declared, ...outside].filter(table => !known.has(table))).toEqual([]);
  });

  // tenantDb refuses a table without registered metadata, which would fail every export.
  it('can read each table it declares', () => {
    expect([...declared].filter(table => !tenantTableMetadata[table])).toEqual([]);
  });
});
