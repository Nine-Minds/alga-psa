/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import FocusViewHost from './FocusViewHost';
import { useFocusViewNavigation } from './FocusViewNavigation';

vi.mock('@alga-psa/ui/components/Drawer', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) => (isOpen ? <div>{children}</div> : null),
  DrawerHeader: ({ title, back, media, badges, actions }: any) => <div>{back}{media}{title}{badges}{actions}</div>,
  DrawerFooter: ({ children }: any) => <div>{children}</div>,
}));

const t = (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key);

function OpenSibling() {
  const navigation = useFocusViewNavigation();
  return (
    <button type="button" onClick={() => navigation?.openView('assets')}>
      {navigation?.hasView('assets') ? 'has-assets' : 'no-assets'}
    </button>
  );
}

describe('FocusViewHost navigation context', () => {
  it('lets hosted content open a sibling view through the host', () => {
    const onSelectTab = vi.fn();
    render(
      <FocusViewHost
        idPrefix="cc"
        tabs={[
          { id: 'software', label: 'Software', content: <OpenSibling /> },
          { id: 'assets', label: 'Assets', content: <div /> },
        ]}
        activeTabId="software"
        onSelectTab={onSelectTab}
        onClose={vi.fn()}
        t={t}
      />,
    );
    fireEvent.click(screen.getByText('has-assets'));
    expect(onSelectTab).toHaveBeenCalledWith('assets');
  });

  it('reports a missing sibling view', () => {
    render(
      <FocusViewHost
        idPrefix="cc"
        tabs={[{ id: 'software', label: 'Software', content: <OpenSibling /> }]}
        activeTabId="software"
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        t={t}
      />,
    );
    expect(screen.getByText('no-assets')).toBeInTheDocument();
  });

  it('lists contact groups with contacts under Records, not under More', () => {
    render(
      <FocusViewHost
        idPrefix="cc"
        tabs={[
          { id: 'contacts', label: 'Contacts', content: <div /> },
          { id: 'contact-groups', label: 'Contact groups', content: <div /> },
        ]}
        activeTabId="contacts"
        onSelectTab={vi.fn()}
        onClose={vi.fn()}
        t={t}
      />,
    );
    expect(screen.getByText('Records').parentElement).toContainElement(document.getElementById('cc-focus-rail-contact-groups'));
    expect(screen.queryByText('More')).toBeNull();
  });

  it('gives a phone window a grouped select in place of the rail', () => {
    const onSelectTab = vi.fn();
    render(
      <FocusViewHost
        idPrefix="cc"
        tabs={[
          { id: 'contacts', label: 'Contacts', content: <div /> },
          { id: 'billing', label: 'Billing', content: <div /> },
          { id: 'custom', label: 'Custom view', content: <div /> },
        ]}
        activeTabId="contacts"
        onSelectTab={onSelectTab}
        onClose={vi.fn()}
        t={t}
      />,
    );
    expect(document.getElementById('cc-focus-rail')).toHaveClass('hidden', 'sm:block');
    const select = document.getElementById('cc-focus-view-select')!;
    expect(select).toHaveTextContent('Contacts');
    expect(select.closest('.sm\\:hidden')).not.toBeNull();

    fireEvent.click(select);
    const list = screen.getByRole('listbox');
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual(['Billing', 'Contacts', 'Custom view']);
    expect(within(list).getByText('Money')).toBeInTheDocument();
    expect(within(list).getByText('More')).toBeInTheDocument();

    fireEvent.click(within(list).getByText('Billing'));
    expect(onSelectTab).toHaveBeenCalledWith('billing');
  });
});
