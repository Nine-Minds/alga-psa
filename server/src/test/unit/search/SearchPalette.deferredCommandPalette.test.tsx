/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ loaded: vi.fn(), openShortcut: undefined as undefined | (() => void) }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? _k }) }));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({
  useAriaKeyShortcuts: () => undefined,
  useCatalogShortcut: (id: string, handler: () => void) => { if (id === 'global.commandPalette') state.openShortcut = handler; },
}));
vi.mock('@/lib/actions/searchActions', () => ({ searchAppTypeaheadAction: vi.fn() }));
vi.mock('@/components/search/CommandPalette', () => { state.loaded(); return { CommandPalette: ({ open }: { open: boolean }) => <div data-testid="palette">{open ? 'open' : 'closed'}</div> }; });
vi.mock('../../../components/search/CommandPalette', () => { state.loaded(); return { CommandPalette: ({ open }: { open: boolean }) => <div data-testid="palette">{open ? 'open' : 'closed'}</div> }; });

afterEach(cleanup);

it('loads the command palette on its first shortcut, then keeps it mounted', async () => {
  const { default: SearchPalette } = await import('@/components/search/SearchPalette');
  render(<SearchPalette />);
  expect(state.loaded).not.toHaveBeenCalled();
  expect(screen.queryByTestId('palette')).toBeNull();

  await act(async () => { state.openShortcut?.(); });
  expect(await screen.findByText('open')).toBeTruthy();
  expect(state.loaded).toHaveBeenCalledTimes(1);
});
