/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import englishSettings from '../../../../public/locales/en/msp/settings.json';

const english = createInstance();
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace: string) => ({ t: english.getFixedT('en', namespace), i18n: { language: 'en' } }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
// The views themselves are tested in tenantExportUi; this suite is about which
// one the URL selects and what "Run again" hands the list.
vi.mock('@/components/settings/migrations/MigrationJobsHome', () => ({
  default: () => <div>imports view</div>,
}));
vi.mock('@/components/settings/migrations/MigrationJobDetail', () => ({
  default: () => <div>import detail</div>,
}));
vi.mock('@/components/settings/migrations/ExportsHome', () => ({
  default: ({ startNewExport }: { startNewExport?: boolean }) => (
    <div>exports view{startNewExport ? ' asking for a new export' : ''}</div>
  ),
}));
vi.mock('@/components/settings/migrations/ExportDetail', () => ({
  default: ({ onRunAgain }: { onRunAgain: () => void }) => (
    <button type="button" onClick={onRunAgain}>Run again</button>
  ),
}));

const MigrationsWorkspace = (await import('@/components/settings/migrations/MigrationsWorkspace')).default;

const at = (search: string) => window.history.replaceState(null, '', `/msp/settings${search}`);

beforeEach(async () => {
  await english.init({ lng: 'en', defaultNS: 'msp/settings', resources: { en: { 'msp/settings': englishSettings } } });
  at('');
});
afterEach(cleanup);

describe('the Imports and Exports views (T049)', () => {
  it('opens Imports by default and Exports from a shared link', async () => {
    const imports = render(<MigrationsWorkspace />);
    expect(screen.getByText('imports view')).toBeTruthy();
    imports.unmount();

    at('?view=exports');
    render(<MigrationsWorkspace />);
    expect(screen.getByText('exports view')).toBeTruthy();
  });

  it('opens one export straight from its link', () => {
    at('?view=exports&exportJobId=export-1');
    render(<MigrationsWorkspace />);
    expect(screen.getByRole('button', { name: 'Run again' })).toBeTruthy();
  });

  // Run again used to navigate back and do nothing else; it has to ask for the
  // export the label promises.
  it('leaves the detail view and asks the list for a new export', async () => {
    at('?view=exports&exportJobId=export-1');
    render(<MigrationsWorkspace />);

    await userEvent.click(screen.getByRole('button', { name: 'Run again' }));

    expect(screen.getByText('exports view asking for a new export')).toBeTruthy();
    expect(window.location.search).toBe('?view=exports');
  });
});
