import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { AMP_LIMITS } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleManifest, validateAmpPackage } from '../src';

it('T017 accepts an entity beyond 500,000 rows and enforces both new count boundaries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'amp-limits-mc3-'));
  const path = join(dir, 'large.amp');
  const builder = new AmpPackageBuilder(path).begin(sampleManifest());
  try {
    for (let offset = 0; offset < 500_001; offset += 1000) {
      const rows = Array.from({ length: Math.min(1000, 500_001 - offset) }, (_, n) => ({
        package_record_id: String(offset + n), source_record_id: String(offset + n),
        external_identifier_namespace: 'limits', name: 'Organization',
      }));
      builder.appendRows('organizations', rows);
    }
    builder.finalize();
    const result = validateAmpPackage(path);
    expect(result.valid, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.rowCounts.organizations).toBe(500_001);
    expect(AMP_LIMITS.rowsPerEntity).toBe(5_000_000);
    expect(AMP_LIMITS.rowsPerPackage).toBe(20_000_000);
    expect(AMP_LIMITS.packageBytes).toBe(1024 ** 3);
    // SQL COUNT is the validator's seam: exercise the new ceilings without
    // allocating twenty million test records in every SDK unit run.
    const count = vi.spyOn(AmpSqliteReader.prototype, 'rowCount').mockImplementation(table => table === 'organizations' ? AMP_LIMITS.rowsPerEntity + 1 : 0);
    try {
      expect(validateAmpPackage(path).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'AMP_LIMIT_EXCEEDED', table: 'organizations' })]));
      count.mockImplementation(table => ['organizations', 'contacts', 'tickets', 'assets', 'products'].includes(table) ? AMP_LIMITS.rowsPerEntity : 0);
      expect(validateAmpPackage(path).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'AMP_LIMIT_EXCEEDED', message: 'Package has 25000000 entity rows; the limit is 20000000.' })]));
    } finally { count.mockRestore(); }
  } finally { builder.abort(); rmSync(dir, { recursive: true, force: true }); }
}, 180_000);
