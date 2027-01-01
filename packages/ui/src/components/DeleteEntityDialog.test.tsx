/** @vitest-environment jsdom */

import React from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { DeleteEntityDialog } from './DeleteEntityDialog';

// The component resolves copy through react-i18next (defaultValue +
// interpolation), so initialize a bare i18next instance for the tests.
beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    resources: { en: { common: {} } },
    interpolation: { escapeValue: false },
  });
});

const baseProps = {
  isOpen: true,
  onClose: vi.fn(),
  onConfirmDelete: vi.fn(),
  entityName: 'Sample'
};

describe('DeleteEntityDialog', () => {
  afterEach(() => cleanup());

  it('T044: renders spinner when isValidating=true', () => {
    const { getByText } = render(
      <DeleteEntityDialog {...baseProps} isValidating={true} validationResult={null} />
    );

    expect(getByText('Checking for dependencies...')).toBeTruthy();
  });

  it('T045: renders confirmation message with entity name when canDelete=true', () => {
    const { getByText } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{ canDelete: true, dependencies: [], alternatives: [] }}
      />
    );

    expect(getByText(/delete "Sample"/i)).toBeTruthy();
  });

  it('T046: renders Delete button when canDelete=true', () => {
    const { getByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{ canDelete: true, dependencies: [], alternatives: [] }}
      />
    );

    expect(getByRole('button', { name: 'Delete' })).toBeTruthy();
  });

  it('lists nonblocking records at ordinary width and still allows deletion', () => {
    const onConfirmDelete = vi.fn();
    const { getByRole, getByText } = render(
      <DeleteEntityDialog {...baseProps} onConfirmDelete={onConfirmDelete} isValidating={false}
        validationResult={{ canDelete: true, alternatives: [], dependencies: [
          { type: 'assigned_asset', count: 1, label: 'assigned asset', description: 'Front office laptop' },
          { type: 'invoice_copy_recipient', count: 2, label: 'invoice copy recipients' },
        ] }} />
    );
    expect(getByRole('dialog').className).toContain('max-w-3xl');
    expect(getByText(/also affects/)).toBeTruthy();
    expect(getByText('Front office laptop').closest('ul')?.className).toContain('overflow-y-auto');
    expect(getByText('1 assigned asset')).toBeTruthy();
    expect(getByText('2 invoice copy recipients')).toBeTruthy();
    fireEvent.click(getByRole('button', { name: 'Delete' }));
    expect(onConfirmDelete).toHaveBeenCalledOnce();
  });

  it('T047: renders Cannot delete title when canDelete=false', () => {
    const { getAllByText } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{
          canDelete: false,
          code: 'DEPENDENCIES_EXIST',
          message: 'Blocked',
          dependencies: [],
          alternatives: []
        }}
      />
    );

    expect(getAllByText('Cannot delete').length).toBeGreaterThan(0);
  });

  it('T048: renders itemized dependency list with counts', () => {
    const { getByText } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{
          canDelete: false,
          code: 'DEPENDENCIES_EXIST',
          message: 'Blocked',
          dependencies: [{ type: 'ticket', count: 2, label: 'tickets' }],
          alternatives: []
        }}
      />
    );

    expect(getByText('2 tickets')).toBeTruthy();
  });

  it('T049: renders View links for dependencies with viewUrl', () => {
    const { getByText } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{
          canDelete: false,
          code: 'DEPENDENCIES_EXIST',
          message: 'Blocked',
          dependencies: [
            { type: 'ticket', count: 2, label: 'tickets', viewUrl: '/tickets' }
          ],
          alternatives: []
        }}
      />
    );

    const link = getByText('View') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/tickets');
  });

  it('T050: does not render View link when viewUrl is undefined', () => {
    const { queryByText } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{
          canDelete: false,
          code: 'DEPENDENCIES_EXIST',
          message: 'Blocked',
          dependencies: [
            { type: 'ticket', count: 2, label: 'tickets' }
          ],
          alternatives: []
        }}
      />
    );

    expect(queryByText('View')).toBeNull();
  });

  it('T051: renders primary alternative action button when alternatives exist', () => {
    const { getByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{
          canDelete: false,
          code: 'DEPENDENCIES_EXIST',
          message: 'Blocked',
          dependencies: [],
          alternatives: [{ action: 'deactivate', label: 'Mark as Inactive' }]
        }}
        onAlternativeAction={vi.fn()}
      />
    );

    expect(getByRole('button', { name: 'Mark as inactive' })).toBeTruthy();
  });

  it('T052: renders secondary alternative as outline button', () => {
    const { getByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{
          canDelete: false,
          code: 'DEPENDENCIES_EXIST',
          message: 'Blocked',
          dependencies: [],
          alternatives: [
            { action: 'deactivate', label: 'Mark as Inactive' },
            { action: 'archive', label: 'Archive' }
          ]
        }}
        onAlternativeAction={vi.fn()}
      />
    );

    const button = getByRole('button', { name: 'Archive' });
    expect(button.className).toContain('border');
  });

  it('T053: does not render alternatives when none exist', () => {
    const { queryByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{ canDelete: false, dependencies: [], alternatives: [] }}
      />
    );

    expect(queryByRole('button', { name: 'Mark as inactive' })).toBeNull();
    expect(queryByRole('button', { name: 'Archive' })).toBeNull();
  });

  it('T054: shows loading spinner on buttons when isDeleting=true', () => {
    const { getByRole, getAllByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        isDeleting={true}
        validationResult={{ canDelete: true, dependencies: [], alternatives: [] }}
      />
    );

    expect(getByRole('button', { name: /cancel/i })).toBeTruthy();
    expect(getAllByRole('status').length).toBeGreaterThan(0);
  });

  it('T055: disables all buttons when isDeleting=true', () => {
    const { getByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        isDeleting={true}
        validationResult={{ canDelete: true, dependencies: [], alternatives: [] }}
      />
    );

    expect((getByRole('button', { name: /cancel/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('T056: calls onAlternativeAction with action type string', () => {
    const onAlternativeAction = vi.fn();
    const { getByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{
          canDelete: false,
          dependencies: [],
          alternatives: [{ action: 'deactivate', label: 'Mark as Inactive' }]
        }}
        onAlternativeAction={onAlternativeAction}
      />
    );

    fireEvent.click(getByRole('button', { name: 'Mark as inactive' }));
    expect(onAlternativeAction).toHaveBeenCalledWith('deactivate');
  });

  it('T057: calls onClose when Cancel is clicked', () => {
    const onClose = vi.fn();
    const { getByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        onClose={onClose}
        isValidating={false}
        validationResult={{ canDelete: true, dependencies: [], alternatives: [] }}
      />
    );

    fireEvent.click(getByRole('button', { name: /cancel/i }));
    expect(onClose).toHaveBeenCalled();
  });

  it('T058: calls onConfirmDelete when Delete button is clicked', () => {
    const onConfirmDelete = vi.fn();
    const { getByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        onConfirmDelete={onConfirmDelete}
        isValidating={false}
        validationResult={{ canDelete: true, dependencies: [], alternatives: [] }}
      />
    );

    fireEvent.click(getByRole('button', { name: 'Delete' }));
    expect(onConfirmDelete).toHaveBeenCalled();
  });

  it('keeps long blocking names readable in a scrolling list', () => {
    const label = 'Northwind customer support / '.repeat(12).trim();
    const { getByRole } = render(
      <DeleteEntityDialog
        {...baseProps}
        isValidating={false}
        validationResult={{ canDelete: false, dependencies: [{ type: 'board', count: 1, label }], alternatives: [] }}
      />
    );

    expect(getByRole('list').className).toContain('overflow-y-auto');
    expect(getByRole('listitem').textContent).toContain(label);
    expect(getByRole('listitem').className).toContain('[overflow-wrap:anywhere]');
  });

  it('takes the room its list needs, and is small when it only asks', () => {
    const width = (validationResult: React.ComponentProps<typeof DeleteEntityDialog>['validationResult'], confirmationMessage?: React.ReactNode) => {
      const { getByRole, unmount } = render(
        <DeleteEntityDialog {...baseProps} isValidating={false} validationResult={validationResult} confirmationMessage={confirmationMessage} />
      );
      const { className } = getByRole('dialog');
      unmount();
      return className;
    };
    const free = { canDelete: true, dependencies: [], alternatives: [] };

    expect(width(free)).toContain('max-w-md');
    expect(width(free, <ul><li>Printer in the front office</li></ul>)).toContain('max-w-3xl');
    expect(width({ canDelete: false, dependencies: [], alternatives: [] })).toContain('max-w-md');
    expect(width({ canDelete: false, dependencies: [{ type: 'ticket', count: 3, label: 'tickets' }], alternatives: [] })).toContain('max-w-3xl');
  });
});
