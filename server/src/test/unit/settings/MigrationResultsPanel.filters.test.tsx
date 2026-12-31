// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MigrationJobDetails } from '../../../lib/migrations/types';

const actions = vi.hoisted(() => ({ records: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: any) => options?.defaultValue ?? key;
  return { useFormatters: () => ({ formatDate: String }), useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});
vi.mock('@/lib/migrations/migrationActions', () => ({
  getMigrationOutcomeRecords: actions.records,
  getMigrationOutcomeSummary: async () => [
    { entityType: 'contacts', created: 1, skipped: 0, failed: 0 },
    { entityType: 'tickets', created: 0, skipped: 0, failed: 1 },
  ],
  getMigrationSkipProvenance: async () => null,
  getMigrationRetainedHistory: async () => null,
  getMigrationReportCsv: vi.fn(),
}));

import MigrationResultsPanel from '../../../components/settings/migrations/MigrationResultsPanel';

const all = [
  { stagedRecordId: 'a', attempt: 1, sourceRecordId: 'CONTACT-1', entityType: 'contacts', action: 'created', errors: [], warnings: [] },
  { stagedRecordId: 'b', attempt: 1, sourceRecordId: 'TICKET-1', entityType: 'tickets', action: 'failed', errors: [], warnings: [] },
];
const shown = () => all.map((record) => record.sourceRecordId).filter((id) => screen.queryByText(id));
const open = async (query: string, expected: string[]) => {
  window.history.replaceState(null, '', `/msp/settings/import-export?migrationJobId=job-1${query}`);
  render(<MigrationResultsPanel details={{ migrationJobId: 'job-1', state: 'completed', entityCounts: {} } as MigrationJobDetails} />);
  await waitFor(() => expect(shown()).toEqual(expected));
};

beforeEach(() => {
  actions.records.mockReset();
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  actions.records.mockImplementation(async (_job: string, { entityType, action }: any) =>
    all.filter((record) => (!entityType || record.entityType === entityType) && (!action || record.action === action)));
});
afterEach(cleanup);

it('starts with every record and keeps the filters in the address', async () => {
  await open('', ['CONTACT-1', 'TICKET-1']);
  expect(actions.records).toHaveBeenLastCalledWith('job-1', { entityType: undefined, action: undefined, limit: 200 });

  const trigger = document.getElementById('migration-results-filter-action')!;
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: 'Failed' }));
  await waitFor(() => expect(shown()).toEqual(['TICKET-1']));
  expect(window.location.search).toBe('?migrationJobId=job-1&results.action=failed');

  fireEvent.click(document.getElementById('migration-results-reset')!);
  await waitFor(() => expect(shown()).toEqual(['CONTACT-1', 'TICKET-1']));
  expect(window.location.search).toBe('?migrationJobId=job-1');
});

it('opens with the filters of the address, also before the entities are known', async () => {
  await open('&results.entity=contacts', ['CONTACT-1']);
  expect(actions.records).not.toHaveBeenCalledWith('job-1', expect.objectContaining({ entityType: undefined }));
  await waitFor(() => expect(document.getElementById('migration-results-filter-entity')).toHaveTextContent(/contacts/i));
});
