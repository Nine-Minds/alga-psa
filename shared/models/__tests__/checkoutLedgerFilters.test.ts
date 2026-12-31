import { describe, expect, it } from 'vitest';
import { applyCheckoutLedgerFilters } from '../checkoutLedgerFilters';

function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  const q: any = new Proxy({}, {
    get: (_t, name: string) => (...args: unknown[]) => {
      calls.push([name, ...args]);
      return q;
    },
  });
  return { q, calls };
}

describe('applyCheckoutLedgerFilters (S35 list semantics shared with S38)', () => {
  it('always restricts to the item kinds the caller may read', () => {
    const { q, calls } = recorder();
    applyCheckoutLedgerFilters(q, {}, ['asset', 'license'], 'UTC');
    expect(calls).toEqual([['whereIn', 'co.item_kind', ['asset', 'license']]]);
  });

  it('maps every equality filter', () => {
    const { q, calls } = recorder();
    applyCheckoutLedgerFilters(
      q,
      { item_kind: 'asset', holder_kind: 'user', client_id: 'c', item_id: 'i', holder_id: 'h', acceptance: 'pending' },
      ['asset'],
      'UTC',
    );
    expect(calls).toEqual(expect.arrayContaining([
      ['where', 'co.item_kind', 'asset'],
      ['where', 'co.holder_kind', 'user'],
      ['where', 'co.client_id', 'c'],
      ['where', 'co.item_id', 'i'],
      ['where', 'co.holder_id', 'h'],
      ['where', 'co.acceptance_state', 'pending'],
    ]));
  });

  it('open, closed and requested map to state; overdue uses the shared overdue SQL', () => {
    const open = recorder();
    applyCheckoutLedgerFilters(open.q, { status: 'open' }, ['asset'], 'UTC');
    expect(open.calls).toContainEqual(['where', 'co.state', 'open']);
    expect(open.calls).toContainEqual(['whereNull', 'co.checked_in_at']);

    const closed = recorder();
    applyCheckoutLedgerFilters(closed.q, { status: 'closed' }, ['asset'], 'UTC');
    expect(closed.calls).toContainEqual(['where', 'co.state', 'closed']);

    const overdue = recorder();
    applyCheckoutLedgerFilters(overdue.q, { status: 'overdue' }, ['asset'], 'America/New_York');
    const raw = overdue.calls.find((c) => c[0] === 'whereRaw');
    expect(raw?.[1]).toContain("co.state = 'open'");
    expect(raw?.[1]).toContain('America/New_York');
  });

  it('a date-only `to` includes the whole day; a timestamp `to` is inclusive', () => {
    const day = recorder();
    applyCheckoutLedgerFilters(day.q, { from: '2026-12-01', to: '2026-12-05' }, ['asset'], 'UTC');
    expect(day.calls).toContainEqual(['where', 'co.checked_out_at', '>=', '2026-12-01T00:00:00.000Z']);
    expect(day.calls).toContainEqual(['where', 'co.checked_out_at', '<', '2026-12-06T00:00:00.000Z']);

    const instant = recorder();
    applyCheckoutLedgerFilters(instant.q, { to: '2026-12-05T10:00:00.000Z' }, ['asset'], 'UTC');
    expect(instant.calls).toContainEqual(['where', 'co.checked_out_at', '<=', '2026-12-05T10:00:00.000Z']);
  });
});
