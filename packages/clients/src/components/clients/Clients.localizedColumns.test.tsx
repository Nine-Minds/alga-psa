/** @vitest-environment jsdom */

import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInstance } from 'i18next';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { formatDateValue } = await import('@alga-psa/ui/lib/i18n/formatDateValue');
  // Locale catalogs are served assets, not modules (see ClientContractAssignment.test.tsx).
  const germanClients = JSON.parse(readFileSync(
    resolve(__dirname, '../../../../../server/public/locales/de/msp/clients.json'),
    'utf8',
  ));
  const i18n = createInstance();
  await i18n.init({ lng: 'de', resources: { de: { 'msp/clients': germanClients } }, defaultNS: 'msp/clients' });
  const translation = { t: i18n.t };
  const formatters = {
    locale: 'de',
    formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) => formatDateValue(date, 'de', options),
  };
  return { useTranslation: () => translation, useFormatters: () => formatters };
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@alga-psa/clients/actions', () => ({}));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityIds: vi.fn(), isTagActionError: () => false }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/ui', () => ({
  DeleteEntityDialog: () => null,
  handleError: vi.fn(),
  useClientDrawer: () => undefined,
}));
vi.mock('@alga-psa/ui/components', () => ({ TagFilter: () => null }));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  ShortcutActiveRegion: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  usePageCreateShortcut: () => undefined,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({ Dialog: () => null, DialogContent: () => null, DialogFooter: () => null }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/Drawer', () => ({ default: () => null }));
const { triggerPrint } = vi.hoisted(() => ({ triggerPrint: vi.fn() }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({
  usePrintAction: () => ({ triggerPrint, isPreparing: false }),
}));
vi.mock('@alga-psa/ui/components/PrintOptionsDialog', () => ({
  PrintOptionsDialog: () => null,
  usePrintColumnSelection: (_key: string, columns: unknown[]) => ({
    selectedColumns: columns,
    selectedColumnKeys: [],
    setSelectedColumnKeys: vi.fn(),
    resetSelectedColumnKeys: vi.fn(),
  }),
}));
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: (key: string) => ({
    value: key.includes('page_size') ? 10 : 'list',
    setValue: vi.fn(),
    isLoading: false,
  }),
}));
vi.mock('@alga-psa/list-views/hooks', async (original) => ({ ...(await original<object>()), useListViews: () => ({ isLoading: false, views: [] }) }));
vi.mock('@alga-psa/list-views/components', () => ({ ListViewMenu: () => null }));
vi.mock('@alga-psa/tags/hooks', () => ({ useListTagPermissions: () => ({ permissions: undefined, loading: false }) }));
vi.mock('../../hooks/useListTagChoices', () => ({ useListTagChoices: () => ({ tags: [] }) }));
vi.mock('./QuickAddClient', () => ({ default: () => null }));
vi.mock('./ClientsGrid', () => ({ default: () => null }));

const { rows } = vi.hoisted(() => ({
  rows: [
    { client_id: 'emerald', client_name: 'Emerald City', client_type: 'company', created_at: '2026-03-15T12:00:00.000Z' },
    { client_id: 'dorothy', client_name: 'Dorothy Gale', client_type: 'individual', created_at: '2026-10-02T12:00:00.000Z' },
  ],
}));

// Both tables render the same two rows through the page's own column renderers.
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ columns }: any) => {
    const column = (dataIndex: string) => columns.find((entry: any) => entry.dataIndex === dataIndex);
    return (
      <ul data-testid="screen-list">
        {rows.map((row) => (
          <li key={row.client_id}>
            {column('created_at').render(row.created_at, row)} | {column('client_type').render(row.client_type, row)}
          </li>
        ))}
      </ul>
    );
  },
}));
vi.mock('@alga-psa/ui/components/PrintableTable', () => ({
  PrintableTable: ({ columns }: any) => {
    const column = (key: string) => columns.find((entry: any) => entry.key === key);
    return (
      <ul data-testid="printout">
        {rows.map((row) => (
          <li key={row.client_id}>
            {column('created_at').render(row)} | {column('client_type').render(row)}
          </li>
        ))}
      </ul>
    );
  },
}));

import Clients from './Clients';

describe('client list in German', () => {
  it('shows the created date and the client type as the printout does', async () => {
    render(<Clients loadPageAction={vi.fn(async () => ({ clients: rows, totalCount: 2, rowTags: [] })) as any} />);

    const texts = (list: HTMLElement) => within(list).getAllByRole('listitem').map((item) => item.textContent);
    const onScreen = texts(await screen.findByTestId('screen-list'));

    expect(onScreen).toEqual(['15. März 2026 | Unternehmen', '2. Okt. 2026 | Einzelperson']);
    expect(texts(screen.getByTestId('printout'))).toEqual(onScreen);
  });

  it('keeps the localized actions trigger and calls print from the menu', async () => {
    render(<Clients loadPageAction={vi.fn(async () => ({ clients: rows, totalCount: 2, rowTags: [] })) as any} />);

    const trigger = await screen.findByRole('button', { name: 'Drucken, importieren und exportieren' });
    expect(trigger.id).toBe('clients-actions-button');
    fireEvent.keyDown(trigger, { key: 'Enter' });

    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.id)).toEqual([
      'clients-actions-print',
      'clients-actions-print-options',
      'clients-actions-upload-csv',
      'clients-actions-download-csv',
    ]);
    fireEvent.click(items[0]);
    expect(triggerPrint).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('menu')).toBeTruthy();
  });
});
