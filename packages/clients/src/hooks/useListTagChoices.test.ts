/**
 * @vitest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ findAllTagsByType: vi.fn() }));

vi.mock('@alga-psa/tags/actions', () => ({
  findAllTagsByType: hoisted.findAllTagsByType,
  isTagActionError: (value: unknown) =>
    Boolean(value && typeof value === 'object' && 'actionError' in (value as object)),
}));

import { useListTagChoices } from './useListTagChoices';

const def = (id: string, text: string) => ({ tag_id: id, tag_text: text, tagged_type: 'client' }) as any;

describe('useListTagChoices (the screen catalog behind seat-technician tag editors)', () => {
  beforeEach(() => hoisted.findAllTagsByType.mockReset());

  it('fetches nothing until load() and then once per catalog, via findAllTagsByType(entityType)', async () => {
    hoisted.findAllTagsByType.mockResolvedValue([def('d1', 'a')]);
    const { result } = renderHook(() => useListTagChoices('client'));
    expect(hoisted.findAllTagsByType).not.toHaveBeenCalled();
    expect(result.current.tags).toBeNull();
    act(() => { result.current.load(); result.current.load(); result.current.load(); });
    await waitFor(() => expect(result.current.tags).toEqual([def('d1', 'a')]));
    act(() => result.current.load());
    expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(1);
    expect(hoisted.findAllTagsByType).toHaveBeenCalledWith('client');
  });

  it('invalidate() before any load is a no-op, so ordinary users add no request', () => {
    const { result } = renderHook(() => useListTagChoices('contact'));
    act(() => result.current.invalidate());
    expect(hoisted.findAllTagsByType).not.toHaveBeenCalled();
  });

  it('invalidate() after a load refetches once and replaces the catalog, even if called twice in a tick', async () => {
    hoisted.findAllTagsByType
      .mockResolvedValueOnce([def('d1', 'a')])
      .mockResolvedValue([def('d1', 'a'), def('d2', 'b')]);
    const { result } = renderHook(() => useListTagChoices('client'));
    act(() => result.current.load());
    await waitFor(() => expect(result.current.tags).toHaveLength(1));
    act(() => { result.current.invalidate(); result.current.load(); });
    await waitFor(() => expect(result.current.tags).toHaveLength(2));
    expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(2);
  });

  it('a response that lands after an invalidate() is discarded in favour of the refetch', async () => {
    let resolveStale: (v: any[]) => void = () => undefined;
    hoisted.findAllTagsByType
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
      .mockResolvedValue([def('d1', 'a'), def('d2', 'b')]);
    const { result } = renderHook(() => useListTagChoices('client'));
    act(() => result.current.load());
    act(() => result.current.invalidate());
    await waitFor(() => expect(result.current.tags).toHaveLength(2));
    await act(async () => { resolveStale([def('d1', 'a')]); await Promise.resolve(); });
    expect(result.current.tags).toHaveLength(2);
    expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(2);
  });

  it('a failed load stays unloaded (tags null) and can be retried', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    hoisted.findAllTagsByType.mockRejectedValueOnce(new Error('x')).mockResolvedValue([def('d1', 'a')]);
    const { result } = renderHook(() => useListTagChoices('client'));
    act(() => result.current.load());
    await waitFor(() => expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(1));
    expect(result.current.tags).toBeNull();
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.load());
    await waitFor(() => expect(result.current.tags).toHaveLength(1));
  });
});
