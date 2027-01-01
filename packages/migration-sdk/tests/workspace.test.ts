import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AMP_CORE_DETAIL_FIELDS, AMP_ENTITY_TABLES, AMP_LIMITS, type AmpPackageRows } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';
import fixture from './fixtures/workspace.json';

function workspace() { return { ...sampleEntityRows(), ...structuredClone(fixture) } as AmpPackageRows; }
function packageWith(rows: AmpPackageRows, check: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'amp-conformance-'));
  try {
    const content = Buffer.from('conforming file content'), path = join(dir, 'workspace.amp'), filePath = join(dir, 'file');
    const sha256 = createHash('sha256').update(content).digest('hex');
    writeFileSync(filePath, content);
    rows.attachments = [{ package_record_id: 'attachment-example', entity_type: 'files', entity_package_record_id: 'files-example', sha256, size: content.length }];
    new AmpPackageBuilder(path).write(sampleManifest(), rows, [{ filePath, sha256, size: content.length }]);
    check(path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const KIND_VALUES = { text: 'example', flag: 1, integer: 3, date: '2026-11-01', timestamp: '2026-11-01T00:00:00Z', money: 1250, currency: 'USD' } as const;
/** Every field 2.10 added to a core record, filled in; references name the one row of their target. */
function withCoreDetails(rows: AmpPackageRows) {
  for (const [entity, fields] of Object.entries(AMP_CORE_DETAIL_FIELDS)) for (const [column, field] of Object.entries(fields)) {
    Object.assign((rows as Record<string, object[]>)[entity][0], { [column]: field.kind === 'reference'
      ? (rows as Record<string, Array<{ package_record_id: string }>>)[field.target][0].package_record_id : KIND_VALUES[field.kind as keyof typeof KIND_VALUES] });
  }
  return rows;
}
describe('neutral workspace conformance', () => {
  it('carries the details of the core records, a contact who is their own manager included', () => {
    const rows = withCoreDetails(workspace());
    packageWith(rows, path => {
      expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [] });
      const reader = new AmpSqliteReader(path);
      try {
        for (const entity of Object.keys(AMP_CORE_DETAIL_FIELDS) as Array<keyof typeof AMP_CORE_DETAIL_FIELDS>) {
          expect(reader.allRows(entity)[0]).toMatchObject((rows as Record<string, object[]>)[entity][0]);
        }
      } finally { reader.close(); }
    });
    Object.assign(rows.contacts![0], { manager_package_record_id: 'missing' });
    Object.assign(rows.tickets![0], { escalated: 2 });
    packageWith(rows, path => {
      const { diagnostics } = validateAmpPackage(path);
      expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_REFERENCE', table: 'contacts' }));
      expect(diagnostics).toContainEqual(expect.objectContaining({ table: 'tickets', field: 'escalated' }));
    });
  });
  it('round trips every allowlisted domain and file bytes through the public SDK', () => {
    packageWith(workspace(), path => {
      expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [] });
      const reader = new AmpSqliteReader(path);
      try {
        for (const table of AMP_ENTITY_TABLES) expect(reader.rowCount(table)).toBe(1);
        expect(reader.allRows('contact_phones')[0].number).toBe('+0012345');
        expect(reader.allRows('asset_facts')[0].number).toBe(1.5);
        expect(reader.allRows('work_items')[0].phase_package_record_id).toBe('project_phases-example');
        expect(reader.allRows('workflow_versions')[0].definition).toBe('{"content": "example"}');
        const sha = String(reader.allRows('attachments')[0].sha256);
        expect(readFileSync(reader.attachmentPath(sha)!)).toEqual(Buffer.from('conforming file content'));
      } finally { reader.close(); }
    });
  });
  it('lets a folder name its record, stand without one, or outlive it', () => {
    for (const [target, valid] of [
      [{ target_type: null, target_id: null }, true], [{}, true], [{ target_type: 'tickets', target_id: 'not-in-the-package' }, true],
      [{ target_type: 'tickets', target_id: null }, false], [{ target_type: null, target_id: 'tickets-example' }, false], [{ target_type: 'ticket', target_id: 'tickets-example' }, false],
    ] as const) {
      const rows = workspace();
      const { target_type: _type, target_id: _id, ...folder } = rows.document_folders![0];
      rows.document_folders = [{ ...folder, ...target }] as typeof rows.document_folders;
      packageWith(rows, path => expect(validateAmpPackage(path).valid, JSON.stringify(target)).toBe(valid));
    }
    // Six whole packages built and validated: past the 5 s default on a loaded runner.
  }, 30_000);
  it('carries a deeply nested workflow graph and a large editor document, and names what is over the limit', () => {
    const deep = (depth: number): unknown => (depth === 0 ? 'step' : { next: [deep(depth - 1)] });
    const rows = workspace();
    rows.workflow_versions![0].definition = JSON.stringify(deep(20));
    rows.document_blocks![0].blocks = JSON.stringify([{ type: 'paragraph', text: 'x'.repeat(AMP_LIMITS.extensionJsonBytes * 2) }]);
    packageWith(rows, path => expect(validateAmpPackage(path)).toMatchObject({ valid: true, diagnostics: [] }));

    const over = workspace();
    over.workflow_versions![0].definition = JSON.stringify(deep(AMP_LIMITS.contentJsonDepth + 2));
    packageWith(over, path => {
      const result = validateAmpPackage(path);
      expect(result.valid).toBe(false);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({ code: 'AMP_LIMIT_EXCEEDED', table: 'workflow_versions', field: 'definition' })
      );
      expect(result.diagnostics[0].message).toContain(String(AMP_LIMITS.contentJsonDepth));
    });
  });
  it('rejects invalid cross-domain ownership and invalid workspace values', () => {
    const rows = workspace();
    rows.work_items![0].phase_package_record_id = 'missing-phase';
    rows.document_folders![0].parent_package_record_id = 'document_folders-example';
    rows.time_records![0].starts_at = 'not-a-timestamp';
    rows.time_entries![0].starts_at = '2026-02-11';
    rows.time_entries![0].ends_at = '2026-02-12';
    rows.document_blocks![0].blocks = '{broken-json';
    rows.document_links![0].target_id = 'missing-target';
    rows.documents![0].body = '[missing](amp://files/unknown/download)';
    packageWith(rows, path => {
      const result = validateAmpPackage(path);
      expect(result.valid).toBe(false);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_REFERENCE', table: 'document_folders' }));
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_REFERENCE', table: 'work_items' }));
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_VALUE', table: 'time_records', field: 'starts_at' }));
      for (const field of ['starts_at', 'ends_at']) {
        expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_VALUE', table: 'time_entries', field }));
      }
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_VALUE', field: 'blocks' }));
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_REFERENCE', table: 'document_links' }));
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_REFERENCE', table: 'documents', field: 'body' }));
    });
  });
});
