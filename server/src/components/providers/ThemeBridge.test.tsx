/** @vitest-environment jsdom */

import React from 'react';
import { act, render } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const pathname = vi.hoisted(() => ({ value: '/auth/msp/signin' }));

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: undefined }),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => pathname.value,
}));
vi.mock('@mantine/core', () => ({
  MantineProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@radix-ui/themes', () => ({
  Theme: ({ children, style }: { children: React.ReactNode; style?: React.CSSProperties }) => <div style={style}>{children}</div>,
}));

import { ThemeBridge } from './ThemeBridge';

describe('ThemeBridge sign-in visibility', () => {
  it('does not hide login controls during server render', () => {
    pathname.value = '/auth/msp/signin';
    const markup = renderToString(
      <ThemeBridge>
        <input aria-label="Email" />
      </ThemeBridge>,
    );

    expect(markup).toContain('aria-label="Email"');
    expect(markup).not.toContain('visibility:hidden');
  });

  it('paints both directory routes and client detail routes in the server response', () => {
    for (const route of ['/msp/clients', '/msp/contacts', '/msp/clients/client-123']) {
      pathname.value = route;
      const markup = renderToString(<ThemeBridge><h1>Directory</h1></ThemeBridge>);
      expect(markup).toContain('<h1>Directory</h1>');
      expect(markup).not.toContain('visibility:hidden');
    }
  });

  it('keeps the same child mounted while releasing the visibility gate', async () => {
    pathname.value = '/msp/dashboard';
    const start = vi.fn();
    function Child() {
      React.useEffect(() => { start(); }, []);
      return <h1>Dashboard</h1>;
    }
    const { container } = render(<ThemeBridge><Child /></ThemeBridge>);
    const child = container.querySelector('h1');
    await act(async () => {});
    expect(container.querySelector('h1')).toBe(child);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('retains the pre-mount visibility gate outside sign-in', () => {
    pathname.value = '/msp/dashboard';
    const markup = renderToString(
      <ThemeBridge>
        <div>Dashboard</div>
      </ThemeBridge>,
    );

    expect(markup).toContain('visibility:hidden');
  });
});
