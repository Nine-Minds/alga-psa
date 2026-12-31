import { describe, expect, it } from 'vitest';
import { collectArrivalToasts, TOAST_FRESHNESS_WINDOW_MS } from './notificationArrival';

const now = Date.parse('2026-12-12T12:00:00Z');
const n = (id: string, over: Record<string, unknown> = {}): any => ({
  internal_notification_id: id, is_read: false, toast_on_arrival: true,
  created_at: new Date(now - 5000).toISOString(), ...over,
});
const ids = (l: any[]) => l.map((x) => x.internal_notification_id);

describe('collectArrivalToasts', () => {
  it('never toasts on initial or non-signal refreshes but records ids', () => {
    const seen = new Set<string>();
    expect(collectArrivalToasts(seen, [n('a')], 'initial', now)).toEqual([]);
    expect(collectArrivalToasts(seen, [n('b'), n('a')], 'other', now)).toEqual([]);
    expect(collectArrivalToasts(seen, [n('b'), n('a')], 'signal', now)).toEqual([]);
  });
  it('toasts a new fresh flagged unread item once', () => {
    const seen = new Set(['a']);
    expect(ids(collectArrivalToasts(seen, [n('b'), n('a')], 'signal', now))).toEqual(['b']);
    expect(collectArrivalToasts(seen, [n('b'), n('a')], 'signal', now)).toEqual([]);
  });
  it('skips unflagged, read, and stale items', () => {
    const seen = new Set<string>();
    const out = collectArrivalToasts(seen, [
      n('plain', { toast_on_arrival: false }), n('read', { is_read: true }),
      n('old', { created_at: new Date(now - TOAST_FRESHNESS_WINDOW_MS - 1).toISOString() }),
      n('bad', { created_at: 'nope' }),
    ], 'signal', now);
    expect(out).toEqual([]);
    expect(seen.size).toBe(4);
  });
});
