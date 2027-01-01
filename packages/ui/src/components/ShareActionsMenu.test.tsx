import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ShareActionsMenu } from './ShareActionsMenu';

type CommonMessages = { actions: { moreActions?: string } };

function loadCommonMessages(locale: string): CommonMessages {
  // Read the served catalogs as assets so the UI package graph has no server import.
  return JSON.parse(readFileSync(
    resolve(__dirname, '../../../../server/public/locales', locale, 'common.json'),
    'utf8',
  ));
}

const en = loadCommonMessages('en');
const fr = loadCommonMessages('fr');
let messages = en;

vi.mock('../lib/i18n/client', () => ({
  useTranslation: (namespace: string) => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      namespace === 'common' && key === 'actions.moreActions'
        ? messages.actions.moreActions ?? options?.defaultValue ?? key
        : options?.defaultValue ?? key,
  }),
}));

beforeEach(() => {
  messages = en;
});

describe('ShareActionsMenu', () => {
  it.each([
    [en, 'More actions'],
    [fr, "Plus d'actions"],
  ])('renders the localized tooltip and accessible name (%#)', async (locale, label) => {
    messages = locale;
    render(<ShareActionsMenu id="list-actions" actions={[]} />);

    const trigger = screen.getByRole('button', { name: label });
    expect(trigger).toHaveAttribute('id', 'list-actions');
    expect(trigger.querySelector('svg')).toHaveClass('lucide-ellipsis');
    fireEvent.focus(trigger);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(label);
  });

  it('keeps the actions discoverable if the translation is unavailable', async () => {
    messages = { actions: {} };
    render(<ShareActionsMenu id="list-actions" actions={[]} />);

    const trigger = screen.getByRole('button', { name: 'More actions' });
    fireEvent.focus(trigger);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('More actions');
  });

  it('uses the caller tooltip as the accessible name by default', async () => {
    render(<ShareActionsMenu id="list-actions" tooltip="Print and export" actions={[]} />);

    const trigger = screen.getByRole('button', { name: 'Print and export' });
    fireEvent.focus(trigger);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Print and export');
  });

  it('keeps the supplied accessible name with the default tooltip', async () => {
    render(<ShareActionsMenu id="list-actions" aria-label="Print, import and export" actions={[]} />);

    const trigger = screen.getByRole('button', { name: 'Print, import and export' });
    fireEvent.focus(trigger);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('More actions');
  });

  it('shows passed actions in order and calls only enabled actions', () => {
    const print = vi.fn();
    const printOptions = vi.fn();
    const upload = vi.fn();
    render(
      <ShareActionsMenu
        id="list-actions"
        actions={[
          { id: 'print', label: 'Print', onSelect: print, disabled: true },
          { id: 'print-options', label: 'Print options', onSelect: printOptions },
          { id: 'upload', label: 'Upload CSV', onSelect: upload, separator: true, closeOnSelect: true },
        ]}
      />,
    );

    expect(screen.queryByRole('menuitem')).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['Print', 'Print options', 'Upload CSV']);
    expect(screen.getByRole('separator')).toBeInTheDocument();

    const printItem = screen.getByRole('menuitem', { name: 'Print' });
    expect(printItem).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(printItem);
    expect(print).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Print options' }));
    expect(printOptions).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('menu')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Upload CSV' }));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('prevents the disabled trigger from opening the menu', () => {
    render(<ShareActionsMenu id="list-actions" disabled actions={[]} />);

    const trigger = screen.getByRole('button', { name: 'More actions' });
    expect(trigger).toBeDisabled();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
