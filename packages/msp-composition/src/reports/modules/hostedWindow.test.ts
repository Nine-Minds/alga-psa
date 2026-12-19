// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { hostedWindow } from './reportShared';

/**
 * The hub's window, as the calendar days a report with a screen of its own already speaks in.
 *
 * Those reports (SLA, CSAT, profitability, spend, the inventory trio) take `from`/`to` strings, so the
 * hub's preset has to be resolved to the window it stands for exactly once — here — or two reports
 * would disagree about what "last 7 days" means.
 */
describe('hostedWindow', () => {
  const today = new Date(2026, 2, 15); // 15 March 2026, local time

  it('turns a rolling preset into the inclusive window ending today', () => {
    expect(hostedWindow(7, today)).toEqual({ from: '2026-03-09', to: '2026-03-15' });
    expect(hostedWindow(30, today)).toEqual({ from: '2026-02-14', to: '2026-03-15' });
    expect(hostedWindow(90, today)).toEqual({ from: '2025-12-16', to: '2026-03-15' });
  });

  it('passes a custom span through as asked', () => {
    expect(hostedWindow({ from: '2026-01-01', to: '2026-01-31' }, today)).toEqual({
      from: '2026-01-01',
      to: '2026-01-31',
    });
  });

  it('falls back to the default window when the hub has no range to give', () => {
    expect(hostedWindow(undefined, today)).toEqual({ from: '2026-02-14', to: '2026-03-15' });
  });

  it('counts days on the local calendar, so the window is the viewer\'s own', () => {
    // A day one month-boundary back: the window must not slide by a timezone offset.
    expect(hostedWindow(7, new Date(2026, 0, 3))).toEqual({ from: '2025-12-28', to: '2026-01-03' });
  });
});
