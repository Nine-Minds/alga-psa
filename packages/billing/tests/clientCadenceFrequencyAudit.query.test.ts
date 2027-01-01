// The mismatch audit is capped, and the total is a count.
//
// The dashboard panel shows five rows. An unlimited list shipped every
// mismatched line in the tenant — client names, contract names and rates
// included — to every billing dashboard load, so the list takes a limit and the
// total arrives separately as a count that reads no row.

import { describe, expect, it, vi } from 'vitest';

type Call = {
  table: string;
  limited: number | null;
  ordered: string | null;
  counted: boolean;
  offset: number | null;
  distinct: boolean;
  wheres: Array<[string, unknown]>;
  /** Each grouped `(a is null or a <= x)` predicate, as readable text. */
  groups: string[][];
};

const calls: Call[] = [];
const ROWS = [
  {
    contract_line_id: 'line-1',
    contract_id: 'contract-1',
    contract_line_name: 'Managed services',
    contract_line_type: 'Fixed',
    billing_frequency: 'quarterly',
    custom_rate: 90000,
    contract_name: 'Acme MSP',
    client_id: 'client-1',
    client_name: 'Acme',
    billing_cycle: 'monthly',
  },
];

vi.mock('@alga-psa/db', () => {
  const makeBuilder = (table: string) => {
    const call: Call = {
      table, limited: null, ordered: null, counted: false, offset: null, distinct: false, wheres: [],
      groups: [],
    };
    calls.push(call);
    const builder: any = {};
    for (const method of ['where', 'whereRaw', 'whereNotNull', 'andWhere', 'whereIn', 'whereNotIn']) {
      builder[method] = (column: string | ((sub: unknown) => void), value: unknown) => {
        // A grouped predicate: knex passes a sub-builder, so run the callback
        // and record the OR group it builds.
        if (typeof column === 'function') {
          const group: string[] = [];
          const sub: any = {};
          for (const subMethod of ['where', 'orWhere', 'whereNull', 'orWhereNull']) {
            sub[subMethod] = (subColumn: string, operator?: unknown, subValue?: unknown) => {
              const parts = [subColumn, operator, subValue].filter((part) => part !== undefined);
              group.push(`${subMethod}(${parts.map(String).join(' ')})`);
              return sub;
            };
          }
          column(sub);
          call.groups.push(group);
          return builder;
        }
        call.wheres.push([String(column), value]);
        return builder;
      };
    }
    builder.distinct = () => {
      call.distinct = true;
      return builder;
    };
    builder.orderBy = (column: string) => {
      call.ordered = column;
      return builder;
    };
    builder.limit = (value: number) => {
      call.limited = value;
      return builder;
    };
    builder.offset = (value: number) => { call.offset = value; return builder; };
    builder.count = () => {
      call.counted = true;
      return builder;
    };
    builder.first = async () => ({ total: '7' });
    builder.select = async () => ROWS;
    return builder;
  };
  return {
    tenantDb: () => ({
      table: (name: string) => makeBuilder(name),
      tenantJoin: (query: unknown) => query,
    }),
  };
});

const profileCycles = vi.hoisted(() => ({ byLine: new Map<string, string>() }));
vi.mock('../../../shared/billingClients/billingProfileCadence', () => ({
  loadLineCycleOverrides: async () => profileCycles.byLine,
}));

import {
  countClientCadenceFrequencyMismatches,
  listClientCadenceFrequencyMismatches,
  listLiveClientCadenceLineIds,
} from '../../../shared/billingClients/clientCadenceLineFrequency';
import { CADENCE_SPELLING_ALIASES } from '../../../shared/billingClients/clientCadenceFrequencyRule';

