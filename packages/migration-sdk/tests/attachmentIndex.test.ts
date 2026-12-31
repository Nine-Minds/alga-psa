import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import { AmpPackageBuilder, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';
import fixture from './fixtures/workspace.json';

describe('attachment owner indexing', () => {
  it('uses indexed owner probes for many files and preserves missing-ZIP diagnostics', () => {
    const dir = mkdtempSync(join(tmpdir(), 'amp-attachments-mc3-'));
    const content = Buffer.from('conforming file content');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const path = join(dir, 'files.amp');
    const filePath = join(dir, 'blob');
    writeFileSync(filePath, content);
    const rows = sampleEntityRows();
    rows.files = Array.from({ length: 1500 }, (_, i) => ({ ...fixture.files[0], uploader_package_record_id: null, package_record_id: `file-${i}`, source_record_id: `file-${i}` }));
    rows.attachments = rows.files.map(file => ({ package_record_id: `attachment-${file.package_record_id}`, entity_type: 'files', entity_package_record_id: file.package_record_id, sha256, size: content.length }));
    const sqlite = process.getBuiltinModule('node:sqlite') as any;
    let spy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      new AmpPackageBuilder(path).write(sampleManifest(), rows, [{ filePath, sha256, size: content.length }]);
      const prepare = sqlite.DatabaseSync.prototype.prepare;
      let ownerPlan = '';
      spy = vi.spyOn(sqlite.DatabaseSync.prototype, 'prepare').mockImplementation(function(this: any, sql: any) {
        if (sql === 'SELECT count, size FROM amp_file_attachments WHERE id = ?') {
          ownerPlan = JSON.stringify(prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all('file-0'));
        }
        return prepare.call(this, sql);
      });
      expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [] });
      expect(ownerPlan).toContain('SEARCH amp_file_attachments USING PRIMARY KEY');
      expect(spy.mock.calls.some(([sql]: [unknown]) => /FROM attachments WHERE entity_type/.test(String(sql)))).toBe(false);
      spy.mockRestore();
      const zip = new AdmZip(path);
      zip.deleteFile(`attachments/${sha256.slice(0, 2)}/${sha256}`);
      zip.writeZip(path);
      const result = validateAmpPackage(path);
      expect(result.valid).toBe(false);
      // The bounded sample fills with row findings; the total must also count
      // the package-wide mismatch which the streaming implementation dropped.
      expect(result.diagnosticCount).toBe(1501);
      expect(result.diagnostics[0].message).toBe(`Attachment ${sha256} has no ZIP entry.`);
    } finally {
      spy?.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports both missing-entry and exact-index findings for a missing digest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'amp-missing-mc3-'));
    try {
      const filePath = join(dir, 'blob'), path = join(dir, 'missing.amp');
      const content = Buffer.from('conforming file content');
      const sha256 = createHash('sha256').update(content).digest('hex');
      writeFileSync(filePath, content);
      const rows = sampleEntityRows();
      rows.files = [{ ...fixture.files[0], uploader_package_record_id: null }];
      rows.attachments = [{ package_record_id: 'attachment', entity_type: 'files', entity_package_record_id: rows.files[0].package_record_id, sha256, size: content.length }];
      new AmpPackageBuilder(path).write(sampleManifest(), rows, [{ filePath, sha256, size: content.length }]);
      const zip = new AdmZip(path);
      zip.deleteFile(`attachments/${sha256.slice(0, 2)}/${sha256}`);
      zip.writeZip(path);
      expect(validateAmpPackage(path).diagnostics.map(issue => issue.message)).toEqual([
        `Attachment ${sha256} has no ZIP entry.`,
        'ZIP attachment entries do not exactly match the attachment index.',
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
