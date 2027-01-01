// @vitest-environment node

import { describe, expect, it } from 'vitest';
import type { IBoard } from '@alga-psa/types';
import {
  boardScopeWasCleared,
  ALL_BOARDS_TAB_ID,
  boardIdFromTabId,
  boardTabId,
  boardTabSelection,
  buildBoardSelectionFilterUpdate,
  buildBoardTabs,
  hasBoardFilterParam,
  resolveActiveBoardId,
  resolveInitialBoardTab,
  hasTicketViewFilterParams,
  shouldApplyBoardDefaultView,
} from './boardTabs';
import { NO_BOARD_VALUE } from './boardFilterValues';
import {
  createTicketStatusNameFilterValue,
  TICKET_STATUS_FILTER_ALL,
  TICKET_STATUS_FILTER_OPEN,
  type TicketStatusFilterOption,
} from './ticketStatusFilter';

const BOARD_A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const BOARD_B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const BOARD_C = 'cccccccc-cccc-4ccc-cccc-cccccccccccc';

function board(overrides: Partial<IBoard> & { board_id: string }): IBoard {
  return {
    tenant: 'tenant-1',
    is_inactive: false,
    // Pinned by default: these fixtures predate pinning and exercise ordering,
    // counts and labels, so they should keep exercising exactly that. Pinning
    // has its own cases below.
    is_pinned: true,
    ...overrides,
  } as IBoard;
}

// Statuses as getTicketFormOptions supplies them: board-scoped rows, plus the
// two sentinel entries that buildTicketStatusFilterOptions always re-adds.
const STATUS_OPTIONS: TicketStatusFilterOption[] = [
  { value: TICKET_STATUS_FILTER_OPEN, label: 'All open statuses' },
  { value: TICKET_STATUS_FILTER_ALL, label: 'All statuses' },
  { value: 'status-a-triage', label: 'Triage', statusName: 'Triage', boardId: BOARD_A, isClosed: false },
  { value: 'status-a-done', label: 'Done', statusName: 'Done', boardId: BOARD_A, isClosed: true },
  { value: 'status-b-waiting', label: 'Waiting on vendor', statusName: 'Waiting on vendor', boardId: BOARD_B, isClosed: false },
];

const TRIAGE = createTicketStatusNameFilterValue('Triage');
const WAITING_ON_VENDOR = createTicketStatusNameFilterValue('Waiting on vendor');

describe('board tab ids', () => {
  it('round-trips a board id through its tab id', () => {
    expect(boardTabId(BOARD_A)).not.toBe(ALL_BOARDS_TAB_ID);
    expect(boardIdFromTabId(boardTabId(BOARD_A))).toBe(BOARD_A);
  });

  it('maps the All tickets tab to a null board id in both directions', () => {
    expect(boardTabId(null)).toBe(ALL_BOARDS_TAB_ID);
    expect(boardIdFromTabId(ALL_BOARDS_TAB_ID)).toBeNull();
  });
});

describe('resolveActiveBoardId', () => {
  it('activates a board tab only for exactly one real board', () => {
    expect(resolveActiveBoardId([BOARD_A])).toBe(BOARD_A);
    expect(resolveActiveBoardId([])).toBeNull();
    expect(resolveActiveBoardId([BOARD_A, BOARD_B])).toBeNull();
  });

  it('treats the "no board" sentinel as the All tickets tab, not a board tab', () => {
    expect(resolveActiveBoardId([NO_BOARD_VALUE])).toBeNull();
  });
});

