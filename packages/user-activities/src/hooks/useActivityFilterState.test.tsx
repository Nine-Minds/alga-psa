/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { ActivityType } from '@alga-psa/types';

// `loaded` is the localStorage stage, `resolved` the authoritative server stage.
const mocks = vi.hoisted(() => ({
  setSaved: vi.fn(),
  lookupTags: vi.fn(),
  toast: vi.fn(),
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

vi.mock('@alga-psa/tags/actions', () => ({
  findExistingSavedFilterTagIds: mocks.lookupTags,
  isTagActionError: (value: unknown) => Boolean(value && typeof value === 'object' && 'permissionError' in value),
}));

vi.mock('react-hot-toast', () => ({ toast: mocks.toast }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options: string | { fields?: string; defaultValue: string }) =>
      typeof options === 'string' ? options : options.fields ?? options.defaultValue,
  }),
}));

import { useActivityFilterState, DEFAULT_ACTIVITY_FILTERS } from './useActivityFilterState';

const saved = { types: [ActivityType.TICKET], isClosed: true, search: 'saved' } as any;
const edit = { types: [ActivityType.SCHEDULE], isClosed: false, search: 'edit' } as any;
const override = { types: [ActivityType.PROJECT_TASK], isClosed: false } as any;

beforeEach(() => {
  window.history.replaceState(null, '', '/msp/user-activities');
  mocks.setSaved.mockReset();
  mocks.lookupTags.mockReset();
  mocks.toast.mockReset();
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

describe('saved activity tag validation', () => {
  const tagged = {
    ...saved,
    ticketTagIds: ['live-ticket', 'deleted-ticket'],
    projectTaskTagIds: ['deleted-task'],
    clientId: 'client-1',
  };

  it.each([
    { ticket: ['live-ticket'], project_task: ['deleted-task'], fields: 'Ticket tags' },
    { ticket: tagged.ticketTagIds, project_task: [], fields: 'Task tags' },
    { ticket: ['live-ticket'], project_task: [], fields: 'Ticket tags, Task tags' },
  ])('repairs $fields only after both preference stages and the complete lookup', async ({ ticket, project_task, fields }) => {
    let finish!: (tags: { ticket: string[]; project_task: string[] }) => void;
    mocks.lookupTags.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    mocks.pref.value = { ...tagged, search: 'local' };
    const { result, rerender } = renderHook(() => useActivityFilterState());
    expect(mocks.lookupTags).not.toHaveBeenCalled();

    mocks.pref.resolved = true;
    mocks.pref.value = tagged;
    rerender();
    expect(result.current.isReady).toBe(false);
    expect(result.current.filters).toBe(tagged);
    expect(mocks.lookupTags).toHaveBeenCalledExactlyOnceWith({
      ticket: tagged.ticketTagIds,
      project_task: tagged.projectTaskTagIds,
    });
    expect(mocks.setSaved).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();

    await act(async () => { finish({ ticket, project_task }); });
    await waitFor(() => expect(result.current.isReady).toBe(true));
    const { projectTaskTagIds, ...rest } = tagged;
    const expected = {
      ...rest, ticketTagIds: ticket,
      ...(project_task.length ? { projectTaskTagIds } : {}),
    };
    expect(result.current.isReady).toBe(true);
    expect(result.current.filters).toEqual(expected);
    expect(mocks.setSaved).toHaveBeenCalledExactlyOnceWith(expected);
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(fields);

    mocks.pref.value = mocks.setSaved.mock.calls[0][0];
    rerender();
    expect(result.current.filters).toEqual(expected);
    expect(result.current.isReady).toBe(true);
    expect(mocks.lookupTags).toHaveBeenCalledTimes(1);
    expect(mocks.toast).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ticket: ['live-ticket'] },
    { permissionError: 'Cannot verify tags' },
    { ticket: tagged.ticketTagIds, project_task: tagged.projectTaskTagIds },
  ])('preserves saved filters when the response is incomplete, denied or all ids exist', async (response) => {
    mocks.pref.value = tagged;
    mocks.pref.resolved = true;
    mocks.lookupTags.mockResolvedValue(response);
    const { result } = renderHook(() => useActivityFilterState());
    await waitFor(() => expect(result.current.isReady).toBe(true));
    expect(result.current.filters).toBe(tagged);
    expect(mocks.setSaved).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('preserves saved filters when the lookup throws', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.pref.value = tagged;
      mocks.pref.resolved = true;
      mocks.lookupTags.mockRejectedValue(new Error('lookup failed'));
      const { result } = renderHook(() => useActivityFilterState());
      await waitFor(() => expect(result.current.isReady).toBe(true));
      expect(result.current.filters).toBe(tagged);
      expect(mocks.setSaved).not.toHaveBeenCalled();
      expect(mocks.toast).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
    }
  });

  it.each([
    ['an override', () => renderHook(() => useActivityFilterState({ initialOverride: override })), override],
    ['an address', () => {
      window.history.replaceState(null, '', '/msp/user-activities?types=ticket&ticketTags=deleted-ticket');
      return renderHook(() => useActivityFilterState());
    }, { types: ['ticket'], isClosed: false, ticketTagIds: ['deleted-ticket'] }],
  ])('repairs only the preference under %s, which waits for nothing', async (_name, render, shown) => {
    let finish!: (tags: { ticket: string[]; project_task: string[] }) => void;
    mocks.lookupTags.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    mocks.pref.value = tagged;
    mocks.pref.resolved = true;
    const { result } = render();
    expect(result.current.isReady).toBe(true);
    expect(result.current.isSavedResolved).toBe(false);
    expect(result.current.filters).toEqual(shown);

    await act(async () => { finish({ ticket: ['live-ticket'], project_task: [] }); });
    expect(result.current.isSavedResolved).toBe(true);
    expect(result.current.savedFilters.ticketTagIds).toEqual(['live-ticket']);
    expect(result.current.savedFilters.projectTaskTagIds).toBeUndefined();
    expect(result.current.filters).toEqual(shown);
  });

  it('lets a user edit win over an in-flight check of saved tags', async () => {
    let finish!: (tags: { ticket: string[]; project_task: string[] }) => void;
    mocks.pref.value = tagged;
    mocks.pref.resolved = true;
    mocks.lookupTags.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { result } = renderHook(() => useActivityFilterState());
    act(() => result.current.setFilters(edit));
    await act(async () => finish({ ticket: [], project_task: [] }));

    expect(result.current.filters).toBe(edit);
    expect(mocks.setSaved).toHaveBeenCalledExactlyOnceWith(edit);
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
