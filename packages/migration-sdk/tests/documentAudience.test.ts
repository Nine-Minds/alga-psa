import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AMP_DOCUMENT_AUDIENCES, type AmpPackageRows } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';

const workDir = mkdtempSync(join(tmpdir(), 'amp-audience-'));
let counter = 0;
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

function build(audience: unknown, version = '2.15.0') {
  const record = (id: string) => ({ package_record_id: id, source_record_id: id, external_identifier_namespace: 'fixture', name: 'Runbook', client_visible: 0, audience });
  const rows = { ...sampleEntityRows(), documents: [record('document-1')], document_folders: [{ ...record('folder-1'), path: '/Runbook' }] } as unknown as AmpPackageRows;
  const path = join(workDir, `package-${counter += 1}.amp`);
  new AmpPackageBuilder(path).write({ ...sampleManifest(), format_version: version }, rows);
  return path;
}

describe('the audience of documents and folders', () => {
  it.each([null, ...AMP_DOCUMENT_AUDIENCES])('accepts %s', audience => {
    expect(validateAmpPackage(build(audience)).diagnostics).toEqual([]);
  });

  it.each(['everyone', '', 'REQUESTER'])('refuses the unknown value "%s"', audience => {
    const result = validateAmpPackage(build(audience));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual(['documents', 'document_folders'].map(table => expect.objectContaining({ code: 'AMP_INVALID_VALUE', table, field: 'audience' })));
  });

  it('is left out of a package of an earlier version only when no record names one', () => {
    const older = build(null, '2.13.0');
    expect(validateAmpPackage(older).diagnostics).toEqual([]);
    const reader = new AmpSqliteReader(older);
    try { for (const table of ['documents', 'document_folders'] as const) expect(reader.columnNames(table)).not.toContain('audience'); } finally { reader.close(); }
    expect(() => build('shared_it', '2.14.0')).toThrow('requires AMP 2.15.0 or later');
  });
});
