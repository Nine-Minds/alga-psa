import { describe, expect, it } from 'vitest';
import knex from 'knex';

import {
  whereLiveClientCadenceRecurringLine,
  whereRecurringLineWindowCovers,
} from '../liveClientCadenceRecurringLine';

const db = knex({ client: 'pg' });

const joined = () => db('client_contracts as cc')
  .join('contracts as ct', 'ct.contract_id', 'cc.contract_id')
  .join('contract_lines as cl', 'cl.contract_id', 'ct.contract_id');

function compile() {
  return whereLiveClientCadenceRecurringLine(joined()).toSQL().toNative();
}

describe('whereLiveClientCadenceRecurringLine', () => {
  it('excludes an inactive assignment, an inactive contract header and an inactive line', () => {
    const { sql, bindings } = compile();

    expect(sql).toContain('"cc"."is_active" = $1');
    expect(sql).toContain('"ct"."is_active" = $2');
    expect(sql).toContain('"cl"."is_active" = $3');
    expect(bindings.slice(0, 3)).toEqual([true, true, true]);
  });

  it('keeps only client-cadence lines of non-system-default contracts that have timing', () => {
    const { sql, bindings } = compile();

    expect(sql).toContain('"ct"."is_system_managed_default" is null or "ct"."is_system_managed_default" = $4');
    expect(sql).toContain('"cl"."cadence_owner" = $5');
    expect(sql).toContain('"cl"."billing_timing" is not null');
    expect(bindings.slice(3)).toEqual([false, 'client']);
  });
});

// Active flags say nothing about dates: an assignment dated 2030 is `is_active`
// today, and the engine loads a line only through an assignment whose window
// covers the invoice window, narrowed by the authored line bounds. A reader that
// claims a line is billing TODAY has to ask this too.
describe('whereRecurringLineWindowCovers', () => {
  it('requires the assignment and line windows to cover the date', () => {
    const { sql, bindings } = whereRecurringLineWindowCovers(joined(), '2026-11-21')
      .toSQL().toNative();

    expect(sql).toContain('"cc"."start_date" is null or "cc"."start_date" <= $1');
    expect(sql).toContain('"cc"."end_date" is null or "cc"."end_date" >= $2');
    expect(sql).toContain('"cl"."start_date" is null or "cl"."start_date" <= $3');
    // Half-open: a line ending today covered its last day yesterday.
    expect(sql).toContain('"cl"."end_date" is null or "cl"."end_date" > $4');
    expect(bindings).toEqual(['2026-11-21', '2026-11-21', '2026-11-21', '2026-11-21']);
  });
});
