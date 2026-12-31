/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import commonDe from '../../../public/locales/de/common.json';
import commonEn from '../../../public/locales/en/common.json';
import commonFr from '../../../public/locales/fr/common.json';
import de from '../../../public/locales/de/msp/billing-settings.json';
import en from '../../../public/locales/en/msp/billing-settings.json';
import es from '../../../public/locales/es/msp/billing-settings.json';
import fr from '../../../public/locales/fr/msp/billing-settings.json';
import itLocale from '../../../public/locales/it/msp/billing-settings.json';
import nl from '../../../public/locales/nl/msp/billing-settings.json';
import pl from '../../../public/locales/pl/msp/billing-settings.json';
import pt from '../../../public/locales/pt/msp/billing-settings.json';
import sv from '../../../public/locales/sv/msp/billing-settings.json';
import xx from '../../../public/locales/xx/msp/billing-settings.json';
import yy from '../../../public/locales/yy/msp/billing-settings.json';

const ALL_LOCALES = { de, en, es, fr, it: itLocale, nl, pl, pt, sv, xx, yy } as const;

const mocks = vi.hoisted(() => ({
  locale: 'en' as keyof typeof ALL_LOCALES,
  listBooks: vi.fn(),
  previewReactivate: vi.fn(),
  makeActiveAgain: vi.fn(),
  handleError: vi.fn(),
  getReport: vi.fn(),
  previewImport: vi.fn(),
}));

function lookupTranslation(locale: keyof typeof ALL_LOCALES, key: string, options?: Record<string, unknown>): string {
  const common = { de: commonDe, en: commonEn, fr: commonFr };
  const messages = key.startsWith('common:') ? common[locale as keyof typeof common] : ALL_LOCALES[locale];
  const value = key.replace(/^common:/, '').split('.').reduce<any>((cur, part) => cur?.[part], messages);
  if (typeof value !== 'string') {
    throw new Error(`Missing translation key "${key}" for locale "${locale}"`);
  }
  return value.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options?.[name] ?? ''));
}

vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  Dialog: ({ isOpen, title, children, footer }: any) => isOpen ? <div><h2>{title}</h2>{children}{footer}</div> : null,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ variant: _v, ...props }: any) => <button {...props} />,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/Label', () => ({ Label: (props: any) => <label {...props} /> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children, ...props }: any) => <div {...props}>{children}</div>,
  AlertDescription: ({ children }: any) => <span>{children}</span>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/SpreadsheetColumnMappingStep', () => ({ SpreadsheetColumnMappingStep: () => null }));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onClick, ...props }: any) => <button type="button" onClick={onClick} {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: any) => (
    <table id={id}>
      <thead>
        <tr>
          {columns.map((col: any, idx: number) => <th key={col.id ?? col.dataIndex ?? idx}>{col.title}</th>)}
        </tr>
      </thead>
      <tbody>
        {(data ?? []).map((row: any, rIdx: number) => (
          <tr key={row.key ?? row.price_book_id ?? rIdx}>
            {columns.map((col: any, cIdx: number) => (
              <td key={col.id ?? col.dataIndex ?? cIdx}>
                {col.render ? col.render(row[col.dataIndex], row) : row[col.dataIndex]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace: string) => ({
    t: (key: string, options?: Record<string, unknown>) =>
      lookupTranslation(mocks.locale, namespace === 'common' ? `common:${key}` : key, options),
  }),
  useFormatters: () => ({ formatDate: (value: Date | string) => typeof value === 'string' ? value : value.toISOString().slice(0, 10) }),
}));
vi.mock('@alga-psa/ui/lib/currency/useCurrencyFormat', () => ({
  useCurrencyFormat: () => ({
    money: (amount: number, currency: string) => `${currency} ${(amount / 100).toFixed(2)}`,
    moneySigned: (amount: number, currency: string) => `${amount >= 0 ? '+' : '-'}${currency} ${(Math.abs(amount) / 100).toFixed(2)}`,
  }),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ handleError: mocks.handleError }));
vi.mock('@alga-psa/billing/actions/billingCurrencyActions', () => ({
  getTenantDefaultCurrencyCode: vi.fn(async () => 'CAD'),
}));
vi.mock('@/lib/migrations/migrationActions', () => ({
  getMigrationConfigurationOptions: vi.fn(async () => ({ serviceTypes: [] })),
}));
vi.mock('@/lib/migrations/priceBookImportActions', () => ({
  applyPriceBookImport: vi.fn(),
  getPriceBookImportReport: mocks.getReport,
  getPriceBookImportReportCsv: vi.fn(),
  previewPriceBookImport: mocks.previewImport,
  resumePriceBookImport: vi.fn(),
  updatePriceBookJobConfiguration: vi.fn(),
}));
vi.mock('@alga-psa/billing/actions/priceBookActions', () => ({
  discardPriceBookAction: vi.fn(),
  downloadPriceBookCsvAction: vi.fn(),
  listPriceBooksAction: mocks.listBooks,
  makePriceBookActiveAgainAction: mocks.makeActiveAgain,
  previewMakePriceBookActiveAgainAction: mocks.previewReactivate,
  withdrawPriceBookAction: vi.fn(),
}));

import PriceBookImportDialog from '../../components/settings/billing/PriceBookImportDialog';
import PriceBooksTab from '../../components/settings/billing/PriceBooksTab';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.locale = 'en';
});

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys;
}

