import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AMP_220_COLUMNS, AMP_COMPATIBILITY, packageFormatVersion, workspaceFields, type AmpPackageRows } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';

const workDir = mkdtempSync(join(tmpdir(), 'amp-software-installation-'));
let counter = 0;
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const identity = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'fixture' });
/** One installed program, with the device and title it names. */
function inventory(values: { architecture?: string | null; last_installed_at?: string | null }) {
  const sample = sampleEntityRows();
  return {
    ...sample,
    assets: [...(sample.assets ?? []), { ...identity('device'), name: 'Workstation', organization_package_record_id: sample.organizations![0].package_record_id }],
    software: [...(sample.software ?? []), { ...identity('app'), name: 'Runtime' }],
    software_installations: [...(sample.software_installations ?? []), { ...identity('install'), asset_package_record_id: 'device', software_package_record_id: 'app', ...values }],
  } as unknown as AmpPackageRows;
}
const holding = { architecture: 'arm64', last_installed_at: '2026-11-01T12:00:00.000Z' };

function build(rows: AmpPackageRows, version = packageFormatVersion(rows)) {
  const path = join(workDir, `package-${counter += 1}.amp`);
  new AmpPackageBuilder(path).write({ ...sampleManifest(), format_version: version }, rows);
  return path;
}

function read(path: string) {
  const reader = new AmpSqliteReader(path);
  try {
    return { version: reader.manifestRows()[0].format_version, columns: reader.columnNames('software_installations') };
  } finally { reader.close(); }
}

describe('software installation fields in AMP', () => {
  it('are the columns of 2.20', () => {
    expect(AMP_220_COLUMNS).toEqual({ software_installations: ['architecture', 'last_installed_at'] });
  });

  it('stamp 2.20 only on a package that holds one of them, above every lower minor', () => {
    expect(packageFormatVersion(inventory({}))).toBe('2.13.0');
    expect(packageFormatVersion(inventory({ architecture: null, last_installed_at: null }))).toBe('2.13.0');
    expect(packageFormatVersion(inventory({ architecture: 'arm64' }))).toBe('2.20.0');
    expect(packageFormatVersion(inventory({ last_installed_at: holding.last_installed_at }))).toBe('2.20.0');
    expect(packageFormatVersion({ ...inventory(holding), quote_decisions: [{ snapshot_content: '{}' }] } as never)).toBe('2.20.0');
  });

  it('leaves the column layout of a package without them as it was', () => {
    const without = inventory({});
    const path = build(without);
    expect(validateAmpPackage(path).diagnostics).toEqual([]);
    const { version, columns } = read(path);
    expect(version).toBe('2.13.0');
    expect(columns).not.toContain('architecture');
    expect(columns).not.toContain('last_installed_at');
  });

  it('carries the values in a 2.20 package and refuses to drop them from an older one', () => {
    const path = build(inventory(holding));
    expect(validateAmpPackage(path).diagnostics).toEqual([]);
    expect(read(path)).toMatchObject({ version: '2.20.0', columns: expect.arrayContaining(['architecture', 'last_installed_at']) });
    expect(() => build(inventory(holding), '2.19.0'))
      .toThrow('Column "software_installations.architecture" requires AMP 2.20.0 or later.');
  });

  it('keeps both the time sheet reversal and the software values in one 2.20 package', () => {
    const reversal = { reversal_reason: 'entered in error', reversed_at: '2026-09-01T12:00:00Z', reversed_by_package_record_id: 'fixture' };
    const filled = (table: 'time_sheets' | 'time_periods' | 'people', id: string) => ({ ...identity(id),
      ...Object.fromEntries(Object.entries(workspaceFields(table)).filter(([, field]) => field.required).map(([name]) => [name, 'fixture'])) });
    // The sheet's period, and the person who owns the sheet and reversed it.
    const people = [...(sampleEntityRows().people ?? []), filled('people', 'fixture')];
    const time_periods = [filled('time_periods', 'fixture')];
    const time_sheets = [{ ...filled('time_sheets', 'sheet'), ...reversal }];
    // A reversal alone does not need the software minor.
    expect(packageFormatVersion({ ...inventory({}), time_sheets } as never)).toBe('2.19.0');
    const rows = { ...inventory(holding), people, time_periods, time_sheets } as unknown as AmpPackageRows;
    expect(packageFormatVersion(rows)).toBe('2.20.0');
    const path = build(rows);
    expect(validateAmpPackage(path).diagnostics).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.manifestRows()[0].format_version).toBe('2.20.0');
      expect(reader.allRows('time_sheets')).toEqual([expect.objectContaining(reversal)]);
      expect(reader.allRows('software_installations')).toEqual(expect.arrayContaining([expect.objectContaining(holding)]));
    } finally { reader.close(); }
  });

  it('opens packages of older minors', () => {
    for (const version of ['2.10.0', '2.11.0', '2.13.0', '2.18.0', '2.19.0']) {
      expect(validateAmpPackage(build(inventory({}), version)).diagnostics, version).toEqual([]);
    }
  }, 30_000);

  it('tells a reader that stops at 2.19 that the package is newer', () => {
    const path = build(inventory(holding));
    const compatibility = AMP_COMPATIBILITY as { supportedMinor: number };
    const supported = compatibility.supportedMinor;
    compatibility.supportedMinor = 19;
    try {
      expect(validateAmpPackage(path).diagnostics).toEqual([expect.objectContaining({
        code: 'AMP_UNSUPPORTED_VERSION',
        message: 'Format version 2.20.0 is newer than the highest supported 2.19.x.',
      })]);
    } finally { compatibility.supportedMinor = supported; }
  });
});
