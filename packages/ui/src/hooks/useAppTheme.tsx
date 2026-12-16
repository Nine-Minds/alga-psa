'use client';

import { useEffect, useRef, useState, createContext, useContext } from 'react';
import { useTheme } from 'next-themes';
import { useSession } from 'next-auth/react';

type ThemePreference = 'light' | 'dark' | 'system';

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

interface ThemeActions {
  getPreference: () => Promise<ThemePreference | null>;
  savePreference: (theme: ThemePreference) => Promise<void>;
}

const ThemeActionsContext = createContext<ThemeActions | null>(null);

export function ThemeActionsProvider({
  children,
  actions,
}: {
  children: React.ReactNode;
  actions: ThemeActions;
}) {
  return (
    <ThemeActionsContext.Provider value={actions}>
      {children}
    </ThemeActionsContext.Provider>
  );
}

// Hook instances mounted together share one preference read (server actions run
// serially per browser, so duplicate reads add queue depth). Entry lives only
// while in flight.
const inFlightPreferenceReads = new WeakMap<ThemeActions, Promise<ThemePreference | null>>();

function readPreferenceShared(actions: ThemeActions): Promise<ThemePreference | null> {
  const existing = inFlightPreferenceReads.get(actions);
  if (existing) return existing;
  const promise = actions.getPreference();
  inFlightPreferenceReads.set(actions, promise);
  const clear = () => {
    if (inFlightPreferenceReads.get(actions) === promise) inFlightPreferenceReads.delete(actions);
  };
  promise.then(clear, clear);
  return promise;
}

export function useAppTheme() {
  const themeApi = useTheme();
  const { theme, setTheme } = themeApi;
  const { status } = useSession();
  const actions = useContext(ThemeActionsContext);
  const [hasLoadedFromDb, setHasLoadedFromDb] = useState(false);
  const lastSyncedTheme = useRef<ThemePreference | null>(null);

  useEffect(() => {
    if (!actions) return;
    if (status !== 'authenticated' || hasLoadedFromDb) {
      return;
    }

    const loadPreference = async () => {
      try {
        const preference = await readPreferenceShared(actions);
        if (isThemePreference(preference)) {
          // The saved value is now the synced value: do not write it back.
          lastSyncedTheme.current = preference;
          if (preference !== theme) setTheme(preference);
        } else if (preference === null && theme !== 'system') {
          // No saved preference — default to system detection when themes are enabled
          setTheme('system');
        }
      } catch (error) {
        console.error('Failed to load theme preference:', error);
        // Unknown saved value: do not overwrite it with the local theme.
        if (isThemePreference(theme)) lastSyncedTheme.current = theme;
      } finally {
        setHasLoadedFromDb(true);
      }
    };

    loadPreference();
  }, [actions, hasLoadedFromDb, status, theme, setTheme]);

  useEffect(() => {
    if (!actions) return;
    // Never write before the saved preference has loaded; a stale local value
    // could otherwise overwrite it.
    if (status !== 'authenticated' || !hasLoadedFromDb) {
      return;
    }

    const currentTheme = theme;
    if (!isThemePreference(currentTheme) || currentTheme === lastSyncedTheme.current) {
      return;
    }

    lastSyncedTheme.current = currentTheme;

    const persistPreference = async () => {
      try {
        await actions.savePreference(currentTheme);
      } catch (error) {
        console.error('Failed to save theme preference:', error);
      }
    };

    persistPreference();
  }, [actions, status, theme, hasLoadedFromDb]);

  return {
    ...themeApi,
    hasLoadedFromDb,
  };
}