describe('priceBooks i18n completeness and rendered labels', () => {
  it('defines every priceBooks key across all 11 shipped locales with non-empty strings', () => {
    const requiredKeys = [
      'import.impact.columns.basis',
      'import.impact.columns.period',
      'import.basis.catalog',
      'import.basis.custom',
      'import.basis.override',
      'import.basis.schedule',
      'import.basis.unreviewed',
      'import.basis.excluded',
      'import.preview.columns.itemAction',
      'import.itemAction.create',
      'import.itemAction.match',
      'import.result.notPublished',
      'import.resume',
      'reactivate.columns.basis',
      'reactivate.items.title',
      'reactivate.items.item',
      'reactivate.items.kind',
      'reactivate.items.currency',
      'reactivate.items.current',
      'reactivate.items.restored',
      'reactivate.items.empty',
      'reactivate.sections.willChange',
      'reactivate.sections.custom',
      'reactivate.sections.unreviewed',
      'reactivate.sections.excluded',
      'reactivate.dateConflict',
    ];
    const enKeys = new Set(flattenKeys(en.priceBooks));
    for (const key of requiredKeys) {
      expect(enKeys.has(key), `missing en key priceBooks.${key}`).toBe(true);
    }
    for (const [locale, bundle] of Object.entries(ALL_LOCALES)) {
      // Polish also needs the few and many forms of a plural key.
      const isExtraPlural = (key: string) => /_(few|many)$/.test(key) && !enKeys.has(key) && enKeys.has(key.replace(/_(few|many)$/, '_other'));
      const locKeys = new Set(flattenKeys(bundle.priceBooks).filter((key) => !isExtraPlural(key)));
      expect([...locKeys].sort(), `locale ${locale} key mismatch`).toEqual([...enKeys].sort());
      for (const key of requiredKeys) {
        const val = lookupTranslation(locale as keyof typeof ALL_LOCALES, `priceBooks.${key}`, { jobState: 'failed', bookStatus: 'draft' });
        expect(val.trim().length, `empty value for ${locale}:priceBooks.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it.each(['en', 'fr', 'de'] as const)('renders translated impact basis labels and reactivation UI in %s', async (locale) => {
    mocks.locale = locale;
    const expected = ALL_LOCALES[locale].priceBooks;

    // 1. PriceBookImportDialog preview impact table
    mocks.getReport.mockResolvedValue({
      rows: [], counts: {}, jobState: 'ready', bookStatus: 'draft', publicationMessage: null,
      runnerJobId: null, queuedWithoutRunner: false,
    });
    mocks.previewImport.mockResolvedValue({
      state: 'ready',
      issues: [],
      priceBookName: '2027 Rates',
      effectiveDate: '2027-01-01',
      counts: { create: 1, update: 1, unchanged: 0, unmatched: 0, ambiguous: 0, conflict: 0, invalid: 0 },
      rows: [{
        packageRecordId: 'r1', sourceRow: 1, outcome: 'create', code: null, message: null,
        itemName: 'Managed Backup', itemKind: 'service', itemAction: 'create', currency: 'CAD',
        currentRateMinor: null, newRateMinor: 2500, candidates: [], warnings: [], alreadyApplied: false,
      }],
      impact: {
        willChange: [{
          key: 'l1', clientName: 'Acme', contractName: 'MSP Plan', contractLineName: 'Core',
          currency: 'CAD', pricingBasis: 'catalog', currentRateMinor: 2000, newRateMinor: 2500,
          servicePeriodStart: '2027-01-01', servicePeriodEnd: '2027-02-01', reason: null, itemNames: ['Managed Backup'],
        }],
        custom: [{
          key: 'l2', clientName: 'Beta', contractName: 'Custom Plan', contractLineName: 'Override',
          currency: 'CAD', pricingBasis: 'override', currentRateMinor: 3000, newRateMinor: 3000,
          servicePeriodStart: '2027-01-01', servicePeriodEnd: '2027-02-01', reason: null, itemNames: ['Managed Backup'],
        }],
        unreviewed: [{
          key: 'l3', clientName: 'Gamma', contractName: 'Legacy Plan', contractLineName: 'Legacy',
          currency: 'CAD', pricingBasis: 'unreviewed', currentRateMinor: 2000, newRateMinor: 2000,
          servicePeriodStart: '2027-01-01', servicePeriodEnd: '2027-02-01', reason: null, itemNames: ['Managed Backup'],
        }],
        excluded: [{
          key: 'l4', clientName: 'Delta', contractName: 'Old Plan', contractLineName: 'Ended',
          currency: 'CAD', pricingBasis: 'excluded', currentRateMinor: null, newRateMinor: null,
          servicePeriodStart: '2027-01-01', servicePeriodEnd: '2027-02-01', reason: 'Ended', itemNames: ['Managed Backup'],
        }],
        totalMonthlyDeltaByCurrency: { CAD: 500 },
      },
      createsItems: true,
      blockedRowCount: 0,
      previewFingerprint: 'fp-1',
    });

    const dialog = render(<PriceBookImportDialog isOpen onClose={vi.fn()} onApplied={vi.fn()} savedJobId="job-1" />);
    expect(await screen.findByText(expected.import.preview.columns.itemAction)).toBeInTheDocument();
    expect(screen.getByText(expected.import.itemAction.create)).toBeInTheDocument();
    expect(screen.getAllByText(expected.import.impact.columns.basis).length).toBeGreaterThan(0);
    expect(screen.getAllByText(expected.import.impact.columns.period).length).toBeGreaterThan(0);
    expect(screen.getByText(expected.import.basis.catalog)).toBeInTheDocument();
    expect(screen.getByText(expected.import.basis.override)).toBeInTheDocument();
    expect(screen.getByText(expected.import.basis.unreviewed)).toBeInTheDocument();
    expect(screen.getAllByText(expected.import.basis.excluded).length).toBeGreaterThan(0);
    dialog.unmount();

    // 2. PriceBooksTab reactivation preview dialog & dateConflict key
    mocks.listBooks.mockResolvedValue([{
      price_book_id: 'book-1',
      name: '2026 Rates',
      effective_date: '2026-01-01',
      status: 'superseded',
      displayStatus: 'superseded',
      itemCount: 1,
      currencyCount: 1,
      appliedByName: 'Admin',
      applied_at: '2026-01-01',
      importJobIds: [],
    }]);
    mocks.previewReactivate.mockResolvedValue({
      previewToken: 'tok-1',
      conflicts: [],
      items: [{
        serviceId: 'svc-1', serviceName: 'Managed Backup', itemKind: 'service',
        currency: 'CAD', currentRateMinor: 2500, restoredRateMinor: 2000,
      }],
      impact: {
        willChange: [{
          contractLineId: 'l1', clientName: 'Acme', contractName: 'MSP Plan', contractLineName: 'Core',
          currency: 'CAD', pricingBasis: 'schedule', currentRateCents: 2500, newRateCents: 2000,
          servicePeriodStart: '2027-01-01', servicePeriodEnd: '2027-02-01', reason: null, serviceIds: ['svc-1'],
        }],
        custom: [],
        unreviewed: [],
        excluded: [],
        totalMonthlyDeltaByCurrency: { CAD: -500 },
      },
    });
    render(<PriceBooksTab />);
    const reactivateBtn = await screen.findByText(expected.actions.makeActiveAgain);
    await act(async () => { fireEvent.click(reactivateBtn); });

    expect(await screen.findByText(expected.reactivate.items.title)).toBeInTheDocument();
    expect(screen.getByText(expected.reactivate.items.restored)).toBeInTheDocument();
    expect(screen.getByText(expected.reactivate.columns.basis)).toBeInTheDocument();
    expect(screen.getByText(expected.import.basis.schedule)).toBeInTheDocument();
    expect(screen.getByText(`${expected.reactivate.sections.willChange} (1)`)).toBeInTheDocument();
    expect(screen.getByText(`${expected.reactivate.sections.custom} (0)`)).toBeInTheDocument();
    expect(screen.getByText(`${expected.reactivate.sections.unreviewed} (0)`)).toBeInTheDocument();
    expect(screen.getByText(`${expected.reactivate.sections.excluded} (0)`)).toBeInTheDocument();
    expect(lookupTranslation(locale, 'priceBooks.reactivate.dateConflict')).toBe(expected.reactivate.dateConflict);
    if (locale !== 'en') {
      expect(expected.reactivate.dateConflict).not.toBe(en.priceBooks.reactivate.dateConflict);
      expect(expected.import.basis.catalog).not.toBe(en.priceBooks.import.basis.catalog);
    }
  });
});
