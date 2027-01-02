/* @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TICKET_ASSIGNEE_ME, type ITicketListFilters } from '@alga-psa/types';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { TICKET_STATUS_FILTER_ALL, TICKET_STATUS_FILTER_OPEN } from '../lib/ticketStatusFilter';
import { ticketFilterReset, ticketFilterUpdate, ticketFilterValues, useTicketListFilters } from './ticketListFilters';

type Filters = Partial<ITicketListFilters>;

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (_key: string, first?: any, second?: any) => {
    const values = typeof first === 'object' ? first : second ?? {};
    return String(typeof first === 'string' ? first : first?.defaultValue ?? _key)
      .replace(/\{\{(\w+)\}\}/g, (_match, name) => String(values[name] ?? ''));
  };
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10) }),
  };
});
vi.mock('@alga-psa/teams/actions', () => ({ getTeamAvatarUrlsBatchAction: undefined }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: undefined }));
vi.mock('../actions/clientLookupActions', () => ({ searchClientsForPicker: vi.fn(async () => ({ clients: [], total: 0 })) }));

const where = (...clauses: Array<[string, string, unknown]>) =>
  ({ join: 'and' as const, clauses: clauses.map(([path, operator, value]) => ({ path, operator, value })) }) as ITicketListFilters['where'];

const status = (name: string, boardId: string) => ({ value: `id-${boardId}-${name}`, label: name, statusName: name, boardId });
const BILLING_ONLY = '__status_name__:Invoiced';
const source: Omit<Parameters<typeof useTicketListFilters>[0], 'filterValues'> = {
  id: 'tickets',
  boards: [{ board_id: 'b1', board_name: 'Support' }, { board_id: 'b2', board_name: 'Billing' }] as any,
  boardFilterState: 'active',
  onBoardFilterStateChange: vi.fn(),
  statuses: [status('New', 'b1'), status('New', 'b2'), status('Invoiced', 'b2')],
  statusOptions: [
    { value: TICKET_STATUS_FILTER_OPEN, label: 'All open statuses' },
    { value: TICKET_STATUS_FILTER_ALL, label: 'All statuses' },
    { value: BILLING_ONLY, label: 'Invoiced' },
  ],
  priorities: [{ value: 'all', label: 'All priorities' }, { value: 'p1', label: 'High' }],
  categories: [{ category_id: 'c1', category_name: 'Network' }, { category_id: 'c2', category_name: 'Printer' }] as any,
  onAddCategory: vi.fn(),
  tags: [{ tag_id: 't1', tag_text: 'vip' }] as any,
  users: [{ user_id: 'u1', first_name: 'Dorothy', last_name: 'Gale', user_type: 'internal' }] as any,
  teams: [{ team_id: 'team1', team_name: 'Field team', tenant: 't' }] as any,
  contacts: [{ contact_name_id: 'k1', full_name: 'Alice Liddell', client_id: 'client1' }] as any,
  contactsOfClientId: null,
  onContactsShownChange: vi.fn(),
  clientNames: { clients: { client1: { client_id: 'client1', client_name: 'Emerald City' } as any }, unresolved: new Set(['gone']), remember: vi.fn() },
  clientStatus: 'active',
  onClientStatusChange: vi.fn(),
  clientType: 'all',
  onClientTypeChange: vi.fn(),
  contactTags: [{ tag_id: 'ct1', tag_text: 'Decision maker' }] as any,
  clientTags: [{ tag_id: 'lt1', tag_text: 'Gold' }] as any,
  locations: [{ location_id: 'l1', location_name: 'Head office', client_name: 'Emerald City' }],
  contactGroups: [{ group_id: 'g1', name: 'Managers', client_name: 'Emerald City' }],
  offersResponseState: true,
  offersSlaStatus: true,
  offersResponsibility: true,
};

let rowWidth = 0;
let filters: ReturnType<typeof useTicketListFilters>;
let current: Filters;
const changes = vi.fn();

function List({ start, extra }: { start: Filters; extra?: Partial<typeof source> }) {
  const [filterValues, setFilterValues] = React.useState(start);
  current = filterValues;
  filters = useTicketListFilters({ ...source, ...extra, filterValues });
  const list = useListController({
    id: 'tickets',
    filters,
    address: false,
    kept: {
      search: '',
      values: ticketFilterValues(filters, filterValues),
      onChange: ({ values }) => {
        const update = ticketFilterUpdate(filters, filterValues, values);
        changes(update);
        setFilterValues((previous) => ({ ...previous, ...update }));
      },
    },
  });
  return <ListFilterToolbar controller={list} />;
}

const chips = () => screen.queryAllByRole('button', { name: /^Remove filter: / }).map((button) => button.getAttribute('aria-label')!.slice('Remove filter: '.length));
const removeChip = (label: string) => fireEvent.click(screen.getByRole('button', { name: `Remove filter: ${label}` }));
const button = () => screen.getByRole('button', { name: /^Filters/ });

beforeEach(() => {
  rowWidth = 900;
  changes.mockReset();
  // jsdom has no layout: the filters together are wider than the row.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => rowWidth);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.className.includes('w-max') ? 3000 : 0;
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Each filter: what the list holds, its chips, and what is left once the first chip is removed. */
const CASES: Array<{ key: string; set: Filters; chips: string[]; left: Filters }> = [
  { key: 'board', set: { boardIds: ['b1'], excludeBoardIds: ['b2'] }, chips: ['Board: Support', 'Board ≠ Billing'], left: { boardIds: undefined, excludeBoardIds: ['b2'] } },
  { key: 'client-id', set: { where: where(['client.id', 'not_in', ['client1', 'gone']]) }, chips: ['Client ≠ Emerald City', 'Client ≠ Unknown client'], left: { where: where(['client.id', 'not_in', ['gone']]) } },
  { key: 'contact', set: { contactId: 'k1' }, chips: ['Contact: Alice Liddell'], left: { contactId: undefined } },
  {
    key: 'assignee',
    set: { assignedToIds: [TICKET_ASSIGNEE_ME, 'u1'], assignedTeamIds: ['team1'], includeUnassigned: true },
    chips: ['Me', 'Dorothy Gale', 'Field team', 'Unassigned'],
    left: { assignedToIds: ['u1'], assignedTeamIds: ['team1'], includeUnassigned: true },
  },
  { key: 'status', set: { statusId: TICKET_STATUS_FILTER_ALL, showOpenOnly: false }, chips: ['Status: All statuses'], left: { statusId: TICKET_STATUS_FILTER_OPEN, showOpenOnly: true } },
  { key: 'responseState', set: { responseState: 'awaiting_client' }, chips: ['Response state: Awaiting client'], left: { responseState: undefined } },
  { key: 'priority', set: { priorityId: 'p1' }, chips: ['Priority: High'], left: { priorityId: 'all' } },
  { key: 'dueDate', set: { dueDateFilter: 'after', dueDateFrom: '2026-10-05T00:00:00.000Z' }, chips: ['Due date: After 2026-10-05'], left: { dueDateFilter: undefined, dueDateFrom: undefined } },
  { key: 'slaStatus', set: { slaStatusFilter: 'breached' }, chips: ['SLA status: Breached'], left: { slaStatusFilter: undefined } },
  { key: 'responsibility', set: { where: where(['seat_responsibility', 'equals', 'msp']) }, chips: ['Responsibility: MSP'], left: { where: undefined } },
  { key: 'category', set: { categoryIds: ['c1'], excludeCategoryIds: ['c2'] }, chips: ['Category: Network', 'Category ≠ Printer'], left: { categoryIds: undefined, excludeCategoryIds: ['c2'] } },
  { key: 'tags', set: { tags: ['vip', 'new'] }, chips: ['#vip', '#new'], left: { tags: ['new'] } },
  { key: 'contact-tags', set: { where: where(['contact.tags', 'in', ['ct1']]) }, chips: ['Requester tags = Decision maker'], left: { where: undefined } },
  { key: 'client-tags', set: { where: where(['client.tags', 'in', ['lt1']]) }, chips: ['Client tags = Gold'], left: { where: undefined } },
  { key: 'location-id', set: { where: where(['location_id', 'in', ['l1']]) }, chips: ['Location = Emerald City · Head office'], left: { where: undefined } },
  { key: 'contact-locations', set: { where: where(['contact.locations', 'in', ['l1']]) }, chips: ['Requester location = Emerald City · Head office'], left: { where: undefined } },
  { key: 'contact-group-id', set: { where: where(['contact_group_id', 'in', ['g1', 'x']]) }, chips: ['Contact group = Managers · Emerald City', 'Contact group = Unknown group'], left: { where: where(['contact_group_id', 'in', ['x']]) } },
];

