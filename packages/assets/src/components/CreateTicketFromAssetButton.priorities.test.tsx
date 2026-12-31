/* @vitest-environment jsdom */

/**
 * T177 (behaviour) — F097 of `ee/plans/2026-11-21-itil-remediation` (`priority-pickers`).
 *
 * The "create ticket from asset" dialog, rendered: the priority list follows the board chosen in
 * the dialog, so it only ever offers priorities of that board's family (R3) — the same rule the
 * create then applies. Switching the board re-narrows the list.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const boards = [
  { board_id: 'board-own', board_name: 'Support', is_default: true, priority_type: 'custom', category_type: 'custom' },
  { board_id: 'board-itil', board_name: 'ITIL Desk', is_default: false, priority_type: 'itil', category_type: 'itil' },
];

const priorities = [
  { priority_id: 'priority-own-high', priority_name: 'High', item_type: 'ticket', is_from_itil_standard: false },
  { priority_id: 'priority-itil-1', priority_name: 'P1 - Critical', item_type: 'ticket', is_from_itil_standard: true, itil_priority_level: 1 },
  { priority_id: 'priority-itil-3', priority_name: 'P3 - Medium', item_type: 'ticket', is_from_itil_standard: true, itil_priority_level: 3 },
];

vi.mock('@alga-psa/reference-data/actions', () => ({
  getAllPriorities: vi.fn(async () => priorities),
  getTicketStatuses: vi.fn(async () => [{ status_id: 'status-1', name: 'New', is_default: true, is_closed: false }]),
}));

vi.mock('../actions/assetGroupActions', () => ({
  getAssetTicketContactOptions: vi.fn(async () => ({ options: [], preselect: null })),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// One stable `t` and one stable translation object: the dialog's load effect depends on `t`, so a
// fresh object per render would re-run the effect for ever.
const stableTranslation = {
  t: (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key),
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => stableTranslation }));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _variant, size: _size, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: any) => (isOpen ? <div>{children}</div> : null),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/TextArea', () => ({ TextArea: (props: any) => <textarea {...props} /> }));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options, value, onValueChange }: any) => (
    <select
      data-testid={id}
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

import CreateTicketFromAssetButton from './CreateTicketFromAssetButton';
import { AssetCrossFeatureProvider } from '../context/AssetCrossFeatureContext';

const asset = { asset_id: 'asset-1', name: 'Reception laptop' } as never;

const crossFeature = {
  getAllBoards: vi.fn(async () => boards),
  createTicketFromAsset: vi.fn(async () => ({ ticket_id: 'ticket-1' })),
} as never;

function renderDialog(defaultBoardId?: string) {
  const result = render(
    <AssetCrossFeatureProvider value={crossFeature}>
      <CreateTicketFromAssetButton asset={asset} defaultBoardId={defaultBoardId} />
    </AssetCrossFeatureProvider>
  );
  fireEvent.click(document.getElementById('create-ticket-button')!);
  return result;
}

const optionLabels = (testId: string) =>
  Array.from((screen.getByTestId(testId) as HTMLSelectElement).options)
    .map((option) => option.textContent)
    .filter((label) => label);

describe('create ticket from asset priorities', () => {
  afterEach(() => cleanup());

  it("T177: the dialog's default board offers only its own family of priorities", async () => {
    renderDialog();

    await waitFor(() => expect(optionLabels('ticket-priority-select')).toEqual(['High']));
  });

  it('T177: choosing an ITIL board offers only the ITIL priorities', async () => {
    renderDialog();
    await waitFor(() => expect(optionLabels('ticket-priority-select')).toEqual(['High']));

    fireEvent.change(screen.getByTestId('ticket-board-select'), { target: { value: 'board-itil' } });

    await waitFor(() =>
      expect(optionLabels('ticket-priority-select')).toEqual(['P1 - Critical', 'P3 - Medium'])
    );
  });

  it('T177: an ITIL board passed in as the default is honoured from the first render', async () => {
    renderDialog('board-itil');

    await waitFor(() =>
      expect(optionLabels('ticket-priority-select')).toEqual(['P1 - Critical', 'P3 - Medium'])
    );
  });
});
