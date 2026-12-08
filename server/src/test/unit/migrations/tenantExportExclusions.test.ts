import { describe, expect, it } from 'vitest';
import { summarizeExclusions } from '@/lib/migrations/tenantExportJob';
import type { WorkspaceExclusionNote } from '@/lib/migrations/workspaceExport';
import { EXPORT_EXCLUSION_COPY, exportExclusionDetailMessage } from '@/components/settings/migrations/migrationUi';

const note = (overrides: Partial<WorkspaceExclusionNote> & Pick<WorkspaceExclusionNote, 'packageRecordId' | 'code'>): WorkspaceExclusionNote => ({
  reason: 'deferred',
  detail: 'server prose',
  ...overrides,
}) as WorkspaceExclusionNote;

/**
 * What the Exports screen shows under "Left out of this export" has to be a
 * statement in the admin's language, not the English prose the package carries.
 */
describe('exclusions as the exports screen reads them', () => {
  it('carries the code and values of a structured note', () => {
    const notes = new Map<string, WorkspaceExclusionNote>([
      ['workspace-exclusion-0', note({ packageRecordId: 'workspace-exclusion-0', code: 'FIELDS_NOT_PROVISIONED', entity: 'time_records', fields: 'tax_region' })],
    ]);
    expect(
      summarizeExclusions(
        [{ package_record_id: 'workspace-exclusion-0', reason: 'deferred', detail: 'time_records: this installation does not provision fields tax_region.' }],
        notes
      )
    ).toEqual([
      {
        reason: 'deferred',
        detail: 'time_records: this installation does not provision fields tax_region.',
        code: 'FIELDS_NOT_PROVISIONED',
        entity: 'time_records',
        fields: 'tax_region',
      },
    ]);
  });

  it('recognises the exclusions declared by their stable package ids', () => {
    const summarized = summarizeExclusions(
      [
        { package_record_id: 'credential-vault-excluded', reason: 'secret', detail: 'Credential vault material…' },
        { package_record_id: 'files-not-requested', reason: 'deferred', detail: 'File content was not requested…' },
        { package_record_id: 'unreadable-file:abc', reason: 'attachment_unreadable', detail: 'A tenant file was unreadable…' },
      ],
      new Map()
    );
    expect(summarized.map(exclusion => exclusion.code)).toEqual(['CREDENTIALS', 'FILES_NOT_REQUESTED', 'FILE_UNREADABLE']);
  });

  // Ten unreadable files are one statement with a count, not ten identical lines.
  it('collapses repeated statements and counts them', () => {
    const summarized = summarizeExclusions(
      [
        { package_record_id: 'unreadable-file:a', reason: 'attachment_unreadable', detail: 'A tenant file was unreadable…' },
        { package_record_id: 'unreadable-file:b', reason: 'attachment_unreadable', detail: 'A tenant file was unreadable…' },
        { package_record_id: 'unreadable-file:c', reason: 'attachment_unreadable', detail: 'A tenant file was unreadable…' },
      ],
      new Map()
    );
    expect(summarized).toHaveLength(1);
    expect(summarized[0].occurrences).toBe(3);
  });

  it('keeps an exclusion it has no code for, prose and all', () => {
    const summarized = summarizeExclusions(
      [{ package_record_id: 'something-new', reason: 'deferred', detail: 'A future producer said something new.' }],
      new Map()
    );
    expect(summarized).toEqual([{ reason: 'deferred', detail: 'A future producer said something new.' }]);
  });
});

describe('the sentence an admin reads', () => {
  const translate = ((key: string, options?: Record<string, unknown>) => {
    const fallback = String(options?.defaultValue ?? key);
    return fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
  }) as never;

  it('translates every code the exporter can emit', () => {
    for (const code of Object.keys(EXPORT_EXCLUSION_COPY)) {
      const message = exportExclusionDetailMessage(
        { reason: 'deferred', detail: 'server prose', code, entity: 'tickets', count: 4, fields: 'tax_region' },
        translate
      );
      expect(message, code).not.toBe('server prose');
      expect(message, code).not.toContain('{{');
    }
  });

  it('falls back to the package prose when a value the sentence needs is missing', () => {
    expect(
      exportExclusionDetailMessage({ reason: 'commercial', detail: 'server prose', code: 'DOCUMENTS_COMMERCIAL' }, translate)
    ).toBe('server prose');
    expect(
      exportExclusionDetailMessage({ reason: 'deferred', detail: 'server prose', code: 'DOMAIN_NOT_PROVISIONED' }, translate)
    ).toBe('server prose');
    expect(
      exportExclusionDetailMessage({ reason: 'deferred', detail: 'server prose' }, translate)
    ).toBe('server prose');
  });

  it('shows how many rows said the same thing', () => {
    expect(
      exportExclusionDetailMessage(
        { reason: 'attachment_unreadable', detail: 'server prose', code: 'FILE_UNREADABLE', occurrences: 12 },
        translate
      )
    ).toBe(`${EXPORT_EXCLUSION_COPY.FILE_UNREADABLE} (12)`);
  });
});
