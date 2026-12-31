import { describe, it, expect } from 'vitest';
import {
  computeColumnFit,
  getColumnLayout,
  getColumnSizeConfig,
} from '@alga-psa/ui/components/dataTableColumnFit';
import { COLUMN_KINDS } from '@alga-psa/ui/components/dataTableColumnKinds';
import type { ColumnDefinition } from '@alga-psa/types';

const col = (
  dataIndex: string,
  width?: string,
  title: string = dataIndex,
  render?: ColumnDefinition<any>['render']
): ColumnDefinition<any> => ({ title, dataIndex, width, render });

const fit = (columns: ColumnDefinition<any>[], containerWidth: number) =>
  computeColumnFit(columns, containerWidth, getColumnLayout(columns, containerWidth));

const sizeOf = (column: ColumnDefinition<any>, columns: ColumnDefinition<any>[], containerWidth: number) =>
  getColumnSizeConfig(column, getColumnLayout(columns, containerWidth)).size;

// Mirrors the client contacts tab: percent widths summing slightly over 100%.
const contactsColumns = [
  col('full_name', '40%', 'Name'),
  col('email', '30%', 'Email'),
  col('default_phone_number', '30%', 'Phone Number'),
  col('actions', '5%', 'Actions', () => null),
];

// Mirrors the tickets table: many columns with small percentages.
const ticketsColumns = [
  col('selection', '4%', ''),
  col('ticket_number', '7%', 'Ticket Number'),
  col('title', '16%', 'Title'),
  col('status_name', '8%', 'Status'),
  col('priority_name', '7%', 'Priority'),
  col('sla_policy_id', '5%', 'SLA'),
  col('board_name', '7%', 'Board'),
  col('category_name', '7%', 'Category'),
  col('client_name', '9%', 'Client'),
  col('assigned_to_name', '8%', 'Assigned To'),
  col('due_date', '9%', 'Due Date'),
  col('entered_at', '10%', 'Created'),
  col('entered_by_name', '6%', 'Created By'),
  col('tags', '8%', 'Tags'),
];

describe('computeColumnFit', () => {
  it('shows every column of a ~100%-sum percent table at common container widths', () => {
    for (const width of [900, 1100, 1300, 1600, 1900]) {
      const { visibleColumnIds } = fit(contactsColumns, width);
      expect(visibleColumnIds, `container ${width}px`).toEqual([
        'full_name',
        'email',
        'default_phone_number',
        'actions',
      ]);
    }
  });

  it('preserves the original column order in the visible list', () => {
    const { visibleColumnIds } = fit(contactsColumns, 1300);
    expect(visibleColumnIds).toEqual(contactsColumns.map(c => c.dataIndex));
  });

  it('hides columns instead of squeezing a many-column table below readable widths', () => {
    const { visibleColumnIds } = fit(ticketsColumns, 1200);
    // Some columns must be hidden so "show all" + scroll is offered.
    expect(visibleColumnIds.length).toBeLessThan(ticketsColumns.length);
    expect(visibleColumnIds.length).toBeGreaterThan(4);
  });

  it('keeps a localized actions column visible when it is the last column', () => {
    // German UI: the title is "Aktionen", so detection must work via dataIndex.
    const columns = [
      col('name', '40%', 'Name'),
      col('email', '40%', 'E-Mail'),
      col('phone', '40%', 'Telefonnummer'),
      col('notes', '40%', 'Notizen'),
      col('actions', '5%', 'Aktionen', () => null),
    ];
    const { visibleColumnIds } = fit(columns, 400);
    expect(visibleColumnIds).toContain('actions');
    expect(visibleColumnIds.length).toBeLessThan(columns.length);
  });

  it('shrinks the next column into leftover space instead of hiding it', () => {
    const columns = [
      col('a', '300px'),
      col('b', '300px'),
      col('c', '180px'),
    ];
    const { visibleColumnIds, sizeOverrides } = fit(columns, 700);
    // c does not fit at 180px (300+300+180 > 700) but fits at its 96px minimum.
    expect(visibleColumnIds).toEqual(['a', 'b', 'c']);
    expect(sizeOverrides).toEqual({ c: 100 });
  });

  it('hides the next column when even its minimum width does not fit', () => {
    const columns = [
      col('a', '320px'),
      col('b', '320px'),
      col('c', '180px'),
    ];
    const { visibleColumnIds, sizeOverrides } = fit(columns, 700);
    // Remaining space is 60px, below the 96px regular-column minimum.
    expect(visibleColumnIds).toEqual(['a', 'b']);
    expect(sizeOverrides).toEqual({});
  });

  it('always includes the first prioritized column even if it overflows alone', () => {
    const { visibleColumnIds } = fit([col('a', '600px'), col('b', '600px')], 400);
    expect(visibleColumnIds).toEqual(['a']);
  });
});

