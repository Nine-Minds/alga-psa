// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EntraHistoryTab } from '@ee/components/settings/integrations/entra/EntraHistoryTab';

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('../utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/integrations');
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data }: any) => <ul>{data.map((run: any) => <li key={run.runId}>{run.runId}</li>)}</ul>,
}));

const run = (runId: string, overrides: Record<string, unknown>) =>
  ({ runId, runType: 'all-tenants', status: 'completed', isDryRun: false, scopeManagedTenantId: null, ...overrides }) as any;
const runs = [run('nightly', {}), run('broken', { runType: 'single-client', status: 'failed' }), run('preview', { runType: 'preflight', isDryRun: true })];

const shown = () => screen.queryAllByRole('listitem').map((item) => item.textContent);
const open = (query: string) => {
  window.history.replaceState(null, '', `/msp/settings${query}`);
  render(<EntraHistoryTab runs={runs} mappings={[]} loading={false} />);
};

describe('Entra run history filters', () => {
  beforeEach(() => document.body.replaceChildren());

  it('starts with every run, previews included, and keeps the switch in the address', async () => {
    open('');
    expect(shown()).toEqual(['nightly', 'broken', 'preview']);
    fireEvent.click(document.getElementById('entra-history-filter-include-previews')!);
    expect(shown()).toEqual(['nightly', 'broken']);
    await waitFor(() => expect(window.location.search).toBe('?entraHistory.includePreviews=0'));
  });

  it.each([
    ['?entraHistory.trigger=scheduled', ['nightly']],
    ['?entraHistory.trigger=manual&entraHistory.includePreviews=0', ['broken']],
    ['?entraHistory.onlyFailures=1', ['broken']],
  ])('opens with the filters of the address %s', (query, expected) => {
    open(query);
    expect(shown()).toEqual(expected);
  });
});
