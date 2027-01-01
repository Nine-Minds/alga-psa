/* @vitest-environment jsdom */

/** Maintenance cadence, dates, types and status read in the user's language, using the shipped texts. */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import i18next from 'i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig } from 'swr';

const listMaintenanceOccurrences = vi.fn();

const german = vi.hoisted(() => ({ current: { t: (key: string) => key as unknown, i18n: { language: 'de' } } }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../actions/assetTypeRegistryActions', () => ({ getAssetTypes: vi.fn(async () => []) }));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { formatCalendarDateValue, formatDateValue } = await vi.importActual<any>('@alga-psa/ui/lib/i18n/formatDateValue');
  const { countryDateFormat } = await vi.importActual<any>('@alga-psa/core/i18n/countryDateFormat');
  return {
    useTranslation: () => german.current,
    useOptionalI18n: () => null,
    translate: vi.fn(),
    useFormatters: () => ({
      formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) => formatDateValue(date, 'de', options, countryDateFormat('DE')),
      formatCalendarDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) => formatCalendarDateValue(date, 'de', options, countryDateFormat('DE')),
    }),
  };
});
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn() } }));
vi.mock('next/link', () => ({ __esModule: true, default: ({ children, ...props }: any) => <a {...props}>{children}</a> }));
vi.mock('../actions/assetActions', () => ({
  listMaintenanceOccurrences: (...args: unknown[]) => listMaintenanceOccurrences(...args),
  getMaintenanceAggregates: vi.fn(async () => ({ overdue: 0, due_today: 0, upcoming_7d: 0, open_maintenance_tickets: 0, compliance_90d: 0 })),
  listMaintenanceAssignableUsers: async () => [],
}));
vi.mock('../context/AssetCrossFeatureContext', () => ({ useAssetCrossFeature: () => ({ renderQuickAddTicket: () => null }) }));
vi.mock('./MaintenanceCompletionDialog', () => ({ MaintenanceCompletionDialog: () => null, checklistItems: () => [] }));
vi.mock('./tabs/CreateMaintenanceScheduleDialog', () => ({ CreateMaintenanceScheduleDialog: () => null }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/SearchInput', () => ({ SearchInput: () => null }));
vi.mock('@alga-psa/ui/components/PageHeader', () => ({ PageHeader: () => null }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: () => null, DialogContent: () => null }));

import { MaintenanceCommandCenter, cadenceLabel } from './MaintenanceCommandCenter';

const LOCALES = ['en', 'de', 'fr', 'pt', 'pl'];
const texts = (locale: string) =>
  JSON.parse(readFileSync(resolve(__dirname, `../../../../server/public/locales/${locale}/msp/assets.json`), 'utf8'));
const translator = (locale: string) => i18next.getFixedT(locale, 'msp/assets') as any;

const occurrence = {
  occurrence_id: '00000000-0000-4000-8000-000000000001',
  schedule_id: '00000000-0000-4000-8000-000000000003',
  asset_id: '00000000-0000-4000-8000-000000000004',
  schedule_name: 'Reinigung',
  asset_name: 'PC-1',
  due_date: '2026-08-20',
  maintenance_type: 'preventive',
  frequency: 'custom',
  frequency_interval: 3,
  schedule_config: { recurrence: { unit: 'weeks', weekdays: [1, 3] } },
};

const renderCenter = () =>
  render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><MaintenanceCommandCenter /></SWRConfig>);

// A list keeps its filters in the page address, so no test may see those of the one before.
beforeEach(() => window.history.replaceState(null, '', '/'));

// jsdom has neither; the select needs both to open.
Element.prototype.hasPointerCapture = () => false;
Element.prototype.scrollIntoView = () => {};

describe('maintenance command center in the reader\'s language', () => {
  beforeAll(async () => {
    await i18next.init({
      lng: 'de',
      ns: ['msp/assets'],
      resources: Object.fromEntries(LOCALES.map((locale) => [locale, { 'msp/assets': texts(locale) }])),
      interpolation: { escapeValue: false },
    });
    german.current = { t: translator('de'), i18n: { language: 'de' } };
  });
  afterEach(() => cleanup());

  it.each([
    ['en', 'Every 3 months on the 1st, 2nd, 15th'],
    ['de', 'Alle 3 Monate am 1., 2., 15.'],
    ['fr', 'À intervalles de 3 mois : 1, 2, 15 du mois'],
    ['pt', 'A cada 3 meses nos dias 1, 2, 15'],
    ['pl', 'Co 3 miesiące w dniach miesiąca: 1, 2, 15'],
  ])('writes the days of the month the way %s does', (locale, expected) => {
    const config = { recurrence: { unit: 'months', days_of_month: [15, 1, 2] } };
    expect(cadenceLabel('custom', 3, config, translator(locale), locale)).toBe(expected);
  });

  it('keeps the capitals of nouns and weekday names in the timeline and translates the type', async () => {
    listMaintenanceOccurrences.mockResolvedValue({ occurrences: [{ ...occurrence, status: 'open' }], total: 1 });
    renderCenter();
    expect(await screen.findByText('Fällig — Wiederholung: alle 3 Wochen am Mo, Mi')).toBeTruthy();
    expect(screen.getByText('Alle 3 Wochen am Mo, Mi')).toBeTruthy();
    expect(screen.getByText('Vorbeugend')).toBeTruthy();
  });

  it('writes dates, the month name and the asset type in German', async () => {
    const month = new Intl.DateTimeFormat('de', { month: 'long', year: 'numeric' }).format(new Date());
    listMaintenanceOccurrences.mockResolvedValue({
      occurrences: [{ ...occurrence, status: 'open', asset_type: 'network_device', due_date: '2026-08-20T00:00:00.000Z' }], total: 1,
    });
    const { container } = renderCenter();
    expect(await screen.findByText('PC-1 · Netzwerkgerät')).toBeTruthy();
    expect(screen.getAllByText('20.08.2026').length).toBeGreaterThan(0);
    expect(screen.getByText(/· fällig am 20\.08\.2026/)).toBeTruthy();
    expect(container.querySelector('#maintenance-mini-month')?.textContent).toContain(month);

    const user = userEvent.setup();
    const choose = async (filter: string, option: string) => {
      await user.click(container.querySelector(filter)!);
      await user.click(await screen.findByRole('option', { name: option }));
      await waitFor(() => expect(container.querySelector(filter)?.textContent).toBe(option));
    };
    await choose('#maintenance-filter-asset-type', 'Netzwerkgerät');
    await choose('#maintenance-filter-plan-type', 'Vorbeugend');
    expect(container.textContent).not.toMatch(/network_device|preventive/);
  });

  it('translates the status of a closed occurrence', async () => {
    listMaintenanceOccurrences.mockResolvedValue({ occurrences: [{ ...occurrence, status: 'skipped' }], total: 1 });
    renderCenter();
    await userEvent.setup().click(await screen.findByRole('button', { name: /Verlauf/ }));
    await waitFor(() => expect(screen.getAllByText('Übersprungen').length).toBeGreaterThan(1));
    expect(screen.queryByText('skipped')).toBeNull();
  });
});
