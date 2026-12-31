/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { useTicketVisibleTime } from './useTicketVisibleTime';

let visibility: DocumentVisibilityState = 'visible';
const setVisibility = (next: DocumentVisibilityState) => {
  visibility = next;
  document.dispatchEvent(new Event('visibilitychange'));
};
const pass = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

const view = (ticketId: string, stopwatchSessionId: string | null = null) => renderHook(
  (props: { ticketId: string; stopwatchSessionId: string | null }) =>
    useTicketVisibleTime({ userId: 'user-1', enabled: true, ...props }),
  { initialProps: { ticketId, stopwatchSessionId } },
);

describe('useTicketVisibleTime', () => {
  beforeEach(() => {
    sessionStorage.clear();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    vi.useFakeTimers({ now: new Date(2026, 11, 10, 12, 0), toFake: ['Date'] });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('counts only while the page is visible, in whole minutes and at least one', () => {
    const { result } = view('ticket-1');
    expect(result.current.getMinutes()).toBe(1);
    pass(5);
    setVisibility('hidden');
    pass(60);
    setVisibility('visible');
    pass(2.4);
    expect(result.current.getMinutes()).toBe(7);
  });

  it('survives a reload', () => {
    view('ticket-1');
    pass(8);
    window.dispatchEvent(new Event('pagehide'));
    cleanup();
    expect(view('ticket-1').result.current.getMinutes()).toBe(8);
  });

  it('carries nothing over to another ticket, and starts over after logging', () => {
    const { result, rerender } = view('ticket-1');
    pass(10);
    rerender({ ticketId: 'ticket-2', stopwatchSessionId: null });
    expect(result.current.getMinutes()).toBe(1);
    pass(4);
    expect(result.current.getMinutes()).toBe(4);
    result.current.restart();
    expect(result.current.getMinutes()).toBe(1);
    rerender({ ticketId: 'ticket-1', stopwatchSessionId: null });
    expect(result.current.getMinutes()).toBe(10);
  });

  it('counts the drawer in front, not the page behind it', () => {
    const page = view('ticket-1');
    pass(3);
    const drawer = view('ticket-2');
    pass(6);
    expect(page.result.current.getMinutes()).toBe(3);
    expect(drawer.result.current.getMinutes()).toBe(6);
    drawer.unmount();
    const samePage = view('ticket-1');
    pass(2);
    expect(samePage.result.current.getMinutes()).toBe(5);
  });

  it('starts over when the stopwatch session on this ticket ends', () => {
    const { result, rerender } = view('ticket-1', 'session-1');
    pass(15);
    rerender({ ticketId: 'ticket-1', stopwatchSessionId: null });
    expect(result.current.getMinutes()).toBe(1);
  });

  it('does not suggest yesterday\'s time', () => {
    vi.setSystemTime(new Date(2026, 11, 10, 23, 50));
    const { result } = view('ticket-1');
    pass(14);
    expect(result.current.getMinutes()).toBe(4);
    setVisibility('hidden');
    setVisibility('visible');
    expect(result.current.getMinutes()).toBe(4);
  });

  it('counts nothing for a viewer who cannot log time', () => {
    renderHook(() => useTicketVisibleTime({ userId: 'user-1', ticketId: 'ticket-1', enabled: false, stopwatchSessionId: null }));
    pass(5);
    window.dispatchEvent(new Event('pagehide'));
    expect(sessionStorage.length).toBe(0);
  });
});
