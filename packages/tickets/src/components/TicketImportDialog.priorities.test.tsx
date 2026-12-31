/* @vitest-environment jsdom */

/**
 * T179 (behaviour) — F099 of `ee/plans/2026-11-21-itil-remediation` (`priority-pickers`).
 *
 * The CSV import dialog, driven from the upload step to the resolve step: an unmatched priority
 * name is mapped against the board the import goes to. On a board with the tenant's own
 * priorities, "Create new" is offered and the mapping list holds that family; on a board with
 * ITIL priorities, "Create new" is refused (only ITIL seeding may add one) and the list holds the
 * ITIL priorities. Every row of one import goes to the board chosen in step 2 — the dialog maps
 * no `board` column — so a row's own board is the utils' concern, covered in
 * `ticketImportUtils.test.ts` and `itilCategoryBoardRules.integration.test.ts`.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ITicketImportReferenceData } from '@alga-psa/types';

const BOARD_OWN = 'board-own';
const BOARD_ITIL = 'board-itil';

const boards = [
  { board_id: BOARD_OWN, board_name: 'Support', is_default: true, priority_type: 'custom', category_type: 'custom' },
  { board_id: BOARD_ITIL, board_name: 'ITIL Desk', is_default: false, priority_type: 'itil', category_type: 'itil' },
];

const referenceData: ITicketImportReferenceData = {
  boards: boards.map(({ board_id, board_name, is_default, priority_type, category_type }) => ({
    board_id,
    board_name,
    is_default,
    priority_type: priority_type as 'custom' | 'itil',
    category_type: category_type as 'custom' | 'itil',
  })),
  users: [],
  teams: [],
  priorities: [
    { priority_id: 'priority-own-high', priority_name: 'High', is_from_itil_standard: false },
    { priority_id: 'priority-itil-1', priority_name: 'P1 - Critical', is_from_itil_standard: true },
    { priority_id: 'priority-itil-3', priority_name: 'P3 - Medium', is_from_itil_standard: true },
  ] as ITicketImportReferenceData['priorities'],
  clients: [{ client_id: 'client-1', client_name: 'Northwind' }],
  contacts: [],
  statusesByBoard: {
    [BOARD_OWN]: [{ status_id: 'status-own', name: 'Open', is_default: true, is_closed: false }],
    [BOARD_ITIL]: [{ status_id: 'status-itil', name: 'Open', is_default: true, is_closed: false }],
  },
  categoriesByBoard: { [BOARD_OWN]: [], [BOARD_ITIL]: [] },
  boardLookup: { support: BOARD_OWN, 'itil desk': BOARD_ITIL },
  userLookup: {},
  teamLookup: {},
  priorityLookup: { high: 'priority-own-high' },
  clientLookup: { northwind: 'client-1' },
  contactLookupByClient: {},
  statusLookupByBoard: { [BOARD_OWN]: { open: 'status-own' }, [BOARD_ITIL]: { open: 'status-itil' } },
  categoryLookupByBoard: { [BOARD_OWN]: {}, [BOARD_ITIL]: {} },
  canCreate: { clients: true, contacts: true, priorities: true, ticketSettings: true },
};

vi.mock('../actions/ticketImportActions', () => ({
  getTicketImportReferenceData: vi.fn(async () => referenceData),
  generateTicketCSVTemplate: vi.fn(async () => ''),
}));

vi.mock('@alga-psa/ui/components/recordsImport/useRecordsImport', () => ({
  useRecordsImport: () => ({ shown: false, ready: true, previous: null, upload: null, status: null, error: null, start: vi.fn() }),
}));

vi.mock('../actions/clientLookupActions', () => ({
  searchClientsForPicker: vi.fn(async () => ({ clients: [], total: 0 })),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));

const stableTranslation = {
  t: (key: string, optionsOrFallback?: unknown, maybeOptions?: Record<string, unknown>) => {
    const fallback =
      typeof optionsOrFallback === 'string'
        ? optionsOrFallback
        : ((optionsOrFallback as Record<string, unknown> | undefined)?.defaultValue as string | undefined);
    const options =
      typeof optionsOrFallback === 'string'
        ? maybeOptions
        : (optionsOrFallback as Record<string, unknown> | undefined);
    return String(fallback ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
  },
};
const stableFormatters = { formatNumber: (value: number) => String(value) };
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => stableTranslation,
  useFormatters: () => stableFormatters,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _variant, size: _size, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ ...props }: any) => <input {...props} />,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options, value, onValueChange }: any) => (
    <select
      data-testid={id}
      data-select-id={id ?? ''}
      value={value ?? ''}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="" />
      {(options ?? []).map((option: { value: string; label: string }) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => <div data-testid="preview-table" /> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: () => null }));
vi.mock('@alga-psa/ui/components/RadioGroup', () => ({
  RadioGroup: ({ name, options, value, onChange }: any) => (
    <div data-testid={`radio-${name}`}>
      {(options ?? []).map((option: { value: string; label: string }) => (
        <button
          key={option.value}
          type="button"
          data-selected={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));

import TicketImportDialog from './TicketImportDialog';

const CSV = ['title,client,priority,category', 'Printer offline,Northwind,Sev1,Hardware'].join('\n');

/** Drive upload → board choice → mapping → preview → resolve. */
async function openResolveStep(boardId: string) {
  render(
    <TicketImportDialog
      isOpen={true}
      onClose={vi.fn()}
      initialBoards={boards as never}
      onImportComplete={vi.fn()}
    />
  );

  const file = new File([CSV], 'tickets.csv', { type: 'text/csv' });
  // jsdom's File has no Blob.arrayBuffer(), which the dialog uses to read the upload.
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(CSV).buffer });
  fireEvent.change(document.getElementById('ticket-csv-upload')!, { target: { files: [file] } });

  const boardNext = (await waitFor(() => {
    const button = document.getElementById('board-next-btn');
    if (!button) throw new Error('board step not reached');
    return button;
  })) as HTMLElement;

  // Step 2 names the board every row of this import goes to.
  fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: boardId } });
  fireEvent.click(boardNext);

  fireEvent.click(
    (await waitFor(() => {
      const button = document.getElementById('mapping-preview-btn');
      if (!button) throw new Error('mapping step not reached');
      return button;
    })) as HTMLElement
  );

  fireEvent.click(
    (await waitFor(() => {
      const button = document.getElementById('preview-next-btn');
      if (!button) throw new Error('preview step not reached');
      return button;
    })) as HTMLElement
  );

  await waitFor(() => expect(screen.getByTestId('radio-prio-Sev1')).toBeTruthy());
}