describe('getColumnSizeConfig', () => {
  it('resolves percent widths against the container, not a fixed design width', () => {
    const columns = [col('half', '50%'), col('rest', '50%')];
    expect(sizeOf(columns[0], columns, 1000)).toBeLessThanOrEqual(500);
    expect(sizeOf(columns[0], columns, 1000)).toBeGreaterThan(400);
  });

  it('normalizes percent widths when they sum to more than 100%', () => {
    const columns = [col('a', '100%'), col('b', '100%')];
    const a = sizeOf(columns[0], columns, 800);
    const b = sizeOf(columns[1], columns, 800);
    expect(a + b).toBeLessThanOrEqual(800);
    expect(a).toBe(b);
  });

  it('never squeezes a percent-width column below its natural width', () => {
    const columns = ticketsColumns;
    // 6% of ~1600px is ~95px; short text that is not measured gets 160.
    const createdBy = columns.find(c => c.dataIndex === 'entered_by_name')!;
    expect(sizeOf(createdBy, columns, 1600)).toBeGreaterThanOrEqual(160);
  });

  it('reads a rem width as rem, not as that many pixels', () => {
    // '18rem' used to fall through to the bare-number branch and resolve to 18
    // pixels, so the column collapsed to its minimum with nothing to say why.
    const columns = [col('wide', '18rem'), col('rest', '50%')];
    expect(sizeOf(columns[0], columns, 1000)).toBe(288);
  });

  it('honors explicit pixel widths without applying the natural floor', () => {
    const columns = [col('narrow', '120px', 'Some Long Column Title')];
    expect(sizeOf(columns[0], columns, 1600)).toBe(120);
  });

  it.each(['selection', 'checkbox', 'select'])(
    'pins the %s column to checkbox width regardless of declared percentage',
    (id) => {
      const columns = [col(id, '5%', ''), col('name', '95%', 'Name')];
      expect(sizeOf(columns[0], columns, 1900)).toBeLessThanOrEqual(56);
      expect(sizeOf(columns[0], columns, 1900)).toBeGreaterThanOrEqual(44);
    }
  );

  it('caps compact columns like tags at their maximum', () => {
    const columns = [col('tags', '30%', ''), col('name', '70%', 'Name')];
    expect(sizeOf(columns[0], columns, 1900)).toBeLessThanOrEqual(180);
  });
});

