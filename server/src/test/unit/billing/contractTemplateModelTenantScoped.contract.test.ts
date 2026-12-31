import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '../../../../..');
const modelPath = 'packages/billing/src/models/contractTemplate.ts';

function readModel(): string {
  return fs.readFileSync(path.join(repoRoot, modelPath), 'utf8');
}

describe('contract template model tenant-scoped query contract', () => {
  it('uses structural tenant scoping for template reads, mutations, and cleanup roots', () => {
    const source = readModel();

    expect(source).toContain("import { createTenantKnex, tenantDb } from '@alga-psa/db';");
    expect(source).toContain('function tenantScopedTable(');
    expect(source).toContain('tenantDb(conn, tenant).table(table)');

    [
      'contract_templates',
      'contract_template_lines as lines',
      'contract_template_pricing_schedules',
      'contract_template_prices',
      'contract_template_price_sets',
      'contract_template_line_service_configuration',
      'contract_template_line_service_bucket_config',
      'contract_template_line_service_fixed_config',
      'contract_template_line_service_hourly_config',
      'contract_template_line_service_usage_config',
      'contract_template_line_services',
      'contract_template_line_defaults',
      'contract_template_line_terms',
      'contract_template_line_fixed_config',
      'contract_template_lines',
    ].forEach((table) => {
      expect(source).toMatch(new RegExp(`tenantScopedTable\\((?:knex|trx), tenant, '${table}'\\)`));
    });

    expect(source).not.toMatch(/\.where\(\{\s*tenant[,}]/);
    expect(source).not.toMatch(/\.where\(\{\s*'[^']*\.tenant':\s*tenant/);
    expect(source).not.toMatch(/\.where\(['"]tenant['"],\s*tenant\)/);
  });

  it('checks live dependencies in the tenant before deleting unused wizard lines', () => {
    expect(readModel()).toContain('deleteWizardBackingLines(trx, tenant, lineIds, template.created_at)');
    const source = fs.readFileSync(
      path.join(repoRoot, 'packages/billing/src/lib/billing/templateLineDeletion.ts'), 'utf8',
    );
    expect(source).toContain('const db = tenantDb(trx, tenant)');
    expect(source).toContain("db.table('contract_template_line_services')");
    expect(source).toMatch(/db\.table\('contract_lines'\)\s*\.whereIn\('contract_line_id', lineIds\)/);

    const dependencies = source.match(/for \(const table of \[(\s*'contract_line_services'[^\]]+)\]\)/)?.[1];
    for (const table of [
      'contract_line_services',
      'contract_line_service_configuration',
      'contract_line_service_defaults',
      'time_entries',
    ]) {
      expect(dependencies).toContain(`'${table}'`);
    }
    expect(source).toContain("db.table(table).whereIn('contract_line_id', [...unused]).distinct().pluck('contract_line_id')");
    expect(source).toContain('for (const id of used) unused.delete(id)');
    expect(source).toContain("db.table('contract_lines').whereIn('contract_line_id', [...unused]).delete()");
  });
});