describe('tab selection -> filter state', () => {
  it('scopes the filter to a single board when a board tab is clicked', () => {
    const selection = boardTabSelection(BOARD_A);
    const update = buildBoardSelectionFilterUpdate({
      selectedBoards: selection.selectedBoards,
      excludedBoards: selection.excludedBoards,
      statusOptions: STATUS_OPTIONS,
      currentStatusId: TICKET_STATUS_FILTER_OPEN,
    });

    expect(update.boardIds).toEqual([BOARD_A]);
    expect(update.boardId).toBeUndefined();
    expect(update.excludeBoardIds).toBeUndefined();
    // Single-board scope is what makes the status dropdown board-scoped.
    expect(resolveActiveBoardId(update.boardIds!)).toBe(BOARD_A);
  });

  it('clears every board dimension when the All tickets tab is clicked', () => {
    const selection = boardTabSelection(null);
    const update = buildBoardSelectionFilterUpdate({
      selectedBoards: selection.selectedBoards,
      excludedBoards: selection.excludedBoards,
      statusOptions: STATUS_OPTIONS,
      currentStatusId: TICKET_STATUS_FILTER_OPEN,
    });

    expect(update.boardIds).toBeUndefined();
    expect(update.boardId).toBeUndefined();
    expect(update.excludeBoardIds).toBeUndefined();
  });

  it('keeps a status that still exists on the newly selected board', () => {
    const update = buildBoardSelectionFilterUpdate({
      selectedBoards: [BOARD_A],
      excludedBoards: [],
      statusOptions: STATUS_OPTIONS,
      currentStatusId: TRIAGE,
    });

    expect(update.statusId).toBe(TRIAGE);
    expect(update.showOpenOnly).toBe(false);
  });

  it('falls back to all-open when the current status does not exist on the new board', () => {
    const update = buildBoardSelectionFilterUpdate({
      selectedBoards: [BOARD_B],
      excludedBoards: [],
      statusOptions: STATUS_OPTIONS,
      currentStatusId: TRIAGE,
    });

    expect(update.statusId).toBe(TICKET_STATUS_FILTER_OPEN);
    expect(update.showOpenOnly).toBe(true);
  });

  it('keeps a board-specific status when switching back to All tickets', () => {
    // Unscoped options include every board's statuses, so nothing is dropped.
    const update = buildBoardSelectionFilterUpdate({
      selectedBoards: [],
      excludedBoards: [],
      statusOptions: STATUS_OPTIONS,
      currentStatusId: WAITING_ON_VENDOR,
    });

    expect(update.statusId).toBe(WAITING_ON_VENDOR);
  });

  it('preserves multi-select include/exclude sets from the picker', () => {
    const update = buildBoardSelectionFilterUpdate({
      selectedBoards: [BOARD_A, BOARD_B],
      excludedBoards: [BOARD_C],
      statusOptions: STATUS_OPTIONS,
      currentStatusId: TICKET_STATUS_FILTER_OPEN,
    });

    expect(update.boardIds).toEqual([BOARD_A, BOARD_B]);
    expect(update.excludeBoardIds).toEqual([BOARD_C]);
  });
});

