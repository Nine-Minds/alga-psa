'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { getCurrentUser, getUserPreference, setUserPreference } from '../actions';
import { useToast } from '@alga-psa/ui/hooks/use-toast';

interface UseUserPreferenceOptions<T> {
  defaultValue: T;
  localStorageKey?: string;
  onError?: (error: Error) => void;
  debounceMs?: number;
  /** If provided, skips getCurrentUser() call - use when userId is already known */
  userId?: string;
  /** A server-loaded value. Null preserves the local fallback when no setting exists. */
  initialServerValue?: T | null;
  /** An in-flight preference streamed by the route. */
  streamedServerValue?: PromiseLike<T | null>;
  /** If true, skips server fetch entirely - uses localStorage/defaults only */
  skipServerFetch?: boolean;
  /**
   * The stored value, already read on the server for this render (a page that
   * loads its preferences alongside its data). Authoritative exactly as the
   * server read it would be: it is the value this hook starts with, localStorage
   * is brought into step with it rather than over it, and no mount round trip is
   * made at all. Saving is unaffected. Omit it and the hook behaves as before.
   */
  initialValue?: T;
}

interface UseUserPreferenceReturn<T> {
  value: T;
  setValue: (value: T | ((prev: T) => T)) => void;
  isLoading: boolean;
  error: Error | null;
  isUserLoggedIn: boolean;
  hasLoadedInitial: boolean;
  /**
   * The authoritative value has settled: the server fetch finished (success or failure, or
   * there was no user to fetch for), or it was skipped. Latches true and never goes back.
   * `hasLoadedInitial` only reports the earlier localStorage stage, so callers that must not
   * act on a value that is about to be overwritten should wait for this instead.
   */
  hasResolved: boolean;
}

