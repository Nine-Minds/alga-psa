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

const inFlightPreferenceLoads = new WeakMap<
  ThemeActions['getPreference'],
  Promise<ThemePreference | null>
>();

function loadPreferenceOnce(getPreference: ThemeActions['getPreference']): Promise<ThemePreference | null> {
  const existing = inFlightPreferenceLoads.get(getPreference);
  if (existing) return existing;
  const request = getPreference().finally(() => {
    if (inFlightPreferenceLoads.get(getPreference) === request) {
      inFlightPreferenceLoads.delete(getPreference);
    }
  });
  inFlightPreferenceLoads.set(getPreference, request);
  return request;
}

/** The saved preference the server already read for this render; `null` means it could not be read. */
export type ThemePreferenceSeed = { preference: ThemePreference | null } | null;

/**
 * `seed` answers the first preference load only; a missing or failed seed (and every later load)
 * asks the action as before.
 */
export function useAppTheme(seed?: PromiseLike<ThemePreferenceSeed>) {
  const themeApi = useTheme();
  const { theme, setTheme } = themeApi;
  const { status } = useSession();
  const actions = useContext(ThemeActionsContext);
  const [hasLoadedFromDb, setHasLoadedFromDb] = useState(false);
  const lastSyncedTheme = useRef<ThemePreference | null>(null);
  const pendingSeed = useRef(seed);
  // With a server seed the first save waits for it, and a theme the server already holds is not saved back.
  const seedUnresolved = useRef(!!seed);
  const loadInFlight = useRef(false);
  const confirmedServerTheme = useRef<ThemePreference | null | undefined>(undefined);

  useEffect(() => {
    if (!actions) return;
    if (status !== 'authenticated' || hasLoadedFromDb) {
      return;
    }

    // One load per mount: a theme change while the (seeded) read is pending re-runs this effect, and a second
    // load would fall through to the action and send the browser request the seed was there to avoid.
    if (loadInFlight.current) return;
    loadInFlight.current = true;

    const loadPreference = async () => {
      try {
        const first = pendingSeed.current;
        pendingSeed.current = undefined;
        const seeded = first ? await Promise.resolve(first).catch(() => null) : null;
        const preference = seeded ? seeded.preference : await loadPreferenceOnce(actions.getPreference);
        confirmedServerTheme.current = isThemePreference(preference) ? preference : null;
        if (isThemePreference(preference) && preference !== theme) {
          setTheme(preference);
        } else if (preference === null && theme !== 'system') {
          // No saved preference — default to system detection when themes are enabled
          setTheme('system');
        }
      } catch (error) {
        console.error('Failed to load theme preference:', error);
      } finally {
        seedUnresolved.current = false;
        loadInFlight.current = false;
        setHasLoadedFromDb(true);
      }
    };

    loadPreference();
  }, [actions, hasLoadedFromDb, status, theme, setTheme]);

  useEffect(() => {
    if (!actions) return;
    if (status !== 'authenticated') {
      return;
    }

    const currentTheme = theme;
    if (!isThemePreference(currentTheme) || currentTheme === lastSyncedTheme.current) {
      return;
    }
    if (!hasLoadedFromDb || seedUnresolved.current) {
      return; // re-runs when the initial load finishes
    }
    if (confirmedServerTheme.current === currentTheme) {
      lastSyncedTheme.current = currentTheme; // the server already holds this value
      return;
    }

    lastSyncedTheme.current = currentTheme;

    const persistPreference = async () => {
      // While a save is pending the server's value is unknown, so a change back to the previous value still saves.
      confirmedServerTheme.current = undefined;
      try {
        await actions.savePreference(currentTheme);
        // Only the latest requested theme is known to be on the server; an older save resolving late is not.
        if (lastSyncedTheme.current === currentTheme) confirmedServerTheme.current = currentTheme;
      } catch (error) {
        confirmedServerTheme.current = undefined; // unknown server state: the next change always saves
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
