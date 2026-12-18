'use client';

import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { MantineProvider } from '@mantine/core';
import { useTheme } from 'next-themes';
import { usePathname } from 'next/navigation';
import { isDirectoryListRoute } from '@alga-psa/core/i18n/config';

type ThemeBridgeProps = {
  children: ReactNode;
};

export function ThemeBridge({ children }: ThemeBridgeProps) {
  const { resolvedTheme } = useTheme();
  const pathname = usePathname();
  const showBeforeMount =
    pathname === '/auth/msp/signin' ||
    isDirectoryListRoute(pathname ?? '') ||
    Boolean(pathname?.startsWith('/msp/clients/'));
  const [mounted, setMounted] = useState(false);

  useEffect(() => setMounted(true), []);

  const appearance = resolvedTheme === 'dark' ? 'dark' : 'light';

  useEffect(() => {
    if (!resolvedTheme) return;
    const root = document.documentElement;
    root.setAttribute('data-theme', appearance);
    root.classList.remove('light', 'dark');
    root.classList.add(appearance);
    root.style.colorScheme = appearance;
  }, [appearance, resolvedTheme]);

  // The next-themes script applies the root class before the first paint. Keep
  // the same provider tree while the component libraries adopt that scheme.
  return (
    <MantineProvider forceColorScheme={mounted ? appearance : 'light'}>
      <div style={!mounted && !showBeforeMount ? { visibility: 'hidden' } : undefined}>
        {children}
      </div>
    </MantineProvider>
  );
}
