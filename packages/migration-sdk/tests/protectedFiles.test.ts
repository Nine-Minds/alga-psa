import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AmpPackageRows } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';

const workDir = mkdtempSync(join(tmpdir(), 'amp-protected-'));
let counter = 0;
const nextPath = () => join(workDir, `package-${counter += 1}.amp`);
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const bytes = Buffer.from('held for the conversation');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const filePath = join(workDir, 'blob');
writeFileSync(filePath, bytes);

const protectedFile = () => ({ package_record_id: 'protected-file:f1', file_id: 'f1', conversation_id: 'c1', audience: 'organization_private',
  ticket_source_record_id: 't1', ticket_package_record_id: null, message_source_record_id: null, file_name: 'quote.pdf',
  media_type: 'application/pdf', sha256, size: bytes.length });
const attachment = (package_record_id: string) => ({ package_record_id, entity_type: 'tickets', entity_package_record_id: 'ticket-1001',
  file_name: 'quote.pdf', media_type: 'application/pdf', sha256, size: bytes.length });

function build(change: (rows: AmpPackageRows) => void, version = '2.14.0') {
  const rows = sampleEntityRows();
  rows.protected_files = [protectedFile()] as AmpPackageRows['protected_files'];
  change(rows);
  const path = nextPath();
  new AmpPackageBuilder(path).write({ ...sampleManifest(), format_version: version }, rows,
    [{ sha256, size: bytes.length, filePath }]);
  return path;
}

describe('protected files', () => {
  it('validates with its bytes and no record owner', () => {
    const path = build(() => undefined);
    expect(validateAmpPackage(path).diagnostics).toEqual([]);
    const reader = new AmpSqliteReader(path);
    try { expect(reader.attachmentDigests()).toEqual([sha256]); } finally { reader.close(); }
  });

  it('allows the same bytes in an ordinary attachment of its own', () => {
    expect(validateAmpPackage(build(rows => { rows.attachments = [attachment('ordinary-upload')]; })).diagnostics).toEqual([]);
  });

  it.each(['protected-file:f1', 'file-content:f1', 'conversation-file:f1'])('refuses it relabelled as the attachment %s', (id) => {
    const path = build(rows => { rows.attachments = [attachment(id)]; });
    expect(validateAmpPackage(path).diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_REFERENCE', table: 'attachments' }));
  });

  it('refuses the reserved id even when the protected row was removed', () => {
    const path = build(rows => { rows.protected_files = []; rows.attachments = [attachment('protected-file:f1')]; });
    expect(validateAmpPackage(path).diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_REFERENCE', table: 'attachments' }));
  });

  it.each([
    ['audience', { audience: 'public' }],
    ['package_record_id', { file_id: 'f2' }],
    ['ticket_package_record_id', { ticket_package_record_id: 'ticket-absent' }],
  ])('refuses a row with a bad %s', (field, change) => {
    const path = build(rows => { rows.protected_files = [{ ...protectedFile(), ...change }] as AmpPackageRows['protected_files']; });
    expect(validateAmpPackage(path).diagnostics).toContainEqual(expect.objectContaining({ table: 'protected_files', field }));
  });

  it('is left out of a package built for an earlier version only when it is empty', () => {
    const older = build(rows => { rows.protected_files = []; rows.attachments = [attachment('ordinary-upload')]; }, '2.13.0');
    expect(validateAmpPackage(older).diagnostics).toEqual([]);
    const reader = new AmpSqliteReader(older);
    try { expect(reader.tableNames()).not.toContain('protected_files'); } finally { reader.close(); }
    expect(() => build(() => undefined, '2.13.0')).toThrow();
  });
});