export function useUserPreference<T>(
  preferenceKey: string,
  options: UseUserPreferenceOptions<T>
): UseUserPreferenceReturn<T> {
  const {
    defaultValue,
    localStorageKey = preferenceKey,
    onError,
    debounceMs = 500,
    userId: providedUserId,
    initialServerValue,
    streamedServerValue,
    skipServerFetch = false,
    initialValue,
  } = options;

  const hasInitialValue = initialValue !== undefined;
  const hasInitialServerValue = initialServerValue !== undefined;
  const isSeeded = hasInitialValue || hasInitialServerValue;

  const { toast } = useToast();
  const [isLoading, setIsLoading] = useState(!isSeeded);
  const [error, setError] = useState<Error | null>(null);
  // A server-read initial value could only have been read for a signed-in user,
  // so saving stays available without a round trip to establish that.
  const [isUserLoggedIn, setIsUserLoggedIn] = useState(hasInitialValue || !!providedUserId);
  const abortControllerRef = useRef<AbortController | null>(null);
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastSavedValueRef = useRef<T | null>(hasInitialValue ? initialValue : (initialServerValue ?? null));

  // Start with the server-read value when the caller has one (same on both
  // renders, so no hydration mismatch), otherwise with the default.
  const [value, setValueState] = useState<T>(hasInitialValue ? initialValue : (initialServerValue ?? defaultValue));

  const [isHydrated, setIsHydrated] = useState(false);
  const [hasLoadedInitial, setHasLoadedInitial] = useState(hasInitialValue);
  const [hasResolved, setHasResolved] = useState(isSeeded);

  // Mark as hydrated and load any persisted local value after mount.
  useEffect(() => {
    if (localStorageKey) {
      try {
        if (hasInitialValue) {
          // The server value outranks whatever this browser last stored, exactly
          // as the server read below does; bring localStorage into step with it.
          localStorage.setItem(localStorageKey, JSON.stringify(initialValue));
        } else if (initialServerValue != null) {
          localStorage.setItem(localStorageKey, JSON.stringify(initialServerValue));
        } else {
          const stored = localStorage.getItem(localStorageKey);
          if (stored !== null) {
            setValueState(JSON.parse(stored));
          }
        }
      } catch (e) {
        console.error('Failed to parse localStorage value:', e);
      }
    }
    setIsHydrated(true);
    setHasLoadedInitial(true);
    // Run once on mount (key is stable in practice); the caller's initial value
    // is the value this render was built from and must not re-trigger it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localStorageKey, initialServerValue]);

  // Load preference from server
  useEffect(() => {
    // Only load from server after hydration
    if (!isHydrated) return;

    // The caller already has the stored value from its own server load: there is
    // nothing left to fetch, so this hook costs no server action on mount.
    if (hasInitialValue || hasInitialServerValue) {
      setIsLoading(false);
      setHasResolved(true);
      return;
    }

    // Skip server fetch if requested - use localStorage/defaults only
    if (skipServerFetch) {
      setIsLoading(false);
      setHasResolved(true);
      return;
    }

    const loadPreference = async () => {
      // Cancel any pending operations
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        setIsLoading(true);
        setError(null);

        // Use provided userId if available, otherwise fetch current user
        let userId: string | undefined = providedUserId;
        if (!userId && !streamedServerValue) {
          const user = await getCurrentUser();
          userId = user?.user_id;
          setIsUserLoggedIn(!!user);
        } else {
          setIsUserLoggedIn(!!userId);
        }

        if ((streamedServerValue || userId) && !controller.signal.aborted) {
          const serverValue = streamedServerValue
            ? await streamedServerValue
            : userId ? await getUserPreference(userId, preferenceKey) : null;

          if (!controller.signal.aborted) {
            if (serverValue !== null) {
              setValueState(serverValue);
              lastSavedValueRef.current = serverValue;

              // Sync with localStorage
              if (localStorageKey) {
                try {
                  localStorage.setItem(localStorageKey, JSON.stringify(serverValue));
                } catch (e) {
                  console.error('Failed to save to localStorage:', e);
                }
              }
            }
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          const error = err as Error;
          setError(error);
          if (onError) {
            onError(error);
          } else {
            console.error('Failed to load user preference:', error);
          }
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
          // Resolved either way: on failure (or with no user) the state still holds the
          // localStorage/default value, so waiting callers must not be left hanging.
          setHasResolved(true);
        }
      }
    };

    loadPreference();

    // Cleanup function
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }
    };
  }, [isHydrated, preferenceKey, localStorageKey, onError, providedUserId, skipServerFetch, hasInitialValue, hasInitialServerValue, streamedServerValue]);

  // Save preference with debouncing
  const savePreference = useCallback(async (newValue: T) => {
    // Skip server sync if requested
    if (skipServerFetch) {
      return;
    }

    // Skip if value hasn't changed
    if (lastSavedValueRef.current === newValue) {
      return;
    }

    try {
      // Use provided userId if available, otherwise fetch current user
      let userId: string | undefined = providedUserId;
      if (!userId) {
        const user = await getCurrentUser();
        userId = user?.user_id;
      }

      if (userId) {
        await setUserPreference(userId, preferenceKey, newValue);
        lastSavedValueRef.current = newValue;
      }
    } catch (err) {
      const error = err as Error;
      setError(error);

      // Show error toast
      toast({
        title: "Failed to save preference",
        description: "Your preference has been saved locally but couldn't be synced to the server.",
        variant: "destructive",
      });

      if (onError) {
        onError(error);
      }

      throw error; // Re-throw for proper error propagation
    }
  }, [preferenceKey, toast, onError, providedUserId, skipServerFetch]);

  // Set value with optimistic updates
  const setValue = useCallback((newValue: T | ((prev: T) => T)) => {
    setValueState(prev => {
      const nextValue = typeof newValue === 'function'
        ? (newValue as (prev: T) => T)(prev)
        : newValue;

      // Save to localStorage immediately
      if (localStorageKey) {
        try {
          localStorage.setItem(localStorageKey, JSON.stringify(nextValue));
        } catch (e) {
          console.error('Failed to save to localStorage:', e);
        }
      }

      // Cancel any pending save operation
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }

      // Debounce server save
      if (isUserLoggedIn) {
        saveTimeoutRef.current = setTimeout(() => {
          savePreference(nextValue).catch(() => {
            // Error already handled in savePreference
          });
        }, debounceMs);
      }

      return nextValue;
    });
  }, [localStorageKey, isUserLoggedIn, savePreference, debounceMs]);

  return {
    value,
    setValue,
    isLoading,
    error,
    isUserLoggedIn,
    hasLoadedInitial,
    hasResolved
  };
}
