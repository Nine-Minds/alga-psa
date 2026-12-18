import { expect, it } from 'vitest';
import { selectionPreview } from '@/lib/migrations/migrationPreflightService';

it('recovers operator exclusions when a rejected upload has no conversion report', () => {
  const preview = selectionPreview(['assets', 'contracts'], null, []);
  expect(preview.conversionNotes).toMatchObject([
    { code: 'RECORD_TYPE_EXCLUDED', severity: 'info', params: { type: 'assets' } },
    { code: 'RECORD_TYPE_EXCLUDED', severity: 'info', params: { type: 'contracts' } },
  ]);
});

it('adds known counts to recovered and persisted exclusions without duplicating notes', () => {
  const preview = selectionPreview(['assets', 'contracts'], {
    phase: 'review',
    feeds: ['assets', 'contracts'].map((recordType, index) => ({
      recordType, feed: recordType, fileName: recordType, atSource: index, selected: null,
      received: 0, parts: 0, state: 'excluded',
    })),
  }, [{ code: 'RECORD_TYPE_EXCLUDED', message: 'Saved note', params: { type: 'contracts' } }]);
  expect(preview.conversionNotes).toMatchObject([
    { params: { type: 'assets', atSource: 0 } },
    { message: 'Saved note', params: { type: 'contracts', atSource: 1 } },
  ]);
});