describe('computeColumnFit shrinkable columns (minWidth)', () => {
  const shrinkCol = (dataIndex: string, width: string, minWidth?: string): ColumnDefinition<any> => ({
    title: dataIndex,
    dataIndex,
    width,
    minWidth,
  });
  const total = (columns: ColumnDefinition<any>[], result: ReturnType<typeof fit>) =>
    columns
      .filter(c => result.visibleColumnIds.includes(c.dataIndex as string))
      .reduce((sum, c) => sum + (result.sizeOverrides[c.dataIndex as string]
        ?? getColumnSizeConfig(c).size), 0);

  it('shrinks columns before hiding any and fills the container exactly', () => {
    const columns = [shrinkCol('a', '300px', '100px'), shrinkCol('b', '300px', '100px'), shrinkCol('c', '200px')];
    const result = fit(columns, 600);
    expect(result.visibleColumnIds).toEqual(['a', 'b', 'c']);
    expect(total(columns, result)).toBe(600);
  });

  it('shares the deficit in proportion to slack, remainder to the last shrinkable column', () => {
    // slack a=200, b=100 (total 300); deficit 100 => a cut floor(66.67)=66, b cut 33, remainder 1 -> b
    const columns = [shrinkCol('a', '300px', '100px'), shrinkCol('b', '200px', '100px'), shrinkCol('c', '200px')];
    const result = fit(columns, 600);
    expect(result.sizeOverrides).toEqual({ a: 234, b: 166 });
    expect(total(columns, result)).toBe(600);
  });

  it('never goes below minSize and resumes hiding once the minimum total overflows', () => {
    const columns = [shrinkCol('a', '300px', '100px'), shrinkCol('b', '300px', '100px'), shrinkCol('c', '200px')];
    const atMin = fit(columns, 400);
    expect(atMin.visibleColumnIds).toEqual(['a', 'b', 'c']);
    expect(atMin.sizeOverrides).toEqual({ a: 100, b: 100 });
    // 350: a and b sit at their minimum and the fixed column takes the leftover (existing rule).
    expect(fit(columns, 350).sizeOverrides).toEqual({ a: 100, b: 100, c: 150 });
    // 250: even the minimum total (400) overflows and the leftover (50) is under c's floor.
    const tooNarrow = fit(columns, 250);
    expect(tooNarrow.visibleColumnIds).toEqual(['a', 'b']);
    for (const [id, size] of Object.entries(tooNarrow.sizeOverrides)) {
      const column = columns.find(c => c.dataIndex === id)!;
      expect(size).toBeGreaterThanOrEqual(getColumnSizeConfig(column).minSize);
    }
  });

  it('leaves columns at their preferred size when everything fits', () => {
    const columns = [shrinkCol('a', '300px', '100px'), shrinkCol('b', '200px')];
    expect(fit(columns, 800)).toEqual({
      visibleColumnIds: ['a', 'b'], widths: { a: 300, b: 200 }, neededWidth: 500, sizeOverrides: {}, hiddenCount: 0,
    });
  });

  it('lowers the 96px floor, parses rem, and holds the 40px absolute floor', () => {
    const columns = [shrinkCol('a', '72px', '72px'), shrinkCol('b', '200px', '5rem'), shrinkCol('c', '200px', '10px')];
    expect(getColumnSizeConfig(columns[0])).toMatchObject({ size: 72, minSize: 72 });
    expect(getColumnSizeConfig(columns[1])).toMatchObject({ size: 200, minSize: 80 });
    expect(getColumnSizeConfig(columns[2])).toMatchObject({ size: 200, minSize: 40 });
  });

  it('ignores percent minWidth and keeps minSize <= size', () => {
    expect(getColumnSizeConfig(shrinkCol('a', '200px', '50%')).minSize).toBe(96);
    // minWidth replaces the floor used to clamp the preferred size, so size is raised to it.
    expect(getColumnSizeConfig(shrinkCol('a', '100px', '150px'))).toMatchObject({ size: 150, minSize: 150 });
  });

  it('is a plain greedy fit in keep order for px columns without minWidth', () => {
    // Reference: first column always, then by keep, then by position; no shrink step.
    const reference = (columns: ColumnDefinition<any>[], width: number) => {
      const layout = getColumnLayout(columns, width);
      const rank = (c: ColumnDefinition<any>) => (typeof c.keep === 'number' ? c.keep : Infinity);
      const [first, ...rest] = columns;
      const order = [first, ...rest.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)))];
      const visible = new Set<string>();
      const overrides: Record<string, number> = {};
      let used = 0;
      for (const c of order) {
        const { size, minSize } = getColumnSizeConfig(c, layout);
        const id = c.dataIndex as string;
        if (visible.size > 0 && used + size > width) {
          const remaining = width - used;
          if (remaining >= minSize) {
            overrides[id] = remaining;
            visible.add(id);
          }
          break;
        }
        used += size;
        visible.add(id);
      }
      return {
        visibleColumnIds: columns.map(c => c.dataIndex as string).filter(id => visible.has(id)),
        sizeOverrides: overrides,
        hiddenCount: columns.length - visible.size,
      };
    };
    const sets: ColumnDefinition<any>[][] = [
      [col('id', '280px'), col('a', '96px'), col('b', '220px'), col('c', '160px'), col('d', '520px'), col('e', '96px')],
      [col('a', '200px'), { ...col('b', '200px'), keep: 3 }, { ...col('c', '160px'), keep: 1 }, col('d', '96px'), { ...col('e', '160px'), keep: 2 }],
    ];
    for (const columns of sets) {
      for (const width of [300, 500, 824, 1000, 1372, 1600, 2000]) {
        expect(fit(columns, width)).toMatchObject(reference(columns, width));
      }
    }
  });
});