describe('buildBoardTabs', () => {
  const boards = [
    board({ board_id: BOARD_B, board_name: 'Support', display_order: 2 }),
    board({ board_id: BOARD_A, board_name: 'Escalations', display_order: 1 }),
    board({ board_id: BOARD_C, board_name: 'Archived', is_inactive: true, display_order: 3 }),
  ];

  const buildWith = (activeBoardId: string | null, stats?: Record<string, { openTicketCount: number }> | null) =>
    buildBoardTabs({
      boards,
      activeBoardId,
      stats,
      allTabLabel: 'All tickets',
      unnamedBoardLabel: 'Unnamed board',
    });

  it('leads with All tickets and lists active boards in display order', () => {
    const tabs = buildWith(null);
    expect(tabs.map(tab => tab.label)).toEqual(['All tickets', 'Escalations', 'Support']);
    expect(tabs[0].id).toBe(ALL_BOARDS_TAB_ID);
    expect(tabs[0].boardId).toBeNull();
  });

  it('hides inactive boards unless one is currently selected', () => {
    expect(buildWith(null).some(tab => tab.boardId === BOARD_C)).toBe(false);

    const withArchived = buildWith(BOARD_C);
    const archivedTab = withArchived.find(tab => tab.boardId === BOARD_C);
    expect(archivedTab).toBeDefined();
    expect(archivedTab!.isInactive).toBe(true);
  });

  it('renders open-ticket counts when stats are available', () => {
    const tabs = buildWith(null, { [BOARD_A]: { openTicketCount: 7 } });
    expect(tabs.find(tab => tab.boardId === BOARD_A)!.openTicketCount).toBe(7);
    // A board missing from the stats map gets no pill rather than a fake zero.
    expect(tabs.find(tab => tab.boardId === BOARD_B)!.openTicketCount).toBeNull();
  });

  it('renders tabs without counts when the stats call failed or has not landed', () => {
    expect(buildWith(null, null).every(tab => tab.openTicketCount === null)).toBe(true);
    // getBoardListStats returns {} on error.
    expect(buildWith(null, {}).every(tab => tab.openTicketCount === null)).toBe(true);
  });

  it('never renders a count pill on All tickets', () => {
    const tabs = buildWith(null, { [BOARD_A]: { openTicketCount: 7 }, [BOARD_B]: { openTicketCount: 3 } });
    expect(tabs[0].openTicketCount).toBeNull();
  });

  it('excludes boards that are not pinned', () => {
    const tabs = buildBoardTabs({
      boards: [
        board({ board_id: BOARD_A, board_name: 'Escalations', display_order: 1 }),
        board({ board_id: BOARD_B, board_name: 'Support', display_order: 2, is_pinned: false }),
      ],
      activeBoardId: null,
      stats: null,
      allTabLabel: 'All tickets',
      unnamedBoardLabel: 'Unnamed board',
    });
    expect(tabs.map(tab => tab.label)).toEqual(['All tickets', 'Escalations']);
  });

  it('renders a transient tab for an unpinned board that is deep-linked to', () => {
    // The same escape-hatch clause that keeps a selected inactive board
    // representable: no new branch, and the tab disappears when you leave.
    const boardsWithUnpinned = [
      board({ board_id: BOARD_A, board_name: 'Escalations', display_order: 1 }),
      board({ board_id: BOARD_B, board_name: 'Support', display_order: 2, is_pinned: false }),
    ];
    const tabs = buildBoardTabs({
      boards: boardsWithUnpinned,
      activeBoardId: BOARD_B,
      stats: null,
      allTabLabel: 'All tickets',
      unnamedBoardLabel: 'Unnamed board',
    });
    expect(tabs.map(tab => tab.boardId)).toEqual([null, BOARD_A, BOARD_B]);
  });

  it('treats a board with no pinning decision as unpinned', () => {
    const tabs = buildBoardTabs({
      boards: [{ tenant: 'tenant-1', is_inactive: false, board_id: BOARD_A, board_name: 'Escalations' } as IBoard],
      activeBoardId: null,
      stats: null,
      allTabLabel: 'All tickets',
      unnamedBoardLabel: 'Unnamed board',
    });
    expect(tabs.map(tab => tab.label)).toEqual(['All tickets']);
  });

  it('renders All tickets alone when nothing is pinned, rather than hiding', () => {
    // A legitimate state: an admin unpinned everything. The screen must not lose
    // its navigation as a result.
    const tabs = buildBoardTabs({
      boards: [
        board({ board_id: BOARD_A, board_name: 'Escalations', is_pinned: false }),
        board({ board_id: BOARD_B, board_name: 'Support', is_pinned: false }),
      ],
      activeBoardId: null,
      stats: null,
      allTabLabel: 'All tickets',
      unnamedBoardLabel: 'Unnamed board',
    });
    expect(tabs).toHaveLength(1);
    expect(tabs[0].id).toBe(ALL_BOARDS_TAB_ID);
  });

  it('falls back to a placeholder label for an unnamed board', () => {
    const tabs = buildBoardTabs({
      boards: [board({ board_id: BOARD_A })],
      activeBoardId: null,
      stats: null,
      allTabLabel: 'All tickets',
      unnamedBoardLabel: 'Unnamed board',
    });
    expect(tabs[1].label).toBe('Unnamed board');
  });
});

