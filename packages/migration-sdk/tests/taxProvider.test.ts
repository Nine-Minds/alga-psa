import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AMP_216_COLUMNS, packageFormatVersion, workspaceFields, type AmpPackageRows, type AmpTable } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';

const workDir = mkdtempSync(join(tmpdir(), 'amp-tax-provider-'));
let counter = 0;
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const SETTINGS = Object.entries(AMP_216_COLUMNS).flatMap(([table, columns]) => columns.map(column => [table as AmpTable, column] as const));
/** One record of `table`, with something in each field the package schema requires. */
function holding(table: AmpTable, column: string, value: unknown) {
  const required = Object.fromEntries(Object.entries(workspaceFields(table)).filter(([, field]) => field.required)
    .map(([name, field]) => [name, ['integer', 'number', 'money', 'flag'].includes(field.kind) ? 0 : 'fixture']));
  return { [table]: [{ package_record_id: 'record-1', source_record_id: 'record-1', external_identifier_namespace: 'fixture', ...required, [column]: value }] } as unknown as AmpPackageRows;
}

function build(rows: AmpPackageRows, version: string) {
  const path = join(workDir, `package-${counter += 1}.amp`);
  new AmpPackageBuilder(path).write({ ...sampleManifest(), format_version: version }, { ...sampleEntityRows(), ...rows });
  return path;
}

describe('the tax provider settings', () => {
  it('are the five fields of 2.16', () => {
    expect(SETTINGS.map(([table, column]) => `${table}.${column}`).sort()).toEqual(['client_tax_settings.tax_provider', 'invoices.tax_provider',
      'services.provider_tax_code', 'workspaces.default_provider_tax_code', 'workspaces.default_tax_provider']);
  });

  it.each(SETTINGS)('stamp 2.16 on a package in which %s.%s holds a value, and on no other', (table, column) => {
    expect(packageFormatVersion(holding(table, column, 'none'))).toBe('2.16.0');
    expect(packageFormatVersion(holding(table, column, null))).toBe('2.13.0');
    // A newer minor than any other reason to stamp one.
    expect(packageFormatVersion({ ...holding(table, column, 'avalara'), documents: [{ audience: 'shared_it' }] } as never)).toBe('2.16.0');
  });

  it.each(SETTINGS)('are refused in an older package that holds %s.%s', (table, column) => {
    expect(() => build(holding(table, column, 'avalara'), '2.15.0')).toThrow(`Column "${table}.${column}" requires AMP 2.16.0 or later.`);
  });

  it('are left out of an older package that holds none', () => {
    const path = build({}, '2.13.0');
    expect(validateAmpPackage(path).diagnostics).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try { for (const [table, column] of SETTINGS) expect(reader.columnNames(table), table).not.toContain(column); } finally { reader.close(); }
  });
});
