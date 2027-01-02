import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AMP_220_COLUMNS, packageFormatVersion, workspaceFields, type AmpPackageRows } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';

const workDir = mkdtempSync(join(tmpdir(), 'amp-prepaid-block-price-provenance-'));
let counter = 0;
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

/** One prepaid block term, with something in each field the package schema requires. */
function block(price: number | null, provenance: string | null) {
  const required = Object.fromEntries(Object.entries(workspaceFields('prepaid_block_terms')).filter(([, field]) => field.required)
    .map(([name, field]) => [name, ['integer', 'number', 'money', 'flag'].includes(field.kind) ? 0 : 'fixture']));
  return { package_record_id: 'block-1', source_record_id: 'block-1', external_identifier_namespace: 'fixture', ...required,
    price_minor: price, price_provenance: provenance };
}
const holding = (price: number | null, provenance: string | null) => ({ prepaid_block_terms: [block(price, provenance)] }) as unknown as AmpPackageRows;

function build(rows: AmpPackageRows, version: string) {
  const path = join(workDir, `package-${counter += 1}.amp`);
  new AmpPackageBuilder(path).write({ ...sampleManifest(), format_version: version }, { ...sampleEntityRows(), ...rows });
  return path;
}

describe('the prepaid block price provenance', () => {
  it('is the one column of 2.20, on every kind of prepaid block', () => {
    expect(AMP_220_COLUMNS).toEqual({
      prepaid_block_terms: ['price_provenance'],
      contract_template_prepaid_blocks: ['price_provenance'],
      contract_line_preset_prepaid_blocks: ['price_provenance'],
    });
    for (const entity of Object.keys(AMP_220_COLUMNS) as Array<'prepaid_block_terms'>) {
      // A block that follows the catalog has no price of its own.
      expect(workspaceFields(entity).price_minor.required, entity).toBeFalsy();
    }
  });

  it('stamps 2.20 only on a package in which a block does not bill a stored, unreviewed price', () => {
    expect(packageFormatVersion(holding(1000, 'unreviewed'))).toBe('2.13.0');
    expect(packageFormatVersion(holding(1000, null))).toBe('2.13.0');
    expect(packageFormatVersion(holding(1000, 'custom'))).toBe('2.20.0');
    expect(packageFormatVersion(holding(null, 'inherited'))).toBe('2.20.0');
    expect(packageFormatVersion({ contract_line_preset_prepaid_blocks: [{ price_minor: null, price_provenance: 'inherited' }] })).toBe('2.20.0');
    expect(packageFormatVersion({ contract_template_prepaid_blocks: [{ price_minor: 500, price_provenance: 'custom' }] })).toBe('2.20.0');
    // The highest minor any row needs.
    expect(packageFormatVersion({ ...holding(1000, 'custom'), quote_items: [{ catalog_description_edited: 1 }] } as never)).toBe('2.20.0');
  });

  it('is refused in an older package that holds a block priced by hand', () => {
    expect(() => build(holding(1000, 'custom'), '2.19.0')).toThrow('Column "prepaid_block_terms.price_provenance" requires AMP 2.20.0 or later.');
  });

  it('is left out of an older package whose blocks are unreviewed', () => {
    const path = build(holding(1000, 'unreviewed'), '2.19.0');
    // The block's line is not in the package; nothing else may be wrong, least of all the content hash.
    expect(validateAmpPackage(path).diagnostics.filter(d => d.code !== 'AMP_INVALID_REFERENCE')).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try { expect(reader.columnNames('prepaid_block_terms')).not.toContain('price_provenance'); } finally { reader.close(); }
  });

  it('is kept in a 2.20 package, with a block that has no price', () => {
    const path = build(holding(null, 'inherited'), '2.20.0');
    expect(validateAmpPackage(path).diagnostics.filter(d => d.code !== 'AMP_INVALID_REFERENCE')).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try {
      expect(reader.columnNames('prepaid_block_terms')).toContain('price_provenance');
      expect(reader.allRows('prepaid_block_terms')).toEqual([expect.objectContaining({ price_minor: null, price_provenance: 'inherited' })]);
    } finally { reader.close(); }
  });
});