describe('hasBoardFilterParam', () => {
  it.each([
    ['?boardId=x', true],
    ['?boardIds=x,y', true],
    ['?excludeBoardIds=x', true],
    ['', false],
    ['?statusId=x&page=2', false],
    ['?boardId=', false],
    ['?boardFilterState=all', true],
    ['?boardFilterState=active', false],
    ['?boardFilterState=inactive', false],
  ])('%s -> %s', (search, expected) => {
    expect(hasBoardFilterParam(search)).toBe(expected);
  });
});

describe('hasTicketViewFilterParams', () => {
  const CONTACT_A = '44444444-5555-4666-8777-888888888888';

  it('counts a shared contact link as a filter opinion', () => {
    // A link to "this client's tickets from this person" must outrank the
    // board's default view, exactly as ?clientId= already does — otherwise the
    // board's own filters would overwrite the link on arrival.
    expect(hasTicketViewFilterParams(`?contactId=${CONTACT_A}`)).toBe(true);
    expect(hasTicketViewFilterParams(`?clientId=x&contactId=${CONTACT_A}`)).toBe(true);
  });

  it('ignores an empty contact param', () => {
    expect(hasTicketViewFilterParams('?contactId=')).toBe(false);
  });
});

describe('URL probes on a server-built search string', () => {
  /**
   * The remembered board tab is resolved on the server now (see
   * server/src/app/msp/tickets/page.tsx), where there is no `window.location`
   * to read — the search string is rebuilt from Next's searchParams object via
   * `URLSearchParams.toString()`, which yields no leading `?` and re-encodes
   * repeated params. Both probes have to answer identically in that shape, or
   * the server would silently stop honouring a shared link.
   */
  const searchStringFrom = (params: Record<string, string | string[]>) =>
    new URLSearchParams(
      Object.entries(params).flatMap(([key, value]): [string, string][] =>
        Array.isArray(value) ? value.map(item => [key, item]) : [[key, value]]
      )
    ).toString();

  it('sees a board opinion with no leading question mark', () => {
    const search = searchStringFrom({ boardId: BOARD_A });
    expect(search.startsWith('?')).toBe(false);
    expect(hasBoardFilterParam(search)).toBe(true);
    expect(hasTicketViewFilterParams(search)).toBe(false);
  });

  it('sees no board opinion on a bare entry, so the preference gets its turn', () => {
    expect(hasBoardFilterParam(searchStringFrom({}))).toBe(false);
    expect(hasBoardFilterParam(searchStringFrom({ page: '2', pageSize: '50' }))).toBe(false);
  });

  it('sees a filter opinion in a repeated param', () => {
    // Next hands a repeated query param through as an array; flattened back to
    // `tags=a&tags=b` it still has to read as "this link means these tickets".
    expect(hasTicketViewFilterParams(searchStringFrom({ tags: ['urgent', 'vip'] }))).toBe(true);
  });

  it('survives values that need re-encoding', () => {
    const search = searchStringFrom({ searchQuery: 'disk full & failing' });
    expect(search).toContain('%26');
    expect(hasTicketViewFilterParams(search)).toBe(true);
  });
});

describe('resolveInitialBoardTab (URL beats preference)', () => {
  it('does not apply the preference when the URL names a board', () => {
    expect(resolveInitialBoardTab({
      urlHasBoardFilter: true,
      storedBoardId: BOARD_A,
      availableBoardIds: [BOARD_A, BOARD_B],
    })).toEqual({ apply: false, reason: 'url-wins' });
  });

  it('applies the stored board on a bare URL', () => {
    expect(resolveInitialBoardTab({
      urlHasBoardFilter: false,
      storedBoardId: BOARD_A,
      availableBoardIds: [BOARD_A, BOARD_B],
    })).toEqual({ apply: true, boardId: BOARD_A });
  });

  it.each([
    ['a fresh user', undefined],
    ['a null preference', null],
    ['an explicit All tickets preference', ''],
    ['a whitespace-only value', '   '],
  ])('lands on All tickets for %s', (_label, storedBoardId) => {
    expect(resolveInitialBoardTab({
      urlHasBoardFilter: false,
      storedBoardId: storedBoardId as string | null | undefined,
      availableBoardIds: [BOARD_A],
    })).toEqual({ apply: false, reason: 'no-preference' });
  });

  it('ignores a stored board that no longer exists', () => {
    expect(resolveInitialBoardTab({
      urlHasBoardFilter: false,
      storedBoardId: BOARD_C,
      availableBoardIds: [BOARD_A, BOARD_B],
    })).toEqual({ apply: false, reason: 'board-unavailable' });
  });
});

