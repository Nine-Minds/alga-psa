/** @vitest-environment jsdom */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { UnsavedChangesContext } from '../context/UnsavedChangesContext';
import BackNav, { BACK_TO_KEYS } from './BackNav';

// Read at runtime: a static import of server/ would add an Nx edge ui -> server (cycle).
const common = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../server/public/locales/en/common.json'), 'utf8'),
);

const push = vi.fn();
const back = vi.fn();
let search = '';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, back }),
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      key.split('.').reduce<any>((node, part) => node?.[part], common) ?? key,
  }),
}));

const confirmNavigation = vi.fn((action: () => void) => {
  action();
  return true;
});
const withGuard = (children: React.ReactNode) => (
  <UnsavedChangesContext.Provider
    value={{ setHasUnsavedChanges: vi.fn(), hasAnyUnsavedChanges: () => false, confirmNavigation, unregister: vi.fn() }}
  >
    {children}
  </UnsavedChangesContext.Provider>
);

// The tooltip measures itself with ResizeObserver, which jsdom lacks.
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

describe('BackNav', () => {
  beforeEach(() => {
    search = '';
    vi.clearAllMocks();
  });
  afterEach(cleanup);

  it('names the destination without showing it, and draws exactly one arrow', () => {
    const { container } = render(<BackNav href="/msp/billing?tab=quotes" backTo="quoteTemplates" />);
    const button = screen.getByRole('button', { name: 'Back to quote templates' });
    expect(button.id).toBe('back-navigation-button');
    expect(button.hasAttribute('data-back-nav')).toBe(true);
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    expect(button.textContent).toBe('');
    expect(button.className).toMatch(/\bh-control\b.*\bw-control\b/); // square, the height of a control
    expect(button.className).toContain('bg-[rgb(var(--color-primary-500)/0.18)]'); // the soft variant
  });

  it('shows the full label in a tooltip on hover and on keyboard focus', async () => {
    const user = userEvent.setup();
    render(<BackNav href="/msp/tickets" backTo="tickets" />);
    expect(screen.queryByRole('tooltip')).toBeNull();

    await user.hover(screen.getByRole('button', { name: 'Back to tickets' }));
    expect((await screen.findByRole('tooltip')).textContent).toBe('Back to tickets');
    cleanup();

    render(<BackNav href="/msp/tickets" backTo="tickets" />);
    await user.tab();
    expect((await screen.findByRole('tooltip')).textContent).toBe('Back to tickets');
  });

  it('pushes the href through the unsaved-changes guard', () => {
    render(withGuard(<BackNav id="own-id" href="/msp/clients" backTo="clients" />));
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('button').id).toBe('own-id');
    expect(confirmNavigation).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('/msp/clients');
  });

  it('restores the ticket list filters from returnFilters', () => {
    search = `returnFilters=${encodeURIComponent(encodeURIComponent('statusId=open&page=2'))}`;
    render(<BackNav href="/msp/tickets" backTo="tickets" />);
    fireEvent.click(screen.getByRole('button'));
    expect(push).toHaveBeenCalledWith('/msp/tickets?statusId=open&page=2');
  });

  it('restores the state of any other list, beside what its address already says', () => {
    search = `returnFilters=${encodeURIComponent(encodeURIComponent('search=A%26B&page=2'))}`;
    const { rerender } = render(<BackNav href="/msp/clients" backTo="clients" />);
    fireEvent.click(screen.getByRole('button'));
    expect(push).toHaveBeenLastCalledWith('/msp/clients?search=A%26B&page=2');
    rerender(<BackNav href="/msp/settings?tab=billing" backTo="clients" />);
    fireEvent.click(screen.getByRole('button'));
    expect(push).toHaveBeenLastCalledWith('/msp/settings?tab=billing&search=A%26B&page=2');
  });

  it('calls onBack directly, leaving the guard to the caller', () => {
    const onBack = vi.fn();
    render(withGuard(<BackNav onBack={onBack} backTo="quotes" />));
    fireEvent.click(screen.getByRole('button'));
    expect(onBack).toHaveBeenCalledWith();
    expect(confirmNavigation).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it('goes back through the history when there is no fixed destination', () => {
    render(<BackNav backTo="previous" />);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('hands the button to the caller through ref', () => {
    const ref = React.createRef<HTMLButtonElement>();
    render(<BackNav ref={ref} href="/msp/tickets" backTo="tickets" />);
    expect(ref.current).toBe(screen.getByRole('button'));
  });

  it('has one common:backTo string per key', () => {
    expect([...BACK_TO_KEYS].sort()).toEqual(Object.keys(common.backTo).sort());
  });
});
