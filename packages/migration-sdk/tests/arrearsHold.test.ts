import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AMP_219_COLUMNS, carriesArrearsHold, packageFormatVersion, workspaceFields, type AmpPackageRows } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';

const workDir = mkdtempSync(join(tmpdir(), 'amp-arrears-hold-'));
let counter = 0;
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

/** One assignment, with something in each field the package schema requires. */
function assignment(values: Record<string, string>) {
  const required = Object.fromEntries(Object.entries(workspaceFields('client_contracts')).filter(([, field]) => field.required)
    .map(([name, field]) => [name, ['integer', 'number', 'money', 'flag'].includes(field.kind) ? 0 : 'fixture']));
  return { client_contracts: [{ package_record_id: 'assignment-1', source_record_id: 'assignment-1', external_identifier_namespace: 'fixture', ...required, ...values }] } as unknown as AmpPackageRows;
}

function build(rows: AmpPackageRows, version: string) {
  const path = join(workDir, `package-${counter += 1}.amp`);
  new AmpPackageBuilder(path).write({ ...sampleManifest(), format_version: version }, { ...sampleEntityRows(), ...rows });
  return path;
}

describe('the arrears hold cutoff', () => {
  it('is the one column of 2.19', () => {
    expect(AMP_219_COLUMNS).toEqual({ client_contracts: ['arrears_hold_through'] });
    expect(workspaceFields('client_contracts').arrears_hold_through).toEqual({ kind: 'date' });
  });

  it('stamps 2.19 on a package in which an assignment has an end date or a cutoff', () => {
    expect(packageFormatVersion({ client_contracts: [] })).toBe('2.13.0');
    expect(packageFormatVersion(assignment({}))).toBe('2.13.0');
    // An importer tells a producer that knows the cutoff from one that does not by this.
    expect(packageFormatVersion(assignment({ ends_on: '2026-01-15' }))).toBe('2.19.0');
    expect(packageFormatVersion(assignment({ arrears_hold_through: '2027-01-01' }))).toBe('2.19.0');
    // The highest minor any row needs.
    expect(packageFormatVersion({ ...assignment({ ends_on: '2026-01-15' }), quote_decisions: [{ snapshot_content: '{}' }] } as never)).toBe('2.19.0');
    expect(['2.13.0', '2.18.0', '2.19.0', '2.20.0'].map(carriesArrearsHold)).toEqual([false, false, true, true]);
  });

  it('is refused in an older package that holds a cutoff, and left out of one that does not', () => {
    expect(() => build(assignment({ arrears_hold_through: '2027-01-01' }), '2.18.0'))
      .toThrow('Column "client_contracts.arrears_hold_through" requires AMP 2.19.0 or later.');
    const reader = new AmpSqliteReader(build(assignment({ ends_on: '2026-01-15' }), '2.18.0'));
    try { expect(reader.columnNames('client_contracts')).not.toContain('arrears_hold_through'); } finally { reader.close(); }
  });

  it('is kept in a 2.19 package', () => {
    const path = build(assignment({ arrears_hold_through: '2027-01-01' }), '2.19.0');
    // The assignment's client and contract are not in the package; nothing else may be wrong.
    expect(validateAmpPackage(path).diagnostics.filter(d => d.code !== 'AMP_INVALID_REFERENCE')).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try { expect(reader.allRows('client_contracts')[0].arrears_hold_through).toBe('2027-01-01'); } finally { reader.close(); }
  });
});
