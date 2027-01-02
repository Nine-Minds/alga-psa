import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AMP_220_COLUMNS, packageFormatVersion, workspaceFields, type AmpPackageRows } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';

const workDir = mkdtempSync(join(tmpdir(), 'amp-contract-line-cadence-anchor-'));
let counter = 0;
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

/** One contract line, with something in each field the package schema requires. */
function line(anchor: string | undefined) {
  const required = Object.fromEntries(Object.entries(workspaceFields('contract_lines')).filter(([, field]) => field.required)
    .map(([name, field]) => [name, ['integer', 'number', 'money', 'flag'].includes(field.kind) ? 0 : 'fixture']));
  return { package_record_id: 'line-1', source_record_id: 'line-1', external_identifier_namespace: 'fixture', ...required,
    ...(anchor === undefined ? {} : { cadence_anchor: anchor }) };
}
const holding = (...anchors: string[]) => ({ contract_lines: anchors.map(anchor => ({ cadence_anchor: anchor })) }) as unknown as AmpPackageRows;
const written = (anchor: string) => ({ contract_lines: [line(anchor)] }) as unknown as AmpPackageRows;

function build(rows: AmpPackageRows, version: string) {
  const path = join(workDir, `package-${counter += 1}.amp`);
  new AmpPackageBuilder(path).write({ ...sampleManifest(), format_version: version }, { ...sampleEntityRows(), ...rows });
  return path;
}

describe('the contract line cadence anchor', () => {
  it('is the one column of 2.20', () => {
    expect(AMP_220_COLUMNS).toEqual({ contract_lines: ['cadence_anchor'] });
  });

  it('stamps 2.20 only on a package in which a line anchors on its own start', () => {
    expect(packageFormatVersion({ contract_lines: [] })).toBe('2.13.0');
    expect(packageFormatVersion(holding('assignment', 'assignment'))).toBe('2.13.0');
    expect(packageFormatVersion({ contract_lines: [{}] })).toBe('2.13.0');
    expect(packageFormatVersion(holding('assignment', 'line'))).toBe('2.20.0');
    // The highest minor any row needs.
    expect(packageFormatVersion({ ...holding('line'), quote_items: [{ catalog_description_edited: 1 }] } as never)).toBe('2.20.0');
    expect(packageFormatVersion({ ...holding('assignment'), quote_items: [{ catalog_description_edited: 1 }] } as never)).toBe('2.17.0');
    expect(packageFormatVersion({ ...holding('line'), time_sheets: [{ reversal_reason: 'Wrong week' }] } as never)).toBe('2.20.0');
    expect(packageFormatVersion({ ...holding('assignment'), time_sheets: [{ reversal_reason: 'Wrong week' }] } as never)).toBe('2.19.0');
  });

  it('is refused in an older package that holds a line anchored on its own start', () => {
    expect(() => build(written('line'), '2.19.0')).toThrow('Column "contract_lines.cadence_anchor" requires AMP 2.20.0 or later.');
  });

  it('is left out of an older package whose lines anchor on the assignment', () => {
    const path = build(written('assignment'), '2.19.0');
    // The line's contract is not in the package; nothing else may be wrong, least of all the content hash.
    expect(validateAmpPackage(path).diagnostics.filter(d => d.code !== 'AMP_INVALID_REFERENCE')).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try { expect(reader.columnNames('contract_lines')).not.toContain('cadence_anchor'); } finally { reader.close(); }
  });

  it('is kept in a 2.20 package', () => {
    const path = build(written('line'), '2.20.0');
    expect(validateAmpPackage(path).diagnostics.filter(d => d.code !== 'AMP_INVALID_REFERENCE')).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try { expect(reader.columnNames('contract_lines')).toContain('cadence_anchor'); } finally { reader.close(); }
  });
});