describe('computeColumnFit keep', () => {
  const keep = (column: ColumnDefinition<any>, value: ColumnDefinition<any>['keep']) => ({ ...column, keep: value });

  it('never hides a marked column in the middle of a narrow table', () => {
    const columns = [col('name', '200px'), col('a', '200px'), keep(col('ignore', '100px'), 'always'), col('b', '200px')];
    const result = fit(columns, 320);
    expect(result.visibleColumnIds).toEqual(['name', 'ignore']);
    expect(result.hiddenCount).toBe(2);
  });

  it('shrinks never-hidden columns to their minimum, then lets the table scroll', () => {
    const columns = [keep(col('a', '300px'), 'always'), keep(col('b', '200px'), 'always'), col('c', '96px')];
    const narrow = fit(columns, 400);
    expect(narrow.visibleColumnIds).toEqual(['a', 'b']);
    expect(narrow.sizeOverrides.a + narrow.sizeOverrides.b).toBe(400);
    expect(narrow.sizeOverrides.a).toBeGreaterThan(narrow.sizeOverrides.b);
    expect(fit(columns, 150)).toMatchObject({ visibleColumnIds: ['a', 'b'], sizeOverrides: { a: 96, b: 96 }, hiddenCount: 1 });
  });

  it('does not cut the buttons of an actions column with a fixed width', () => {
    const columns = [col('name', '300px'), keep(col('row_id', '260px', 'Actions', () => null), 'always')];
    expect(fit(columns, 300).sizeOverrides).toEqual({ name: 96 });
  });

  it('hides by the declared order, whatever the position or width', () => {
    const columns = [
      col('name', '200px'),
      keep(col('auto_pay', '150px'), 3),
      keep(col('status', '160px'), 2),
      col('unmarked', '100px'),
      keep(col('amount', '160px'), 1),
    ];
    // Leaves first: unmarked, then 3, 2, 1.
    expect(fit(columns, 710).visibleColumnIds).toEqual(['name', 'auto_pay', 'status', 'amount']);
    expect(fit(columns, 560).visibleColumnIds).toEqual(['name', 'status', 'amount']);
    expect(fit(columns, 400).visibleColumnIds).toEqual(['name', 'amount']);
  });

  it('a numbered first column gives up its default place', () => {
    const columns = [keep(col('row', '100px'), 2), keep(col('name', '200px'), 'always'), keep(col('status', '100px'), 1)];
    expect(fit(columns, 300).visibleColumnIds).toEqual(['name', 'status']);
  });

  it.each([
    ['id', col('actions', undefined, 'Whatever', () => null), []],
    ['English title', col('row_id', undefined, 'Actions', () => null), []],
    ['title in the current language', col('row_id', undefined, 'Aktionen', () => null), ['Aktionen']],
  ])('keeps selection, first data column and trailing actions by %s when nothing is marked', (_name, actions, actionTitles) => {
    const columns = [col('selection', '4%', ''), col('name', '200px'), col('a', '200px'), col('b', '200px'), actions];
    const { visibleColumnIds } = computeColumnFit(columns, 400, getColumnLayout(columns, 400), { actionTitles });
    expect(visibleColumnIds).toEqual(['selection', 'name', actions.dataIndex]);
  });

  it('gives an unmarked column nothing for being called id or for declaring a width', () => {
    const columns = [col('name', '200px'), col('a', '160px'), col('sized', '120px'), col('id', '120px')];
    expect(fit(columns, 370).visibleColumnIds).toEqual(['name', 'a']);
  });
});

