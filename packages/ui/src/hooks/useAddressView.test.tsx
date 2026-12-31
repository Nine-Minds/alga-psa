// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { textFilter } from '../components/ListFilters';
import { useAddressView } from './useAddressView';
import { useListController } from './useListController';

const { listeners } = vi.hoisted(() => ({ listeners: new Set<() => void>() }));
vi.mock('next/navigation', async () => {
  const react = await import('react');
  // As in Next.js: useSearchParams follows the address bar.
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  return {
    useRouter: () => ({ push: vi.fn() }),
    useSearchParams: () => {
      const text = react.useSyncExternalStore(subscribe, () => window.location.search);
      return react.useMemo(() => new URLSearchParams(text), [text]);
    },
  };
});

const replaceState = window.history.replaceState.bind(window.history);
const goTo = (address: string) => {
  replaceState(null, '', address);
  listeners.forEach((listener) => listener());
};

beforeEach(() => {
  goTo('/msp/users');
  vi.spyOn(window.history, 'replaceState').mockImplementation((_state, _title, url) => goTo(String(url)));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const useUsers = () => {
  const [view, showView] = useAddressView('view', ['msp', 'client']);
  const list = useListController({
    id: 'users',
    filters: view === 'client' ? [textFilter({ key: 'client', name: 'Client' })] : [],
  });
  return { view, showView, list };
};

describe('useAddressView', () => {
  it('writes the view beside the other parameters, and nothing for the first view', () => {
    goTo('/msp/users?tab=users#top');
    const { result } = renderHook(useUsers);
    expect(result.current.view).toBe('msp');
    act(() => result.current.showView('client'));
    expect(result.current.view).toBe('client');
    expect(window.location.search + window.location.hash).toBe('?tab=users&view=client#top');
    act(() => result.current.showView('msp'));
    expect(window.location.search).toBe('?tab=users');
  });

  it('opens the view again together with its filter', () => {
    const first = renderHook(useUsers);
    act(() => first.result.current.showView('client'));
    act(() => first.result.current.list.filters[0].onChange('acme'));
    expect(window.location.search).toBe('?view=client&client=acme');
    first.unmount();

    const { result } = renderHook(useUsers);
    expect(result.current.view).toBe('client');
    expect(result.current.list.filters[0].value).toBe('acme');
    act(() => result.current.showView('msp'));
    expect(window.location.search).toBe('');
  });

  it('follows a link to another view of the same page', () => {
    const { result } = renderHook(useUsers);
    act(() => goTo('/msp/users?view=client'));
    expect(result.current.view).toBe('client');
    act(() => goTo('/msp/users'));
    expect(result.current.view).toBe('msp');
  });

  it('takes the first view for one it does not know', () => {
    goTo('/msp/users?view=robots');
    expect(renderHook(useUsers).result.current.view).toBe('msp');
  });
});
