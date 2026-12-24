// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';

const themeState = vi.hoisted(() => ({ theme: 'dark', setTheme: vi.fn() }));
vi.mock('next-themes', () => ({ useTheme: () => themeState }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ status: 'authenticated' }) }));

import { ThemeActionsProvider, useAppTheme } from './useAppTheme';

function Probe() { useAppTheme(); return null; }

describe('useAppTheme', () => {
  beforeEach(() => { themeState.theme = 'dark'; themeState.setTheme = vi.fn(); });
  afterEach(cleanup);

  it('does not write the local theme back and reads the preference once across instances', async () => {
    const getPreference = vi.fn().mockResolvedValue('dark');
    const savePreference = vi.fn().mockResolvedValue(undefined);
    render(
      <ThemeActionsProvider actions={{ getPreference, savePreference }}>
        <Probe /><Probe />
      </ThemeActionsProvider>
    );
    await waitFor(() => expect(getPreference).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(getPreference).toHaveBeenCalledTimes(1);
    expect(savePreference).not.toHaveBeenCalled();
  });

  it('persists a theme that differs from the loaded preference', async () => {
    const getPreference = vi.fn().mockResolvedValue('light');
    const savePreference = vi.fn().mockResolvedValue(undefined);
    themeState.theme = 'light';
    const { rerender } = render(
      <ThemeActionsProvider actions={{ getPreference, savePreference }}><Probe /></ThemeActionsProvider>
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(savePreference).not.toHaveBeenCalled();
    themeState.theme = 'dark';
    rerender(<ThemeActionsProvider actions={{ getPreference, savePreference }}><Probe /></ThemeActionsProvider>);
    await waitFor(() => expect(savePreference).toHaveBeenCalledWith('dark'));
  });
});
