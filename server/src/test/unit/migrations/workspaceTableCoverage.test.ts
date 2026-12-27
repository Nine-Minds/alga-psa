import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TENANT_TABLE_MANIFEST } from '@alga-psa/db/tenantTableManifest';
import { tenantTableMetadata } from '../../../../../packages/db/src/lib/tenantTableMetadata';
import { WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
import { pricingTables } from '@alga-psa/jobs/lib/migrations/workspacePricing';
import { REMAINDERS, UNCARRIED_DETAILS } from '@alga-psa/jobs/lib/migrations/workspaceTableCoverage';
import { ACCEPTABLE_AREAS, BLOCKING_AREAS, RETIRED_AREAS, STAY_BEHIND_REASONS, UNCARRIED_DETAIL_LABELS } from '@alga-psa/jobs/lib/migrations/uncarriedRecords';
import reviewed from './fixtures/tablesNotDeclaredByTransfer.json';

// Read, not imported: server must not depend on the Temporal worker, which depends on it.
const enterpriseTables = [...readFileSync(resolve(__dirname, '../../../../../ee/temporal-workflows/src/db/tenantTableManifest.ts'), 'utf8')
  .matchAll(/\{ table: '([a-z0-9_]+)'/g)].map(([, table]) => table);

const known = new Set([
  ...enterpriseTables,
  ...TENANT_TABLE_MANIFEST.map(entry => entry.table),
  ...Object.entries(tenantTableMetadata).filter(([, scope]) => scope.scope === 'tenant' || scope.scope === 'tenantViaParent').map(([table]) => table),
]);
const carried = new Set<string>([...Object.values(WORKSPACE_MAPPING).map(mapping => mapping.table), ...Object.keys(pricingTables)]);
const declared = new Set<string>([...Object.values(BLOCKING_AREAS), ...Object.values(ACCEPTABLE_AREAS)].flatMap(area => [...area.tables]));
const outside = new Set(Object.values(reviewed).flat());

describe('a tenant transfer accounts for every tenant table', () => {
  // A new table fails here until someone decides: give it an AMP entity, list it
  // in uncarriedRecords.ts as blocking a transfer or as something an operator may
  // accept losing, or record in the fixture why it holds no business data.
  it('has a decision for each table in the manifest', () => {
    expect(enterpriseTables).toContain('marketplace_connections');
    expect([...known].filter(table => !carried.has(table) && !declared.has(table) && !outside.has(table)).sort()).toEqual([]);
  });

  // What still stops a complete transfer. An area leaves this list when the format carries it.
  it('says why each area of money is not carried yet', () => {
    expect(Object.fromEntries(Object.entries(BLOCKING_AREAS).map(([area, { reason }]) => [area, reason]))).toEqual({
      price_list_drafts: 'stays behind; apply or discard the price book at the source, or import its file again here',
      contract_templates: 'planned for a later minor, after the buckets, blocks and discounts they copy',
      marketplace_pricing: 'planned for a later minor; needs a way to bind the connections made at the destination',
    });
  });

  it('carries every table of an area it calls carried', () => {
    for (const [area, { tables }] of Object.entries(RETIRED_AREAS)) expect(tables.filter(table => !carried.has(table)), area).toEqual([]);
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

  it('never both carries a field and reports it left behind', () => {
    for (const [entity, { table, details }] of Object.entries(UNCARRIED_DETAILS)) {
      const mapped = new Set<string>(Object.values(WORKSPACE_MAPPING[entity as keyof typeof WORKSPACE_MAPPING]?.columns ?? {}));
      // Part of such a column can travel; `REMAINDERS` says which part is left.
      expect(Object.values(details).flat().filter(column => mapped.has(column) && !REMAINDERS[`${table}.${column}`]), entity).toEqual([]);
      expect(Object.keys(details).filter(detail => !Object.hasOwn(UNCARRIED_DETAIL_LABELS, detail)), entity).toEqual([]);
    }
  });

  it('gives each area that stays behind for good a reason of its own', () => {
    expect(Object.keys(STAY_BEHIND_REASONS).sort()).toEqual(['email_senders', 'extensions', 'monitoring_alerts', 'report_runs', 'webhooks']);
    expect(Object.keys(STAY_BEHIND_REASONS).filter(area => !Object.hasOwn(ACCEPTABLE_AREAS, area))).toEqual([]);
    expect(new Set(Object.values(STAY_BEHIND_REASONS)).size).toBe(5);
  });
});
