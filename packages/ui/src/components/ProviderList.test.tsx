/** @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ProviderHeader, ProviderList, ProviderListRow, ProviderMark, ProviderState } from './ProviderList';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('../lib/i18n/client', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

afterEach(cleanup);

const row = (name: string, extra: Partial<React.ComponentProps<typeof ProviderListRow>> = {}) => (
  <ProviderListRow
    id={`row-${name}`}
    name={name}
    description={`${name} keeps invoices in sync.`}
    action={{ id: `configure-${name}`, label: 'Configure', onClick: vi.fn() }}
    {...extra}
  />
);

describe('ProviderList', () => {
  it('is a named list with one control in a row, which names its provider', () => {
    render(<ProviderList aria-label="Accounting integrations">{row('QuickBooks')}{row('Xero')}</ProviderList>);
    const list = screen.getByRole('list', { name: 'Accounting integrations' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    rows.forEach((item) => expect(within(item).getAllByRole('button')).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Configure Xero' })).toHaveAttribute('id', 'configure-Xero');
  });

  it('gives the button the area of its whole row', () => {
    render(<ProviderList aria-label="Providers">{row('Xero')}</ProviderList>);
    const button = screen.getByRole('button');
    // The nearest positioned box of the button's `after` layer is the row, not the button.
    expect(button).toHaveClass('static', 'after:absolute', 'after:inset-0');
    expect(button).not.toHaveClass('relative');
    expect(button.parentElement).not.toHaveClass('relative');
    expect(document.getElementById('row-Xero')).toHaveClass('relative');
  });

  it('opens a provider, unless it is disabled', () => {
    const onClick = vi.fn();
    const action = { id: 'open', label: 'Configure', onClick };
    const { rerender } = render(<ProviderList aria-label="Providers">{row('Xero', { action })}</ProviderList>);
    fireEvent.click(screen.getByRole('button'));
    expect(onClick).toHaveBeenCalledOnce();
    rerender(<ProviderList aria-label="Providers">{row('Xero', { action: { ...action, disabled: true } })}</ProviderList>);
    fireEvent.click(screen.getByRole('button'));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('keeps the state before the button, and wraps the sentence', () => {
    render(
      <ProviderList aria-label="Providers">
        {row('Xero', { state: <ProviderState tone="ok" label="Connected" />, badges: <span>Pro</span>, note: 'Set up Teams first' })}
      </ProviderList>,
    );
    const state = screen.getByText('Connected');
    expect(state.compareDocumentPosition(screen.getByRole('button')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('Xero').parentElement).toContainElement(screen.getByText('Pro'));
    expect(screen.getByText('Xero keeps invoices in sync.').className).not.toMatch(/truncate|line-clamp/);
    expect(screen.getByText('Set up Teams first')).toBeInTheDocument();
  });

  it('can show two providers as cards, with the lead and its actions above them', () => {
    render(
      <ProviderList aria-label="Providers" layout="cards" lead="Most companies set up one." actions={<button>Open sign-on</button>}>
        {row('Google', { state: <ProviderState tone="off" label="Not configured" /> })}
        {row('Microsoft')}
      </ProviderList>,
    );
    expect(screen.getByRole('list')).toHaveClass('grid', 'grid-cols-1', 'sm:grid-cols-2');
    expect(screen.getByText('Most companies set up one.').parentElement).toContainElement(screen.getByRole('button', { name: 'Open sign-on' }));
    expect(within(document.getElementById('row-Google')!).getByText('Not configured')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Configure Microsoft' })).toBeInTheDocument();
  });
});

describe('ProviderMark', () => {
  it('stands before the name and is hidden from a screen reader', () => {
    const mark = <ProviderMark className="bg-primary-500">X</ProviderMark>;
    render(
      <>
        <ProviderHeader name="Opened" mark={mark} />
        <ProviderList aria-label="Providers">{row('Listed', { mark })}</ProviderList>
      </>,
    );
    const marks = screen.getAllByText('X');
    expect(marks).toHaveLength(2);
    marks.forEach((item) => expect(item).toHaveAttribute('aria-hidden', 'true'));
    [screen.getByText('Opened'), screen.getByText('Listed')].forEach((name, index) => {
      expect(marks[index].compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });
});

describe('ProviderState', () => {
  it('says that it is loading only to a screen reader', () => {
    render(<ProviderState tone="loading" label="Loading" />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(screen.getByText('Loading')).toHaveClass('sr-only');
  });
});

describe('ProviderHeader', () => {
  it('goes back to the list', () => {
    const onBack = vi.fn();
    render(<ProviderHeader name="Xero" back={{ id: 'xero-back', onBack, backTo: 'rmmIntegrations' }} state={<ProviderState tone="error" label="Reconnect required" />} />);
    expect(screen.getByRole('heading', { level: 2, name: 'Xero' })).toBeInTheDocument();
    expect(screen.getByText('Reconnect required')).toBeInTheDocument();
    fireEvent.click(document.getElementById('xero-back')!);
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('has no back control where there is no list', () => {
    render(<ProviderHeader name="Tactical RMM" />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