describe('computeColumnFit kinds and content', () => {
  type Kind = ColumnDefinition<any>['kind'];
  const kindCol = (dataIndex: string, kind?: Kind, extra: Partial<ColumnDefinition<any>> = {}) => (
    { title: dataIndex, dataIndex, kind, ...extra } as ColumnDefinition<any>
  );
  const fitWith = (columns: ColumnDefinition<any>[], width: number, options: Parameters<typeof computeColumnFit>[3]) =>
    computeColumnFit(columns, width, getColumnLayout(columns, width), options);
  const sum = (widths: Record<string, number>) => Object.values(widths).reduce((total, width) => total + width, 0);

  it.each(Object.entries(COLUMN_KINDS).filter(([kind]) => kind !== 'control'))(
    'keeps the content of a %s column inside the limits of the kind',
    (kind, { min, max, base }) => {
      const size = (measured?: number) => getColumnSizeConfig(kindCol('c', kind as Kind), undefined, { measured }).size;
      expect(size(1)).toBe(min);
      expect(size(2000)).toBe(max);
      expect(size(min + 7)).toBe(min + 7);
      // Not measured (server render, hidden tab).
      expect(size(0)).toBe(base);
      expect(size()).toBe(base);
    }
  );

  it('does not measure a field that fills its cell', () => {
    expect(getColumnSizeConfig(kindCol('c', 'control'), undefined, { measured: 300 }).size).toBe(COLUMN_KINDS.control.base);
  });

  it('gives spare width only to the columns that grow, by weight', () => {
    const columns = [kindCol('n', 'name'), kindCol('l', 'longText'), kindCol('t'), kindCol('s', 'status'), kindCol('d', 'date')];
    const { widths } = fitWith(columns, 1000, { measured: { n: 300, l: 200, t: 100, s: 100, d: 120 } });
    // 180 spare: 3 + 2 + 1 shares of 30.
    expect(widths).toEqual({ n: 390, l: 260, t: 130, s: 100, d: 120 });
  });

  it('fills the container exactly while a growing column has room left', () => {
    const columns = [kindCol('n', 'name'), kindCol('t'), kindCol('s', 'status')];
    for (let width = 640; width <= 820; width++) {
      expect(sum(fitWith(columns, width, { measured: { n: 471, t: 100, s: 100 } }).widths)).toBe(Math.min(width, 820));
    }
  });

  it('ends the table where every growing column is at its maximum', () => {
    const columns = [kindCol('n', 'name'), kindCol('t'), kindCol('s', 'status')];
    const { widths } = fitWith(columns, 2000, { measured: { n: 250, t: 100, s: 100 } });
    expect(widths).toEqual({ n: 480, t: 240, s: 100 });
  });

  it('ends with the table when nothing is cut', () => {
    const columns = [kindCol('n', 'name'), kindCol('t'), kindCol('s', 'status')];
    const { neededWidth, widths } = fitWith(columns, 2000, { measured: { n: 250, t: 100, s: 100 } });
    expect(neededWidth).toBe(820);
    expect(sum(widths)).toBe(820);
  });

  it('shows cut content in full before the card ends, whatever the kind or the declared width', () => {
    // Service requests: name and description declare nothing.
    const columns = [kindCol('n'), kindCol('d'), kindCol('s'), kindCol('u'), kindCol('actions')];
    const measured = { n: 338, d: 435, s: 87, u: 165, actions: 89 };
    expect(fitWith(columns, 1638, { measured })).toMatchObject({
      widths: { n: 338, d: 435, s: 240, u: 240, actions: 89 }, neededWidth: 1342,
    });
    const others = [kindCol('n', 'name'), kindCol('i', 'identifier'), kindCol('p', undefined, { width: '150px' }), kindCol('c', undefined, { width: '10%' })];
    expect(fitWith(others, 4000, { measured: { n: 600, i: 260, p: 190, c: 700 } }).widths).toEqual({ n: 600, i: 260, p: 190, c: 700 });
  });

  it('takes the room for cut content from columns that have more than they need', () => {
    const columns = [kindCol('n'), kindCol('d'), kindCol('s'), kindCol('u'), kindCol('actions')];
    const { widths, neededWidth } = fitWith(columns, 1158, { measured: { n: 338, d: 435, s: 87, u: 165, actions: 89 } });
    expect(neededWidth).toBe(1158);
    expect(widths.n).toBe(338);
    expect(widths.d).toBe(435);
    expect(widths.s).toBeLessThan(240);
  });

  it('gives what is left to cut content until the room runs out: badges first, then text by weight', () => {
    const columns = [kindCol('l', 'longText'), kindCol('t'), kindCol('s', 'status')];
    const { widths, neededWidth } = fitWith(columns, 1000, { measured: { l: 5000, t: 3000, s: 230 } });
    // 160 spare: 30 for the badge, then 2 + 1 shares.
    expect(neededWidth).toBe(1000);
    expect(widths.s).toBe(230);
    expect(widths.l).toBeGreaterThan(400);
    expect(widths.t).toBeGreaterThan(240);
    expect(widths.l - 400).toBeGreaterThan(widths.t - 240);
  });

  it('serves cut content before it stretches a column', () => {
    const columns = [kindCol('n', 'name'), kindCol('t'), kindCol('s', 'status')];
    // 370 spare: 30 for the badge, the rest stretches the text columns, 3 + 1 shares.
    const { widths, neededWidth } = fitWith(columns, 920, { measured: { n: 250, t: 100, s: 230 } });
    expect(widths.s).toBe(230);
    expect(neededWidth).toBe(920);
  });

  it('does not widen a dragged column whose content is cut', () => {
    const columns = [kindCol('n', 'name'), kindCol('t')];
    expect(fitWith(columns, 2000, { measured: { n: 600, t: 100 }, remembered: { n: 90 } }).widths).toEqual({ n: 90, t: 240 });
  });

  describe('a card that is wider for its toolbar (floor)', () => {
    it('shares the rest among the columns that grow, by weight and past their maximum', () => {
      const columns = [kindCol('n', 'name'), kindCol('t'), kindCol('s', 'status')];
      const measured = { n: 250, t: 100, s: 100 };
      const result = fitWith(columns, 2000, { measured, floor: 900 });
      // 80 more than the table needs: 3 + 1 shares.
      expect(result.widths).toEqual({ n: 540, t: 260, s: 100 });
      expect(result.neededWidth).toBe(820);
      expect(sum(fitWith(columns, 2000, { measured, floor: 907 }).widths)).toBe(907);
      expect(fitWith(columns, 2000, { measured, floor: 700 }).widths).toEqual({ n: 480, t: 240, s: 100 });
    });

    it('gives it to the first column with data when none grows', () => {
      const columns = [kindCol('sel', 'selection'), kindCol('i', 'identifier'), kindCol('s', 'status'), kindCol('actions')];
      const measured = { sel: 50, i: 110, s: 90, actions: 60 };
      expect(fitWith(columns, 2000, { measured, floor: 500 }).widths).toEqual({ sel: 50, i: 300, s: 90, actions: 60 });
      expect(fitWith(columns, 2000, { measured, floor: 500, remembered: { i: 100 } }).widths).toEqual({ sel: 50, i: 100, s: 290, actions: 60 });
      const dragged = { sel: 50, i: 100, s: 100, actions: 60 };
      expect(sum(fitWith(columns, 2000, { measured, floor: 500, remembered: dragged }).widths)).toBe(500);
    });

    it('never passes the room there is', () => {
      const columns = [kindCol('i', 'identifier')];
      expect(sum(fitWith(columns, 400, { measured: { i: 100 }, floor: 900 }).widths)).toBe(400);
    });
  });

  describe('percent widths', () => {
    // The interactions feed: 96% declared, no kinds.
    const columns = [
      kindCol('title', undefined, { width: '26%' }), kindCol('status', undefined, { width: '12%' }),
      kindCol('client', undefined, { width: '15%' }), kindCol('contact', undefined, { width: '15%' }),
      kindCol('user', undefined, { width: '14%' }), kindCol('date', undefined, { width: '14%' }),
    ];
    const measured = { title: 300, status: 170, client: 200, contact: 210, user: 140, date: 165 };

    it('does not stretch a column when the table has room: the card ends with the table', () => {
      const { widths, neededWidth } = fitWith(columns, 2400, { measured });
      expect(neededWidth).toBeLessThan(2400);
      expect(sum(widths)).toBe(neededWidth);
      columns.forEach(({ dataIndex }) => {
        const id = dataIndex as keyof typeof measured;
        const widest = id === 'title' ? COLUMN_KINDS.name.max : COLUMN_KINDS.text.max;
        expect(widths[id]).toBeGreaterThanOrEqual(measured[id]);
        expect(widths[id]).toBeLessThanOrEqual(Math.max(widest, measured[id]));
      });
      // The same as with no width at all.
      expect(widths).toEqual(fitWith(columns.map(column => ({ ...column, width: undefined })), 2400, { measured }).widths);
    });

    it('keeps the declared proportion when the columns do not all fit at their content', () => {
      expect(fitWith(columns, 1000, { measured }).widths).toEqual({
        title: 268, status: 147, client: 147, contact: 147, user: 147, date: 144,
      });
    });

    it('shares the room of a wider toolbar by the declared proportion', () => {
      const { widths, neededWidth } = fitWith(columns, 2400, { measured });
      const wide = fitWith(columns, 2400, { measured, floor: neededWidth + 96 }).widths;
      expect(wide).toEqual({
        title: widths.title + 26, status: widths.status + 12, client: widths.client + 15,
        contact: widths.contact + 15, user: widths.user + 14, date: widths.date + 14,
      });
    });
  });

  it('keeps every column at its content when none grows', () => {
    const columns = [kindCol('i', 'identifier'), kindCol('s', 'status'), kindCol('d', 'date')];
    const measured = { i: 110, s: 90, d: 130 };
    expect(fitWith(columns, 1200, { measured }).widths).toEqual(measured);
  });

  it('narrows text to its minimum before it hides a column', () => {
    const columns = [kindCol('n', 'name'), kindCol('t', undefined, { keep: 1 }), kindCol('s', 'status', { keep: 2 })];
    const measured = { n: 400, t: 200, s: 100 };
    expect(fitWith(columns, 416, { measured }).widths).toEqual({ n: 220, t: 96, s: 100 });
    expect(fitWith(columns, 415, { measured }).visibleColumnIds).toEqual(['n', 't']);
  });

  it('never squeezes a column that does not grow into leftover room', () => {
    const columns = [kindCol('n', 'name'), kindCol('d', 'date')];
    expect(fitWith(columns, 220 + 139, { measured: { n: 220, d: 140 } }).visibleColumnIds).toEqual(['n']);
  });

  it('lets a name go below its minimum only when the never-hidden columns do not fit', () => {
    const columns = [
      kindCol('sel', 'selection', { keep: 'always' }),
      kindCol('n', 'name', { keep: 'always' }),
      kindCol('s', 'status', { keep: 1 }),
      kindCol('a', 'actions', { keep: 'always' }),
    ];
    const measured = { sel: 50, n: 300, s: 90, a: 60 };
    expect(fitWith(columns, 330, { measured }).widths).toEqual({ sel: 50, n: 220, a: 60 });
    expect(fitWith(columns, 278, { measured }).widths).toEqual({ sel: 50, n: 168, a: 60 });
    // Narrower still: the table scrolls, and the buttons keep their room.
    expect(fitWith(columns, 200, { measured }).widths).toEqual({ sel: 50, n: 140, a: 60 });
  });

  it('takes a declared px width as it is when its content fits, and gives it no spare room', () => {
    const columns = [kindCol('n', 'name', { width: '300px' }), kindCol('t')];
    expect(fitWith(columns, 1000, { measured: { n: 120, t: 100 } }).widths).toEqual({ n: 300, t: 240 });
  });

  it('gives an actions column with a percent width the room of its buttons', () => {
    const columns = [kindCol('n', 'name'), kindCol('actions', undefined, { width: '5%' })];
    expect(fitWith(columns, 1000, { measured: { n: 200, actions: 130 } }).widths.actions).toBe(130);
  });

  it('stops row buttons at the maximum of the kind in a full table unless the column declares a wider minimum', () => {
    const actionsWidth = (minWidth: string | undefined, containerWidth: number) => {
      const columns = [kindCol('n', 'name'), kindCol('t'), kindCol('actions', undefined, { minWidth })];
      return fitWith(columns, containerWidth, { measured: { n: 200, t: 100, actions: 293 } }).widths.actions;
    };
    expect(actionsWidth(undefined, 500)).toBe(COLUMN_KINDS.actions.max);
    // With room to spare no button is cut.
    expect(actionsWidth(undefined, 1640)).toBe(293);
    expect(actionsWidth('420px', 1640)).toBe(420);
    // Text narrows and hides around it, and a phone scrolls: the buttons stay whole.
    expect(actionsWidth('420px', 700)).toBe(420);
    expect(actionsWidth('420px', 360)).toBe(420);
  });

  it('puts a remembered width before the kind, the content and a declared width', () => {
    const columns = [kindCol('n', 'name'), kindCol('t'), kindCol('p', undefined, { width: '200px' })];
    const measured = { n: 300, t: 100, p: 100 };
    expect(fitWith(columns, 1200, { measured, remembered: { n: 700, p: 60 } }).widths).toEqual({ n: 700, t: 240, p: 60 });
    // It counts when the table decides what fits, and it is not narrowed to make room.
    expect(fitWith(columns, 800, { measured, remembered: { n: 700 } })).toMatchObject({ visibleColumnIds: ['n', 't'], widths: { n: 700, t: 100 } });
  });

  it('shows every column at the width it asks for with "Show all"', () => {
    const columns = [kindCol('n', 'name'), kindCol('t'), kindCol('d', 'date')];
    const measured = { n: 400, t: 200, d: 150 };
    const result = fitWith(columns, 400, { measured, showAll: true });
    expect(result).toMatchObject({ visibleColumnIds: ['n', 't', 'd'], widths: measured });
    expect(result.hiddenCount).toBe(fitWith(columns, 400, { measured }).hiddenCount);
    // Nothing hidden: the usual sharing applies.
    expect(fitWith(columns, 900, { measured, showAll: true })).toEqual(fitWith(columns, 900, { measured }));
  });

  it('gives the same widths for the same input', () => {
    const columns = [kindCol('n', 'name'), kindCol('l', 'longText'), kindCol('t'), kindCol('d', 'date')];
    const measured = { n: 333, l: 251, t: 107, d: 133 };
    for (const width of [500, 777, 1001, 1500]) {
      expect(fitWith(columns, width, { measured })).toEqual(fitWith(columns, width, { measured }));
    }
  });
});