describe('the filters of the ticket list', () => {
  it('are all covered here, in the order of the panel, and inactive on a fresh list', () => {
    render(<List start={{}} />);
    expect(filters.filter((filter) => !filter.linkOnly).map((filter) => filter.key)).toEqual(CASES.map((one) => one.key));
    expect(button()).toHaveTextContent(/^Filters$/);
    expect(chips()).toEqual([]);
    expect(document.getElementById('tickets-reset')).toHaveClass('invisible');
  });

  it.each(CASES)('$key: counts once, shows its chips and loses one with its chip', (one) => {
    render(<List start={one.set} />);
    expect(button()).toHaveTextContent(/^Filters1$/);
    expect(document.getElementById('tickets-reset')).not.toHaveClass('invisible');
    expect(chips()).toEqual(one.chips);
    removeChip(one.chips[0]);
    expect(chips()).toEqual(one.chips.slice(1));
    expect(current).toMatchObject(one.left);
    expect(changes).toHaveBeenCalledTimes(1);
    one.chips.slice(1).forEach(removeChip);
    expect(button()).toHaveTextContent(/^Filters$/);
  });

  it.each(CASES)('$key: reads back what it writes', (one) => {
    render(<List start={one.set} />);
    const filter = filters.find((candidate) => candidate.key === one.key)!;
    const value = filter.read(one.set);
    expect(filter.read(filter.write(value, one.set))).toEqual(value);
    expect(filter.read(filter.write(filter.defaultValue, one.set))).toEqual(filter.defaultValue);
  });

  it('names a report link in a chip that takes the whole link off, and Reset does the same', () => {
    const link: Filters = { reportScope: 'client', reportWhere: where(['priority_id', 'in', ['p1']]) };
    render(<List start={link} />);
    expect(chips()).toEqual(['Report filter applied']);
    expect(ticketFilterReset(filters, current)).toMatchObject({ reportScope: undefined, reportWhere: undefined });
    removeChip('Report filter applied');
    expect(changes).toHaveBeenCalledWith({ reportScope: undefined, reportWhere: undefined });
    expect(chips()).toEqual([]);
  });

  it('takes the one board and category of an older link, and retires them', () => {
    render(<List start={{ boardId: 'b1', categoryId: 'c1' }} />);
    expect(chips()).toEqual(['Board: Support', 'Category: Network']);
    removeChip('Board: Support');
    removeChip('Category: Network');
    expect(current).toMatchObject({ boardId: undefined, categoryId: undefined });
    expect(chips()).toEqual([]);
  });

  it('counts filters, not chips, and leaves the other `where` conditions alone', () => {
    render(<List start={{ tags: ['vip', 'new'], where: where(['contact.tags', 'in', ['ct1']], ['location_id', 'in', ['l1']], ['title', 'contains', 'vpn']) }} />);
    expect(button()).toHaveTextContent(/^Filters3$/);
    removeChip('Requester tags = Decision maker');
    expect(current.where).toEqual(where(['location_id', 'in', ['l1']], ['title', 'contains', 'vpn']));
    expect(button()).toHaveTextContent(/^Filters2$/);
  });

  it('shows a response state that a link set, also without the tracking', () => {
    render(<List start={{ responseState: 'none' }} extra={{ offersResponseState: false }} />);
    expect(chips()).toEqual(['Response state: No response state']);
    fireEvent.click(button());
    expect(document.querySelector('[data-list-filter="responseState"]')).toBeNull();
    removeChip('Response state: No response state');
    expect(current.responseState).toBeUndefined();
  });

  it('offers neither SLA status nor responsibility to a list without them', () => {
    render(<List start={{}} extra={{ offersSlaStatus: false, offersResponsibility: false }} />);
    expect(filters.map((filter) => filter.key)).not.toEqual(expect.arrayContaining(['slaStatus']));
    expect(filters.map((filter) => filter.key)).not.toEqual(expect.arrayContaining(['responsibility']));
  });

  it('clears the status that a new board does not have', () => {
    render(<List start={{ statusId: BILLING_ONLY, showOpenOnly: false }} />);
    const board = filters.find((filter) => filter.key === 'board')!;
    expect(board.write({ include: ['b2'], exclude: [] }, current)).toMatchObject({ boardIds: ['b2'], statusId: BILLING_ONLY });
    expect(board.write({ include: ['b1'], exclude: [] }, current)).toMatchObject({ boardIds: ['b1'], statusId: TICKET_STATUS_FILTER_OPEN, showOpenOnly: true });
  });

  it('clears a contact that the chosen clients rule out, in the same step', () => {
    render(<List start={{ contactId: 'k1' }} />);
    const client = filters.find((filter) => filter.key === 'client-id')!;
    expect(client.write({ mode: 'in', ids: ['client1'] }, current).contactId).toBe('k1');
    expect(client.write({ mode: 'in', ids: ['client2'] }, current).contactId).toBeUndefined();
  });

  it('keeps a picked day when "before" becomes "after", and drops it otherwise', () => {
    render(<List start={{}} />);
    const due = filters.find((filter) => filter.key === 'dueDate')!;
    const date = '2026-10-05T00:00:00.000Z';
    expect(due.write({ mode: 'after', date }, {})).toEqual({ dueDateFilter: 'after', dueDateFrom: date, dueDateTo: undefined });
    expect(due.write({ mode: 'before', date }, {})).toEqual({ dueDateFilter: 'before', dueDateFrom: undefined, dueDateTo: date });
    expect(due.write({ mode: 'overdue', date }, {})).toEqual({ dueDateFilter: 'overdue', dueDateFrom: undefined, dueDateTo: undefined });
  });

  it('builds on the step before when the assignee picker clears its three parts one by one', () => {
    render(<List start={{ assignedToIds: ['u1'], assignedTeamIds: ['team1'], includeUnassigned: true }} />);
    fireEvent.click(button());
    fireEvent.click(document.getElementById('tickets-assignee-filter') ?? document.querySelector('[data-list-filter="assignee"] button')!);
    fireEvent.click(screen.getByText('Clear all'));
    expect(current).toMatchObject({ assignedToIds: undefined, assignedTeamIds: undefined, includeUnassigned: false });
    expect(chips()).toEqual([]);
  });

  it('asks for the contacts only while the contact control is there', () => {
    const shown = vi.fn();
    render(<List start={{}} extra={{ onContactsShownChange: shown }} />);
    expect(shown).not.toHaveBeenCalled();
    fireEvent.click(button());
    expect(shown).toHaveBeenLastCalledWith(true);
    fireEvent.click(button());
    expect(shown).toHaveBeenLastCalledWith(false);
  });

  it('puts every filter back on Reset, and what has no control too', () => {
    const everything = CASES.reduce<Filters>((all, { set }) => ({ ...all, ...set }), {});
    render(<List start={{ ...everything, boardId: 'b1', categoryId: 'c1' }} extra={{ offersSlaStatus: false }} />);
    const reset = ticketFilterReset(filters, current);
    // What the list sent before its filters had one definition each.
    expect(reset).toEqual({
      boardId: undefined,
      boardIds: undefined,
      excludeBoardIds: undefined,
      contactId: undefined,
      statusId: TICKET_STATUS_FILTER_OPEN,
      priorityId: 'all',
      categoryId: undefined,
      categoryIds: undefined,
      excludeCategoryIds: undefined,
      showOpenOnly: true,
      tags: undefined,
      where: undefined,
      assignedToIds: undefined,
      assignedTeamIds: undefined,
      includeUnassigned: false,
      dueDateFilter: undefined,
      dueDateFrom: undefined,
      dueDateTo: undefined,
      responseState: undefined,
      slaStatusFilter: undefined,
    });
    expect(Object.keys(reset)).toEqual(expect.arrayContaining(['boardId', 'categoryId', 'slaStatusFilter', 'where', 'responseState']));
  });

  it('stand in the row on a screen that is wide enough', () => {
    rowWidth = 4000;
    render(<List start={{ priorityId: 'p1' }} />);
    expect(document.querySelectorAll('[data-list-filter]')).toHaveLength(CASES.length);
    expect(screen.queryByRole('button', { name: /^Filters/ })).toBeNull();
    expect(chips()).toEqual([]);
  });
});
