import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AMP_219_COLUMNS, packageFormatVersion, workspaceFields, type AmpPackageRows } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';

const workDir = mkdtempSync(join(tmpdir(), 'amp-time-sheet-reversal-'));
let counter = 0;
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

/** One time sheet, with something in each field the package schema requires. */
function sheet(reversed: boolean) {
  const required = Object.fromEntries(Object.entries(workspaceFields('time_sheets')).filter(([, field]) => field.required)
    .map(([name]) => [name, 'fixture']));
  return { package_record_id: 'sheet-1', source_record_id: 'sheet-1', external_identifier_namespace: 'fixture', ...required,
    ...(reversed ? { reversal_reason: 'entered in error', reversed_at: '2026-09-01T12:00:00Z', reversed_by_package_record_id: 'fixture' } : {}) };
}
const written = (reversed: boolean) => ({ time_sheets: [sheet(reversed)] }) as unknown as AmpPackageRows;

function build(rows: AmpPackageRows, version: string) {
  const path = join(workDir, `package-${counter += 1}.amp`);
  new AmpPackageBuilder(path).write({ ...sampleManifest(), format_version: version }, { ...sampleEntityRows(), ...rows });
  return path;
}

describe('the time sheet reversal audit', () => {
  it('is the three columns of 2.19', () => {
    expect(AMP_219_COLUMNS).toEqual({ time_sheets: ['reversal_reason', 'reversed_at', 'reversed_by_package_record_id'] });
  });

  it('stamps 2.19 only on a package in which a sheet was reversed', () => {
    expect(packageFormatVersion({})).toBe('2.13.0');
    expect(packageFormatVersion({ time_sheets: [{ reversal_reason: null, reversed_at: null, reversed_by_package_record_id: null }] })).toBe('2.13.0');
    expect(packageFormatVersion({ time_sheets: [{ reversed_at: '2026-09-01T12:00:00Z' }] })).toBe('2.19.0');
    // The highest minor any row needs.
    expect(packageFormatVersion({ time_sheets: [{ reversal_reason: 'x' }], workspaces: [{ default_tax_provider: 'avalara' }] } as never)).toBe('2.19.0');
  });

  it('is refused in an older package that holds a reversed sheet', () => {
    expect(() => build(written(true), '2.18.0')).toThrow('Column "time_sheets.reversal_reason" requires AMP 2.19.0 or later.');
  });

  it('is left out of an older package whose sheets were not reversed', () => {
    const path = build(written(false), '2.18.0');
    const reader = new AmpSqliteReader(path);
    try { expect(reader.columnNames('time_sheets')).not.toContain('reversal_reason'); } finally { reader.close(); }
  });

  it('is kept in a 2.19 package', () => {
    const path = build(written(true), '2.19.0');
    const reader = new AmpSqliteReader(path);
    try { expect(reader.columnNames('time_sheets')).toEqual(expect.arrayContaining(['reversal_reason', 'reversed_at', 'reversed_by_package_record_id'])); } finally { reader.close(); }
  });
});