describe('client-cadence frequency mismatch audit queries', () => {
  it('caps the rows it reads, deterministically ordered', async () => {
    calls.length = 0;
    const rows = await listClientCadenceFrequencyMismatches({} as never, { tenant: 'tenant-1', limit: 5 });

    expect(rows).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].limited).toBe(5);
    // A limit without an order is an arbitrary five rows on every reload.
    expect(calls[0].ordered).toBe('cl.contract_line_id');
    expect(calls[0].counted).toBe(false);
  });

  it('pages past the preview without removing its cap or ordering', async () => {
    calls.length = 0;
    await listClientCadenceFrequencyMismatches({} as never, { tenant: 'tenant-1', limit: 5, offset: 5 });
    expect(calls[0]).toMatchObject({ limited: 5, offset: 5, ordered: 'cl.contract_line_id' });
  });

  it('counts the total without reading the rows', async () => {
    calls.length = 0;
    const total = await countClientCadenceFrequencyMismatches({} as never, { tenant: 'tenant-1' });

    expect(total).toBe(7);
    expect(calls).toHaveLength(1);
    expect(calls[0].counted).toBe(true);
    expect(calls[0].limited).toBeNull();
  });

  it('compares a line with the cycle of its billing profile, in the count and in the list', async () => {
    calls.length = 0;
    profileCycles.byLine.set('line-1', 'annually');
    try {
      await countClientCadenceFrequencyMismatches({} as never, { tenant: 'tenant-1' });
      const [predicate, bindings] = calls[0].wheres.find(([sql]) => sql.includes('<>'))!;
      expect(predicate).toContain('when cl.contract_line_id in (?) then ? else');
      expect(bindings).toEqual(['line-1', 'annually']);

      const [row] = await listClientCadenceFrequencyMismatches({} as never, { tenant: 'tenant-1', limit: 5 });
      expect(row).toMatchObject({ contract_line_id: 'line-1', billing_frequency: 'quarterly', billing_cycle: 'annually' });
    } finally {
      profileCycles.byLine.clear();
    }
  });

  // The count reads the SQL predicate alone — there is no row for a JS filter
  // to drop — so the SQL fold has to be the one `canonicalCadenceName` applies.
  // A spelling folded in JS but not here is counted as a mismatch the list then
  // drops, and the dashboard badge disagrees with the panel under it.
  it('folds every alias spelling in SQL, exactly as the JS filter does', async () => {
    calls.length = 0;
    await countClientCadenceFrequencyMismatches({} as never, { tenant: 'tenant-1' });
    const raw = calls[0].wheres.map(([sql]) => sql).join(' ');

    for (const [alias, canonical] of Object.entries(CADENCE_SPELLING_ALIASES)) {
      expect(raw).toContain(`when '${alias}' then '${canonical}'`);
    }
    // Substring replacement would rewrite 'annually' into 'annuallyly'.
    expect(raw).not.toContain('replace(');
  });

  it('lists no mismatch for two spellings of one cadence', async () => {
    calls.length = 0;
    ROWS.push({
      ...ROWS[0],
      contract_line_id: 'line-2',
      billing_frequency: 'annual',
      billing_cycle: 'annually',
    });
    try {
      const rows = await listClientCadenceFrequencyMismatches({} as never, { tenant: 'tenant-1', limit: 5 });
      expect(rows.map((row) => row.contract_line_id)).toEqual(['line-1']);
    } finally {
      ROWS.length = 1;
    }
  });

  // The caller's client read authorization goes INTO both statements. Narrowing
  // the rows after the query would still ship an out-of-scope total, and a
  // paged read would page over clients the caller may not see.
  it('carries the caller authorization into the list and the count', async () => {
    const narrowed: unknown[] = [];
    const narrow = (query: unknown) => { narrowed.push(query); };

    calls.length = 0;
    await listClientCadenceFrequencyMismatches({} as never, { tenant: 'tenant-1', limit: 5, narrow });
    await countClientCadenceFrequencyMismatches({} as never, { tenant: 'tenant-1', narrow });

    expect(narrowed).toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  // Which of the listed lines is actually billing. The mismatch query reads the
  // line and its contract, so it cannot see a deactivated client assignment —
  // the thing the engine bills through — and the audit would otherwise state a
  // charge for a line nobody is invoiced for.
  it('asks the assignment whether a listed line is live', async () => {
    calls.length = 0;
    const live = await listLiveClientCadenceLineIds({} as never, {
      tenant: 'tenant-1', contractLineIds: ['line-1', 'line-2'], asOfDate: '2026-11-21',
    });

    expect(live).toEqual(new Set(['line-1']));
    expect(calls).toHaveLength(1);
    expect(calls[0].table).toBe('client_contracts as cc');
    // The shared live-line definition: assignment, header and line all active.
    expect(calls[0].wheres).toEqual(expect.arrayContaining([
      ['cc.is_active', true],
      ['ct.is_active', true],
      ['cl.is_active', true],
      ['cl.cadence_owner', 'client'],
      ['cl.contract_line_id', ['line-1', 'line-2']],
    ]));
    // A contract assigned to two clients must not answer twice.
    expect(calls[0].distinct).toBe(true);
  });

  // Active says nothing about dates. An assignment dated 2030 is `is_active`
  // today, and the engine only loads a line through an assignment whose window
  // covers the invoice window (`cc.start_date < periodEnd`,
  // `cc.end_date >= periodStart`), with the authored line bounds narrowing it —
  // so a future or expired assignment must not be reported as charging today.
  it('only counts a line whose assignment and line windows cover the date', async () => {
    calls.length = 0;
    await listLiveClientCadenceLineIds({} as never, {
      tenant: 'tenant-1', contractLineIds: ['line-1'], asOfDate: '2026-11-21',
    });

    expect(calls[0].groups).toEqual(expect.arrayContaining([
      ['whereNull(cc.start_date)', 'orWhere(cc.start_date <= 2026-11-21)'],
      ['whereNull(cc.end_date)', 'orWhere(cc.end_date >= 2026-11-21)'],
      ['whereNull(cl.start_date)', 'orWhere(cl.start_date <= 2026-11-21)'],
      // The line end is half-open: a line ending today billed its last day
      // yesterday.
      ['whereNull(cl.end_date)', 'orWhere(cl.end_date > 2026-11-21)'],
    ]));
  });

  it('asks nothing when there are no lines to check', async () => {
    calls.length = 0;
    expect(await listLiveClientCadenceLineIds({} as never, {
      tenant: 'tenant-1', contractLineIds: [], asOfDate: '2026-11-21',
    })).toEqual(new Set());
    expect(calls).toHaveLength(0);
  });
});