describe('hasTicketViewFilterParams', () => {
  it('ignores board scope and pagination, which are not filter opinions', () => {
    expect(hasTicketViewFilterParams('?boardId=abc')).toBe(false);
    expect(hasTicketViewFilterParams('?boardIds=a,b&excludeBoardIds=c')).toBe(false);
    expect(hasTicketViewFilterParams('?page=3&pageSize=50')).toBe(false);
    expect(hasTicketViewFilterParams('')).toBe(false);
  });

  it('detects a genuine filter opinion', () => {
    expect(hasTicketViewFilterParams('?priorityId=high')).toBe(true);
    expect(hasTicketViewFilterParams('?boardId=abc&statusId=open')).toBe(true);
    expect(hasTicketViewFilterParams('?sortBy=due_date')).toBe(true);
  });

  it('treats a present-but-empty param as no opinion', () => {
    expect(hasTicketViewFilterParams('?priorityId=')).toBe(false);
  });
});

describe('shouldApplyBoardDefaultView', () => {
  it('always applies on a tab click, even when the URL carries filter params', () => {
    // THE regression this function exists for. updateURLWithFilters writes the
    // live filter state back into the address bar, so after the first arrival
    // the URL almost always "has an opinion" — but it is the app's own echo,
    // not a shared link. Letting it veto a click meant the second board you
    // visited silently wore the first board's filters, forever after.
    expect(shouldApplyBoardDefaultView({ trigger: 'tab-click', urlHasFilterOpinion: true })).toBe(true);
    expect(shouldApplyBoardDefaultView({ trigger: 'tab-click', urlHasFilterOpinion: false })).toBe(true);
  });

  it('lets a filter-bearing entry URL win on first paint', () => {
    expect(shouldApplyBoardDefaultView({ trigger: 'initial', urlHasFilterOpinion: true })).toBe(false);
  });

  it('applies on first paint when the entry URL expressed no filter opinion', () => {
    expect(shouldApplyBoardDefaultView({ trigger: 'initial', urlHasFilterOpinion: false })).toBe(true);
  });

  it('keeps a shared link authoritative for exactly one arrival', () => {
    // A deep link with filters wins on entry...
    expect(shouldApplyBoardDefaultView({ trigger: 'initial', urlHasFilterOpinion: true })).toBe(false);
    // ...but the user then clicking to another board is a navigation, and that
    // board must look like itself rather than inherit the link's filters.
    expect(shouldApplyBoardDefaultView({ trigger: 'tab-click', urlHasFilterOpinion: true })).toBe(true);
  });
});

describe('boardScopeWasCleared', () => {
  it('is true when a single board becomes none', () => {
    expect(boardScopeWasCleared(['b1'], [])).toBe(true);
  });
  it('is true when a single board becomes many', () => {
    expect(boardScopeWasCleared(['b1'], ['b1', 'b2'])).toBe(true);
  });
  it('is true when a single board becomes the no-board sentinel', () => {
    expect(boardScopeWasCleared(['b1'], [NO_BOARD_VALUE])).toBe(true);
  });
  it('is false when there was no single board before', () => {
    expect(boardScopeWasCleared([], [])).toBe(false);
    expect(boardScopeWasCleared(['b1', 'b2'], [])).toBe(false);
  });
  it('is false when a single board becomes a different single board', () => {
    expect(boardScopeWasCleared(['b1'], ['b2'])).toBe(false);
  });
});
