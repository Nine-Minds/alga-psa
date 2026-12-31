import { describe, expect, it } from 'vitest';
import { AMP_LIMITS, ampContentFields } from '@alga-psa/migration-spec';
import { contentFieldTravels } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { EXPORT_EXCLUSION_COPY } from '@/components/settings/migrations/migrationUi';
import englishSettings from '../../../../public/locales/en/msp/settings.json';

describe('authored content limits', () => {
  // Every export of an ordinary tenant failed while workspace JSON answered to
  // the extension-metadata ceiling: a 17 KB editor page and workflow graphs
  // nested 14 deep are product data, not a smuggled payload.
  it('carries the content an ordinary tenant authors', () => {
    const page = JSON.stringify([{ type: 'paragraph', text: 'x'.repeat(AMP_LIMITS.extensionJsonBytes * 2) }]);
    const graph = (depth: number): unknown => (depth === 0 ? 'step' : { next: [graph(depth - 1)] });
    expect(contentFieldTravels(page, true)).toBe(true);
    expect(contentFieldTravels(JSON.stringify(graph(14)), true)).toBe(true);
    expect(contentFieldTravels('x'.repeat(AMP_LIMITS.textBytes + 1), false)).toBe(true);
  });

  it('refuses a field past the content limit so it can be declared instead', () => {
    expect(contentFieldTravels('x'.repeat(AMP_LIMITS.contentBytes + 1), false)).toBe(false);
    const deeper = `${'{"a":'.repeat(AMP_LIMITS.contentJsonDepth + 2)}1${'}'.repeat(AMP_LIMITS.contentJsonDepth + 2)}`;
    expect(contentFieldTravels(deeper, true)).toBe(false);
    expect(contentFieldTravels('{broken-json', true)).toBe(false);
  });

  it('governs the authored fields and leaves metadata on the tight ceiling', () => {
    expect([...ampContentFields('document_blocks')]).toEqual(['blocks']);
    expect([...ampContentFields('workflow_versions')].sort()).toEqual(['definition', 'schema']);
    expect([...ampContentFields('tickets')]).toEqual(['description']);
    expect(ampContentFields('assets').has('extension_json')).toBe(false);
    expect(AMP_LIMITS.extensionJsonBytes).toBe(16 * 1024);
  });

  it('states what was left out in the admin’s own language', () => {
    expect(EXPORT_EXCLUSION_COPY).toHaveProperty('CONTENT_TOO_LARGE');
    expect(englishSettings.importExport.export.exclusionDetails).toHaveProperty('CONTENT_TOO_LARGE');
  });
});