describe('hide order of the proof screens', () => {
  type Mark = [dataIndex: string, title: string, kind: ColumnDefinition<any>['kind'], keep: ColumnDefinition<any>['keep']];
  const build = (marks: Mark[]): ColumnDefinition<any>[] => marks.map(([dataIndex, title, kind, keep]) => (
    { dataIndex, title, kind, keep }
  ));
  const visible = (columns: ColumnDefinition<any>[], width: number) => fit(columns, width).visibleColumnIds;

  // Same order, ids, kinds and marks as ClientsList.
  const clients = build([
    ['checkbox', '', 'selection', 'always'],
    ['client_name', 'Name', 'name', 'always'],
    ['created_at', 'Created', 'date', 7],
    ['client_type', 'Type', 'text', 5],
    ['phone_no', 'Phone', 'identifier', 1],
    ['address', 'Address', 'longText', 4],
    ['account_manager_full_name', 'Account manager', 'person', 2],
    ['url', 'URL', 'text', 6],
    ['tags', 'Tags', 'tags', 3],
    ['actions', 'Actions', 'actions', 'always'],
  ]);

  it('clients list: phone and account manager outlast created, URL and type', () => {
    expect(visible(clients, 966)).toEqual([
      'checkbox', 'client_name', 'phone_no', 'address', 'account_manager_full_name', 'tags', 'actions',
    ]);
    expect(visible(clients, 278)).toEqual(['checkbox', 'client_name', 'actions']);
  });

  // Same order, kinds and marks as FinalizedTab.
  const finalized = build([
    ['select_invoice', '', 'selection', 'always'],
    ['invoice_number', 'Invoice number', 'identifier', 'always'],
    ['client', 'Client', 'text', 1],
    ['total_amount', 'Amount', 'number', 2],
    ['finalized_at', 'Finalized date', 'date', 4],
    ['status', 'Status', 'status', 3],
    ['auto_pay', 'Auto-pay', 'status', 6],
    ['sync', 'Accounting sync', 'status', 5],
    ['actions', 'Actions', 'actions', 'always'],
  ]);

  it('finalized invoices: client, amount and status outlast auto-pay', () => {
    expect(visible(finalized, 600)).toEqual([
      'select_invoice', 'invoice_number', 'client', 'total_amount', 'status', 'actions',
    ]);
    expect(visible(finalized, 500)).toEqual(['select_invoice', 'invoice_number', 'client', 'total_amount', 'actions']);
    expect(visible(finalized, 278)).toEqual(['select_invoice', 'invoice_number', 'actions']);
  });

  // Same order, ids, kinds, marks and minimums as the "Ready" table of AutomaticInvoices.
  const ready: ColumnDefinition<any>[] = [
    { dataIndex: 'select', title: '' },
    { dataIndex: 'title', title: 'Client / group', kind: 'name' },
    { dataIndex: 'status', title: 'Status', kind: 'status', keep: 1, minWidth: '325px' },
    { dataIndex: 'servicePeriod', title: 'Service period', kind: 'text', keep: 3 },
    { dataIndex: 'amount', title: 'Amount', kind: 'text', keep: 2, minWidth: '150px' },
  ];
  // Browser measurements: the button needs 215 px (321 in Dutch), a period over New Year 209.
  const readyFit = (width: number) => computeColumnFit(ready, width, getColumnLayout(ready, width), {
    measured: { select: 41, title: 330, status: 215, servicePeriod: 209, amount: 157 },
  });

  it.each([1158, 1640])('automatic invoices: periods, amounts and the month-end button are whole at %ipx', (width) => {
    const { widths } = readyFit(width);
    expect(widths.servicePeriod).toBeGreaterThanOrEqual(209);
    expect(widths.amount).toBeGreaterThanOrEqual(157);
    expect(widths.status).toBe(325);
  });

  it('automatic invoices: the service period hides before an amount is cut', () => {
    const { visibleColumnIds, widths } = readyFit(818);
    expect(visibleColumnIds).toEqual(['select', 'title', 'status', 'amount']);
    expect(widths.amount).toBeGreaterThanOrEqual(150);
  });

  // Same order, kinds, marks and minimum as StockUnitsManager.
  const stockUnits: ColumnDefinition<any>[] = [
    ...build([
      ['serial_number', 'Serial number', 'identifier', undefined],
      ['product_name', 'Product', undefined, 1],
      ['mac_address', 'MAC address', 'identifier', 7],
      ['status', 'Status', 'status', 2],
      ['location_id', 'Location', undefined, 3],
      ['client_id', 'Client', undefined, 4],
      ['warranty_expires_at', 'Warranty expires', 'date', 5],
      ['unit_cost', 'Unit cost', 'number', 6],
    ]),
    { dataIndex: 'unit_id', title: 'Actions', render: () => null, keep: 'always', minWidth: '500px' },
  ];

  it.each([1126, 966, 790])('stock units: the serial number is whole beside wide row buttons at %ipx', (width) => {
    // Browser measurements; the widest serial needs 126 px.
    const { widths, visibleColumnIds } = computeColumnFit(stockUnits, width, getColumnLayout(stockUnits, width), {
      measured: { serial_number: 126, product_name: 240, status: 86, location_id: 168, client_id: 180 },
    });
    expect(widths.serial_number).toBe(126);
    expect(visibleColumnIds).toEqual(expect.arrayContaining(['serial_number', 'product_name', 'unit_id']));
  });

  // Same order, kinds, marks and minimum as CreditsTable.
  const credits: ColumnDefinition<any>[] = [
    ...build([
      ['client_name', 'Client', 'name', undefined],
      ['transaction_description', 'Description', undefined, 4],
      ['remaining_amount', 'Balance', 'status', 1],
      ['expiration_date', 'Expires', 'date', 2],
      ['is_expired', 'Status', 'status', 3],
    ]),
    { dataIndex: 'credit_id', title: 'Actions', render: () => null, keep: 'always', minWidth: '380px' },
  ];

  it.each([
    [786, ['client_name', 'remaining_amount', 'credit_id']],
    [966, ['client_name', 'remaining_amount', 'expiration_date', 'credit_id']],
    [1046, ['client_name', 'remaining_amount', 'expiration_date', 'is_expired', 'credit_id']],
    [1126, ['client_name', 'remaining_amount', 'expiration_date', 'is_expired', 'credit_id']],
    [1286, ['client_name', 'transaction_description', 'remaining_amount', 'expiration_date', 'is_expired', 'credit_id']],
  ])('credits: the balance and the badge are whole or hidden at %ipx', (width, expected) => {
    // Browser measurements for "$8,750.00 of $12,500.00" and "Expires in 5 days".
    const measured = { client_name: 328, transaction_description: 387, remaining_amount: 184, expiration_date: 102, is_expired: 146 };
    const { widths, visibleColumnIds } = computeColumnFit(credits, width, getColumnLayout(credits, width), { measured });
    expect(visibleColumnIds).toEqual(expected);
    expect(widths.remaining_amount).toBe(184);
    if (visibleColumnIds.includes('is_expired')) expect(widths.is_expired).toBe(146);
  });
});
