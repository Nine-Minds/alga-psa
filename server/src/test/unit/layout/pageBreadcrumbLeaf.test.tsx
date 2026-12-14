/** @vitest-environment jsdom */
import React from 'react';
import { describe, expect, it, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { usePageBreadcrumbLeaf, useSetPageBreadcrumbLeaf } from '@/components/layout/pageBreadcrumbLeaf';

function Setter({ path, name }: { path: string; name: string | null }) { useSetPageBreadcrumbLeaf(path, name); return null; }
function Reader({ path }: { path: string }) { return <span data-testid="leaf">{usePageBreadcrumbLeaf(path) ?? 'none'}</span>; }

afterEach(cleanup);

describe('page breadcrumb leaf', () => {
  it('is shown only on the path it was set for, and cleared on unmount', () => {
    const { rerender, unmount } = render(<><Setter path="/msp/co-managed/archive" name="Emerald City" /><Reader path="/msp/co-managed/archive" /></>);
    expect(screen.getByTestId('leaf').textContent).toBe('Emerald City');
    rerender(<><Setter path="/msp/co-managed/archive" name="Emerald City" /><Reader path="/msp/clients" /></>);
    expect(screen.getByTestId('leaf').textContent).toBe('none');
    unmount();
    render(<Reader path="/msp/co-managed/archive" />);
    expect(screen.getByTestId('leaf').textContent).toBe('none');
  });

  it('sets nothing while the name is not known yet', () => {
    render(<><Setter path="/msp/co-managed/archive" name={null} /><Reader path="/msp/co-managed/archive" /></>);
    expect(screen.getByTestId('leaf').textContent).toBe('none');
  });
});
