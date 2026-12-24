'use client';

import { useLayoutEffect, useRef } from 'react';
import { resolveUiDensity, type UiDensity } from '../lib/uiDensity';

/**
 * Keeps `data-ui-density` on `<html>` in step with client-side navigation, which
 * does not render the root layout again. It runs after every render on purpose: a
 * refresh lets the server write its own answer, and the server cannot know which
 * page a dialog route was opened over.
 */
export function useUiDensity(pathname: string | null): void {
  const current = useRef<UiDensity | undefined>(undefined);

  useLayoutEffect(() => {
    const root = document.documentElement;
    current.current = resolveUiDensity(
      pathname ?? '',
      current.current ?? (root.dataset.uiDensity as UiDensity | undefined),
    );
    root.dataset.uiDensity = current.current;
  });
}
