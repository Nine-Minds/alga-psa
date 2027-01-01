/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { ActivityType } from '@alga-psa/types';

// `loaded` is the localStorage stage, `resolved` the authoritative server stage.
const mocks = vi.hoisted(() => ({
  setSaved: vi.fn(),
  pref: { value: null as any, loaded: false, resolved: false },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/user-composition/hooks', () => ({
  useUserPreference: (_key: string, opts: any) => ({
    value: mocks.pref.value ?? opts.defaultValue,
    setValue: mocks.setSaved,
    hasLoadedInitial: mocks.pref.loaded,
    hasResolved: mocks.pref.resolved,
  }),
}));

import { useActivityFilterState, DEFAULT_ACTIVITY_FILTERS } from './useActivityFilterState';

const saved = { types: [ActivityType.TICKET], isClosed: true, search: 'saved' } as any;
const edit = { types: [ActivityType.SCHEDULE], isClosed: false, search: 'edit' } as any;
const override = { types: [ActivityType.PROJECT_TASK], isClosed: false } as any;

beforeEach(() => {
  window.history.replaceState(null, '', '/msp/user-activities');
  mocks.setSaved.mockReset();
  mocks.pref.value = null;
  mocks.pref.loaded = false;
  mocks.pref.resolved = false;
});

describe('useActivityFilterState', () => {
  it('follows late saved prefs through both stages until the first user edit, then stops', () => {
    const { result, rerender } = renderHook(() => useActivityFilterState());
    expect(result.current.filters).toEqual(DEFAULT_ACTIVITY_FILTERS);
    expect(result.current.isReady).toBe(false);

    // Stage 1 (localStorage): in use, but still replaceable by the server value.
    mocks.pref.loaded = true;
    mocks.pref.value = saved;
    rerender();
    expect(result.current.filters).toEqual(saved);
    expect(result.current.isReady).toBe(false);

    // Stage 2 (server): authoritative.
    mocks.pref.resolved = true;
    mocks.pref.value = { ...saved, search: 'server' };
    rerender();
    expect(result.current.filters.search).toBe('server');
    expect(result.current.isReady).toBe(true);

    act(() => result.current.setFilters(edit));
    expect(result.current.filters).toEqual(edit);

    mocks.pref.value = { ...saved, search: 'later' };
    rerender();
    expect(result.current.filters).toEqual(edit);
  });

  it('setFilters persists', () => {
    const { result } = renderHook(() => useActivityFilterState());
    act(() => result.current.setFilters(edit));
    expect(mocks.setSaved).toHaveBeenCalledWith(edit);
  });

  it('setOverrideFilters is not persisted and blocks the mirror; clearOverride restores saved filters', () => {
    mocks.pref.loaded = true;
    mocks.pref.resolved = true;
    mocks.pref.value = saved;
    const { result, rerender } = renderHook(() => useActivityFilterState());
    expect(result.current.filters).toEqual(saved);

    act(() => result.current.setOverrideFilters(override));
    expect(result.current.hasOverride).toBe(true);
    expect(result.current.filters).toEqual(override);
    expect(mocks.setSaved).not.toHaveBeenCalled();

    mocks.pref.value = { ...saved, search: 'server' };
    rerender();
    expect(result.current.filters).toEqual(override);

    act(() => result.current.clearOverride());
    expect(result.current.hasOverride).toBe(false);
    expect(result.current.filters).toEqual({ ...saved, search: 'server' });
  });

  it('a user edit ends an override', () => {
    const { result } = renderHook(() => useActivityFilterState({ initialOverride: override }));
    expect(result.current.hasOverride).toBe(true);
    act(() => result.current.setFilters(edit));
    expect(result.current.hasOverride).toBe(false);
    expect(result.current.filters).toEqual(edit);
  });

  it('isReady covers the override path (prefs not yet loaded) and waits for the resolved value', () => {
    const withOverride = renderHook(() => useActivityFilterState({ initialOverride: override }));
    expect(withOverride.result.current.isReady).toBe(true);
    expect(withOverride.result.current.filters).toEqual(override);

    const plain = renderHook(() => useActivityFilterState());
    expect(plain.result.current.isReady).toBe(false);
    // The localStorage stage alone is not enough: the server value may still replace it.
    mocks.pref.loaded = true;
    plain.rerender();
    expect(plain.result.current.isReady).toBe(false);
    mocks.pref.resolved = true;
    plain.rerender();
    expect(plain.result.current.isReady).toBe(true);
  });

  it('a user edit makes it ready before the saved value resolves', () => {
    const { result } = renderHook(() => useActivityFilterState());
    expect(result.current.isReady).toBe(false);
    act(() => result.current.setFilters(edit));
    expect(result.current.isReady).toBe(true);
  });

  it('uses the filters of the address before the saved ones, and persists them with the first edit only', () => {
    window.history.replaceState(null, '', '/msp/user-activities?types=ticket&closed=1');
    mocks.pref.value = saved;
    const { result } = renderHook(() => useActivityFilterState());
    expect(result.current.isReady).toBe(true);
    expect(result.current.filters).toEqual({ types: [ActivityType.TICKET], isClosed: true });
    expect(mocks.setSaved).not.toHaveBeenCalled();

    act(() => result.current.setAddressFilters(null));
    expect(result.current.filters).toEqual(saved);

    act(() => result.current.setAddressFilters(edit));
    expect(result.current.filters).toEqual(edit);
    act(() => result.current.setFilters({ ...edit, isClosed: true }));
    expect(result.current.filters).toEqual({ ...edit, isClosed: true });
    expect(mocks.setSaved).toHaveBeenCalledWith({ ...edit, isClosed: true });
  });

  it('keeps targetUserId in memory', () => {
    const { result } = renderHook(() => useActivityFilterState());
    expect(result.current.targetUserId).toBe('');
    act(() => result.current.setTargetUserId('u2'));
    expect(result.current.targetUserId).toBe('u2');
    expect(mocks.setSaved).not.toHaveBeenCalled();
  });
});
