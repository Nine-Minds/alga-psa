import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const source = readFileSync(resolve(__dirname, 'phaseTaskImportActions.ts'), 'utf8');
const writes = readFileSync(resolve(__dirname, '../lib/recordsImport/projectTaskImportReferences.ts'), 'utf8');

describe('phase task import tenant-scoped query contract', () => {
  it('uses structural tenant scoping for import reference and status roots', () => {
    expect(source).toContain("tenantScopedTable(trx, 'project_status_mappings as psm', tenant)");
    expect(source).toContain("tenantScopedTable(trx, 'users', tenant)");
    expect(source).toContain("tenantScopedTable(trx, 'priorities', tenant)");
    expect(source).toContain("tenantScopedTable(trx, 'service_catalog', tenant)");
    expect(source).toContain("db.tenantJoin(statusMappingsQuery, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' })");
    expect(source).toContain("db.tenantJoin(statusMappingsQuery, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' })");
    expect(source).not.toContain("'psm.tenant': tenant");
    expect(source).not.toContain(".where('tenant', tenant)");
  });

  it('uses structural tenant scoping where the import reads and creates statuses', () => {
    expect(writes).toContain("db.table('project_status_mappings as psm').where({ 'psm.project_id': projectId })");
    expect(writes).toContain("db.tenantJoin(query, 'standard_statuses as ss', 'psm.standard_status_id', 'ss.standard_status_id', { type: 'left' })");
    expect(writes).toContain("db.tenantJoin(query, 'statuses as s', 'psm.status_id', 's.status_id', { type: 'left' })");
    expect(writes).toContain("db.table('statuses').where({ status_type: 'project_task' })");
    expect(writes).not.toMatch(/trx\((?!\))|\.where\(\{ tenant/);
  });
});
