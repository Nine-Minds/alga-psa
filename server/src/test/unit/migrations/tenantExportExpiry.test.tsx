/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportDisplayState, exportDownloadError, migrationDisplayErrorMessage } from '@/components/settings/migrations/migrationUi';
import { useExportExpiry } from '@/components/settings/migrations/useExportExpiry';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('export expiry while Settings remains open (T098)', () => {
  it('updates at each completed export expiry without waiting for a server poll', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-12-15T00:00:00Z');
    const records = [
      { state: 'completed' as const, expiresAt: '2026-12-15T00:00:01Z' },
      { state: 'completed' as const, expiresAt: '2026-12-15T00:00:02Z' },
    ];
    const { result, unmount } = renderHook(() => {
      const now = useExportExpiry(records);
      return records.map(record => exportDisplayState(record, now));
    });
    expect(result.current).toEqual(['completed', 'completed']);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current).toEqual(['expired', 'completed']);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current).toEqual(['expired', 'expired']);
    expect(vi.getTimerCount()).toBe(0);
    unmount();
  });

  it('cleans up the timer when leaving Settings', () => {
    vi.useFakeTimers();
    const { unmount } = renderHook(() => useExportExpiry([{ state: 'completed', expiresAt: new Date(Date.now() + 1000).toISOString() }]));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the generic localized failure for unknown server diagnostics', () => {
    const error = exportDownloadError('private storage diagnostic');
    expect(migrationDisplayErrorMessage(error, (_key, options) => String(options?.defaultValue))).toBe('The download could not start. Try again. If it keeps failing, contact your administrator.');
    expect(error).not.toHaveProperty('error');
  });
});
