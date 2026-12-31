import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AMP_217_COLUMNS, packageFormatVersion, workspaceFields, type AmpPackageRows } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';

const workDir = mkdtempSync(join(tmpdir(), 'amp-quote-description-edited-'));
let counter = 0;
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

/** One quote line, with something in each field the package schema requires. */
function line(edited: boolean | undefined) {
  const required = Object.fromEntries(Object.entries(workspaceFields('quote_items')).filter(([, field]) => field.required)
    .map(([name, field]) => [name, ['integer', 'number', 'money', 'flag'].includes(field.kind) ? 0 : 'fixture']));
  return { package_record_id: 'line-1', source_record_id: 'line-1', external_identifier_namespace: 'fixture', ...required,
    ...(edited === undefined ? {} : { catalog_description_edited: edited ? 1 : 0 }) };
}
const holding = (...edited: boolean[]) => ({ quote_items: edited.map(value => ({ ...line(value), catalog_description_edited: value })) }) as unknown as AmpPackageRows;
const written = (edited: boolean) => ({ quote_items: [line(edited)] }) as unknown as AmpPackageRows;

function build(rows: AmpPackageRows, version: string) {
  const path = join(workDir, `package-${counter += 1}.amp`);
  new AmpPackageBuilder(path).write({ ...sampleManifest(), format_version: version }, { ...sampleEntityRows(), ...rows });
  return path;
}

describe('the quote line description flag', () => {
  it('is the one column of 2.17', () => {
    expect(AMP_217_COLUMNS).toEqual({ quote_items: ['catalog_description_edited'] });
  });

  it('stamps 2.17 only on a package in which a line was edited', () => {
    expect(packageFormatVersion({})).toBe('2.13.0');
    expect(packageFormatVersion({ quote_items: [] })).toBe('2.13.0');
    expect(packageFormatVersion(holding(false, false))).toBe('2.13.0');
    expect(packageFormatVersion(holding(false, true))).toBe('2.17.0');
    // As an export writes it.
    expect(packageFormatVersion({ quote_items: [{ catalog_description_edited: 0 }, { catalog_description_edited: 1 }] })).toBe('2.17.0');
    expect(packageFormatVersion({ quote_items: [{ catalog_description_edited: 0 }] })).toBe('2.13.0');
    // The highest minor any row needs.
    expect(packageFormatVersion({ ...holding(true), workspaces: [{ default_tax_provider: 'avalara' }] } as never)).toBe('2.17.0');
    expect(packageFormatVersion({ ...holding(false), workspaces: [{ default_tax_provider: 'avalara' }] } as never)).toBe('2.16.0');
  });

  it('is refused in an older package that holds an edited line', () => {
    expect(() => build(written(true), '2.16.0')).toThrow('Column "quote_items.catalog_description_edited" requires AMP 2.17.0 or later.');
  });

  it('is left out of an older package whose lines were not edited', () => {
    const path = build(written(false), '2.16.0');
    // The line's quote is not in the package; nothing else may be wrong, least of all the content hash.
    expect(validateAmpPackage(path).diagnostics.filter(d => d.code !== 'AMP_INVALID_REFERENCE')).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try { expect(reader.columnNames('quote_items')).not.toContain('catalog_description_edited'); } finally { reader.close(); }
  });

  it('is kept in a 2.17 package', () => {
    const path = build(written(true), '2.17.0');
    // The line's quote is not in the package; nothing else may be wrong, least of all the content hash.
    expect(validateAmpPackage(path).diagnostics.filter(d => d.code !== 'AMP_INVALID_REFERENCE')).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try { expect(reader.columnNames('quote_items')).toContain('catalog_description_edited'); } finally { reader.close(); }
  });
});
