// @vitest-environment jsdom
/**
 * A survey trigger fires on a status, and a status belongs to a board.
 *
 * Offering every board's statuses made the condition a guessing game: half a
 * dozen boards each have a "Closed", they all read alike in the list, and a
 * status from a board the trigger ignores can never match. So the list follows
 * the boards named above it, and when more than one board is in play each
 * status says which board it came from.
 */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

// One stable `t`, as react-i18next hands back: the form memoizes on it, and a
// fresh identity per render would re-seed the form in a loop.
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const translation = {
    t: (key: string, options?: Record<string, string>) => options?.defaultValue ?? key,
  };
  return {
    useTranslation: () => translation,
    useFormatters: () => ({ formatDate: (date: string) => date }),
  };
});
vi.mock('@alga-psa/ui', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@alga-psa/ui/components', () => ({
  PrioritySelect: ({ id }: { id: string }) => <select id={id} />,
}));
// Radix's Switch loops on its own ref under jsdom; the toggle is beside the point here.
vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ id, label }: { id: string; label: string }) => (
    <label htmlFor={id}>
      {label}
      <input id={id} type="checkbox" />
    </label>
  ),
}));
// Plain <select>s: this is a test about which statuses are offered and how they
// are labelled, not about Radix.
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, onValueChange }: any) => (
    <select
      id={id}
      data-testid={id}
      onChange={(event) => onValueChange(event.target.value)}
      defaultValue=""
    >
      <option value="" />
      {options.map((option: any) => (
        <option key={option.value} value={option.value} data-hint={option.dropdownHint ?? ''}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/settings/general/BoardPicker', () => ({
  BoardPicker: ({ id, boards, onSelect }: any) => (
    <select id={id} data-testid={id} onChange={(event) => onSelect(event.target.value)} defaultValue="">
      <option value="" />
      {boards.map((board: any) => (
        <option key={board.board_id} value={board.board_id}>
          {board.board_name}
        </option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/shared/lib/tickets/boardPriorityOptions', () => ({
  filterPrioritiesForBoard: (options: unknown[]) => options,
}));
vi.mock('@alga-psa/surveys/actions/surveyActions', () => ({
  createSurveyTrigger: vi.fn(),
  updateSurveyTrigger: vi.fn(),
  deleteSurveyTrigger: vi.fn(),
}));

const board = (id: string, name: string) => ({
  board_id: id,
  board_name: name,
  priority_type: 'custom',
});
const status = (id: string, name: string, boardId: string | null) => ({
  status_id: id,
  name,
  board_id: boardId,
  status_type: 'ticket',
  is_closed: true,
});

const referenceData = {
  boards: [board('board-support', 'Support'), board('board-noc', 'NOC')],
  ticketStatuses: [
    status('status-support-closed', 'Closed', 'board-support'),
    status('status-noc-closed', 'Closed', 'board-noc'),
    status('status-noc-resolved', 'Resolved', 'board-noc'),
    status('status-any', 'Archived', null),
  ],
  projectStatuses: [],
  priorities: [],
};

vi.mock('../hooks/useTriggerReferenceData', () => ({
  useTriggerReferenceData: () => ({
    data: referenceData,
    error: null,
    loading: false,
    reload: vi.fn(),
  }),
}));

import { TriggerForm } from './TriggerForm';

const templates = [
  { templateId: 'template-1', templateName: 'Post-close CSAT', isDefault: true },
] as never;

function renderForm(trigger?: unknown) {
  return render(
    <TriggerForm
      templates={templates}
      trigger={trigger as never}
      onSuccess={() => {}}
      onCancel={() => {}}
    />
  );
}

function statusSelect(): HTMLSelectElement {
  const select = document.querySelector('select[id$="-status"]');
  return select as HTMLSelectElement;
}

function offeredStatuses(): Array<{ label: string; hint: string }> {
  return Array.from(statusSelect().querySelectorAll('option'))
    .filter((option) => option.value !== '')
    .map((option) => ({
      label: option.textContent ?? '',
      hint: option.getAttribute('data-hint') ?? '',
    }));
}

function pickBoard(boardId: string) {
  const picker = document.querySelector('select[id$="-board-picker"]') as HTMLSelectElement;
  fireEvent.change(picker, { target: { value: boardId } });
}

afterEach(cleanup);

describe('the statuses a ticket trigger offers', () => {
  it('lists every status while no board narrows it', () => {
    renderForm();

    expect(offeredStatuses().map((option) => option.label)).toEqual([
      'Closed',
      'Closed',
      'Resolved',
      'Archived',
    ]);
    // Two boards' worth of statuses: each one says where it is from.
    expect(offeredStatuses().map((option) => option.hint)).toEqual([
      'Support',
      'NOC',
      'NOC',
      '',
    ]);
  });

  it('narrows to one board, and drops the attribution it no longer needs', () => {
    renderForm();
    pickBoard('board-support');

    // The NOC statuses are gone; the board-agnostic one still applies.
    expect(offeredStatuses()).toEqual([
      { label: 'Closed', hint: '' },
      { label: 'Archived', hint: '' },
    ]);
  });

  it('keeps each status attributed while several boards are selected', () => {
    renderForm();
    pickBoard('board-support');
    pickBoard('board-noc');

    expect(offeredStatuses()).toEqual([
      { label: 'Closed', hint: 'Support' },
      { label: 'Closed', hint: 'NOC' },
      { label: 'Resolved', hint: 'NOC' },
      { label: 'Archived', hint: '' },
    ]);
  });

  it('names the board on the chosen chips too, so the saved condition reads', () => {
    renderForm();
    pickBoard('board-support');
    pickBoard('board-noc');
    fireEvent.change(statusSelect(), { target: { value: 'status-noc-resolved' } });

    expect(screen.getByText('Resolved · NOC')).toBeInTheDocument();
  });

  it('takes a board’s statuses with it when the author removes that board', () => {
    renderForm();
    pickBoard('board-support');
    pickBoard('board-noc');
    fireEvent.change(statusSelect(), { target: { value: 'status-noc-resolved' } });
    fireEvent.change(statusSelect(), { target: { value: 'status-any' } });

    fireEvent.click(screen.getByRole('button', { name: 'Remove NOC' }));

    // The NOC status goes with its board; the board-agnostic one stays. Read
    // off the chips' own remove buttons, since the list carries these names too.
    expect(screen.queryByRole('button', { name: /Remove Resolved/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove Archived' })).toBeInTheDocument();
  });

  it('leaves a saved trigger’s statuses alone when it is opened', () => {
    // Board and status conditions are independent in storage, so a trigger may
    // name a status outside its boards. Opening the dialog must not edit it.
    renderForm({
      triggerId: 'trigger-1',
      templateId: 'template-1',
      triggerType: 'ticket_closed',
      enabled: true,
      triggerConditions: { board_id: ['board-support'], status_id: ['status-noc-resolved'] },
    });

    const chips = screen.getByText('Resolved');
    expect(chips).toBeInTheDocument();
    // And it is still not on offer in the list, because its board is not named.
    expect(offeredStatuses().map((option) => option.label)).toEqual(['Closed', 'Archived']);
  });
});