const resolutionActions = () =>
  Array.from(screen.getByTestId('radio-prio-Sev1').querySelectorAll('button')).map(
    (button) => button.textContent
  );

const mappingOptions = () =>
  Array.from((screen.getByTestId('import-priority-map-sev1') as HTMLSelectElement).options)
    .map((option) => option.textContent)
    .filter((label) => label);

describe('ticket CSV import priority resolution', () => {
  afterEach(() => cleanup());

  it("T179: on a board with the tenant's own priorities, mapping offers that family and create is allowed", async () => {
    await openResolveStep(BOARD_OWN);

    expect(resolutionActions()).toEqual(['Create new', 'Map to existing', 'Use default']);
    fireEvent.click(within(screen.getByTestId('radio-prio-Sev1')).getByText('Map to existing'));
    await waitFor(() => expect(mappingOptions()).toEqual(['High']));
  });

  it('on a board with ITIL categories, an unmatched category defaults to skip and create is not offered', async () => {
    await openResolveStep(BOARD_ITIL);

    const buttons = Array.from(screen.getByTestId('radio-cat-Hardware').querySelectorAll('button'));
    expect(buttons.map((button) => button.textContent)).toEqual(['Map to existing', 'Skip (leave uncategorized)']);
    expect(buttons.find((button) => button.dataset.selected === 'true')?.textContent).toBe('Skip (leave uncategorized)');
  });

  it('on a board with its own categories, an unmatched category defaults to create', async () => {
    await openResolveStep(BOARD_OWN);

    const selected = Array.from(screen.getByTestId('radio-cat-Hardware').querySelectorAll('button'))
      .find((button) => button.dataset.selected === 'true');
    expect(selected?.textContent).toBe('Create new');
  });

  it('T179: on a board with ITIL priorities, create is refused and mapping offers the ITIL priorities', async () => {
    await openResolveStep(BOARD_ITIL);

    expect(resolutionActions()).toEqual(['Map to existing', 'Use default']);
    fireEvent.click(within(screen.getByTestId('radio-prio-Sev1')).getByText('Map to existing'));
    await waitFor(() => expect(mappingOptions()).toEqual(['P1 - Critical', 'P3 - Medium']));
  });
});
