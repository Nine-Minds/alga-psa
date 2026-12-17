/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const push = vi.fn();
const back = vi.fn();
let searchParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, back }),
  useSearchParams: () => searchParams,
}));

vi.mock('./Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));

import BackNav from './BackNav';

function click() {
  fireEvent.click(screen.getByRole('button'));
}

describe('BackNav returnFilters', () => {
  beforeEach(() => {
    push.mockReset();
    back.mockReset();
    searchParams = new URLSearchParams();
  });
  afterEach(() => cleanup());

  it('restores the query for any list when restoreReturnFilters is set', () => {
    searchParams = new URLSearchParams({ returnFilters: 'status=active&client=c1' });
    render(<BackNav href="/msp/assets" restoreReturnFilters>Back</BackNav>);
    click();
    expect(push).toHaveBeenCalledWith('/msp/assets?status=active&client=c1');

    cleanup();
    push.mockReset();
    render(<BackNav href="/msp/tickets" restoreReturnFilters>Back</BackNav>);
    click();
    expect(push).toHaveBeenCalledWith('/msp/tickets?status=active&client=c1');
  });

  it('leaves href untouched without the prop, even on /msp/tickets', () => {
    searchParams = new URLSearchParams({ returnFilters: 'status=active' });
    render(<BackNav href="/msp/tickets">Back</BackNav>);
    click();
    expect(push).toHaveBeenCalledWith('/msp/tickets');
  });

  it('leaves href untouched when there are no returnFilters or they are empty', () => {
    render(<BackNav href="/msp/assets" restoreReturnFilters>Back</BackNav>);
    click();
    expect(push).toHaveBeenLastCalledWith('/msp/assets');

    searchParams = new URLSearchParams({ returnFilters: '' });
    cleanup();
    render(<BackNav href="/msp/assets" restoreReturnFilters>Back</BackNav>);
    click();
    expect(push).toHaveBeenLastCalledWith('/msp/assets');
  });

  it('joins with & when href already has a query, and does not decode a second time', () => {
    searchParams = new URLSearchParams({ returnFilters: 'search=50%25' });
    render(<BackNav href="/msp/assets?x=1" restoreReturnFilters>Back</BackNav>);
    click();
    expect(push).toHaveBeenCalledWith('/msp/assets?x=1&search=50%25');
  });

  it('goes back in history when there is no href', () => {
    render(<BackNav>Back</BackNav>);
    click();
    expect(back).toHaveBeenCalled();
  });
});
