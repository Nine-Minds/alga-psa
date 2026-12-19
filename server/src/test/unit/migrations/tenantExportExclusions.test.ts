import { describe, expect, it } from 'vitest';
import { summarizeExclusions } from '@alga-psa/jobs/handlers/tenantExportHandler';
import type { WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import {
  EXPORT_EXCLUSION_COPY,
  EXPORT_FAILURE_COPY,
  exportExclusionDetailMessage,
  exportFailureMessage,
} from '@/components/settings/migrations/migrationUi';
import type { TenantExportFailureCode } from '@/lib/migrations/types';
import { ACCEPTABLE_AREAS, BLOCKING_AREAS, UNCARRIED_DETAIL_LABELS } from '@alga-psa/jobs/lib/migrations/uncarriedRecords';
import englishSettings from '../../../../public/locales/en/msp/settings.json';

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
      ['workspace-exclusion-0', note({ packageRecordId: 'workspace-exclusion-0', code: 'FIELDS_NOT_PROVISIONED', entity: 'time_records' })],
    ]);
    expect(
      summarizeExclusions(
        [{ package_record_id: 'workspace-exclusion-0', reason: 'deferred', detail: 'time_records: this installation does not store some details of this record type, so they were left out.' }],
        notes
      )
    ).toEqual([
      {
        reason: 'deferred',
        detail: 'time_records: this installation does not store some details of this record type, so they were left out.',
        code: 'FIELDS_NOT_PROVISIONED',
        entity: 'time_records',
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

  it('names no column when this installation lacks a mapped one', () => {
    expect(exportExclusionDetailMessage(
      { reason: 'deferred', detail: 'server prose', code: 'FIELDS_NOT_PROVISIONED', entity: 'workflow_history', fields: 'user_name' }, translate
    )).toBe('Workflow history: this installation does not store some details of this record type, so they were left out.');
  });

  it('names the area or the details left behind, never a table or a column', () => {
    const say = (code: string, entity: string, fields?: string) => exportExclusionDetailMessage({ reason: 'deferred', detail: 'server prose', code, entity, fields }, translate);
    expect(say('RECORDS_NOT_CARRIED', 'tags')).toBe('Tags: not part of this export. These records stay in this workspace.');
    expect(say('DETAILS_NOT_CARRIED', 'tickets', 'due_date,team')).toBe('Tickets: the records travel without these details: due date, assigned team.');
    expect(say('FINANCIAL_HISTORY_UNSUPPORTED', 'discounts')).toMatch(/^Discounts: /);
    expect(say('FINANCIAL_HISTORY_UNSUPPORTED', 'quote_activities')).toMatch(/^Quote activity: /);
    // An export made before areas existed stored the table.
    expect(say('FINANCIAL_HISTORY_UNSUPPORTED', 'sales_order_lines')).toMatch(/^Sales orders: /);
  });

  it('has copy for every area and detail', () => {
    const labels = Object.fromEntries([...Object.entries(BLOCKING_AREAS), ...Object.entries(ACCEPTABLE_AREAS)].map(([key, area]) => [key, area.label]));
    expect(englishSettings.importExport.export.uncarriedAreas).toEqual(labels);
    expect(englishSettings.importExport.export.uncarriedDetails).toEqual(UNCARRIED_DETAIL_LABELS);
  });

  // The producer's prose is English package content. When the sentence this
  // version knows cannot be completed, it is quoted inside a translated frame
  // rather than handed to the reader as if it were their language.
  it('frames the package prose when a value the sentence needs is missing', () => {
    for (const exclusion of [
      { reason: 'commercial' as const, detail: 'server prose', code: 'DOCUMENTS_COMMERCIAL' as const },
      { reason: 'deferred' as const, detail: 'server prose', code: 'DOMAIN_NOT_PROVISIONED' as const },
      { reason: 'deferred' as const, detail: 'server prose', code: 'REFERENCE_CLEARED' as const, entity: 'invoices' },
      { reason: 'deferred' as const, detail: 'server prose' },
    ]) {
      const message = exportExclusionDetailMessage(exclusion, translate);
      expect(message).toContain('server prose');
      expect(message).not.toBe('server prose');
      expect(message).not.toContain('{{');
    }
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

/**
 * A failed export is read on the same fully translated screen as every other
 * row, so the reason it failed has to be a localized statement too — the worker
 * writes English for the log, not for the admin.
 */
describe('the reason a failed export gives', () => {
  const translate = ((key: string, options?: Record<string, unknown>) => {
    const fallback = String(options?.defaultValue ?? key);
    return fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
  }) as never;

  const failure = (
    code: TenantExportFailureCode | null,
    values?: Record<string, string | number>,
    error = 'The AMP rowsPerEntity limit of 500000 was exceeded while exporting tickets.'
  ) => exportFailureMessage({ error, errorCode: code, errorValues: values ?? null }, translate, 'en');

  it('says nothing for an export that did not fail', () => {
    expect(exportFailureMessage({ error: null, errorCode: null, errorValues: null }, translate)).toBeNull();
  });

  it('states a row limit through its entity, never the server sentence', () => {
    const copy = failure('LIMIT', { limit: 'rowsPerEntity', value: 500_000, entity: 'tickets' });
    expect(copy?.message).toBe('Tickets has more records than the 500,000 a single package may hold, so this export was stopped.');
    expect(copy?.detail).toBeUndefined();
  });

  it('states a byte limit as a size', () => {
    expect(failure('LIMIT', { limit: 'packageBytes', value: 1024 * 1024 * 1024 })?.message).toContain('1 GB');
  });

  it('names the artifact, its size and the storage ceiling', () => {
    const copy = failure('ARTIFACT_TOO_LARGE', { kind: 'amp', size: 600_000_000, limit: 524_288_000 });
    expect(copy?.message).toContain('AMP package');
    expect(copy?.message).toContain('572.2 MB');
    expect(copy?.message).toContain('500 MB');
  });

  it('states both recovery verdicts', () => {
    expect(failure('RUNNER_LOST')?.message).toMatch(/worker/i);
    expect(failure('NO_PROGRESS', { minutes: 20 })?.message).toContain('20');
  });

  it('keeps server diagnostics out of the localized failure', () => {
    const copy = failure('UNKNOWN', undefined, 'connect ETIMEDOUT 10.0.0.4:5432');
    expect(copy?.message).toBe(EXPORT_FAILURE_COPY.unknown);
    expect(copy?.detail).toBeUndefined();
  });

  it('falls back the same way for a code it does not know or values it lacks', () => {
    expect(failure('LIMIT', { limit: 'rowsPerEntity' })).toEqual({ message: EXPORT_FAILURE_COPY.unknown });
    expect(failure(null)?.message).toBe(EXPORT_FAILURE_COPY.unknown);
    expect(failure(null)?.detail).toBeUndefined();
  });

  it('has copy in every locale for every sentence it can render', () => {
    for (const key of Object.keys(EXPORT_FAILURE_COPY)) {
      expect(englishSettings.importExport.export.failures, key).toHaveProperty(key);
    }
  });
});
