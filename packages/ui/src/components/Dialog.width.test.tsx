/** @vitest-environment jsdom */

import React from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { Dialog } from './Dialog';
import { FormField } from './FormField';
import { initFormTestI18n } from './formTestI18n';
import { Input } from './Input';

beforeAll(async () => {
  await initFormTestI18n();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});
afterEach(cleanup);

const open = (props: Partial<React.ComponentProps<typeof Dialog>>) => {
  render(<Dialog isOpen onClose={vi.fn()} title="Edit contract" {...props}>{props.children ?? <p>Body</p>}</Dialog>);
  return screen.getAllByRole('dialog')[0];
};

describe('Dialog width', () => {
  it('is ordinary unless the form has sections', () => {
    expect(open({})).toHaveClass('max-w-3xl');
    cleanup();
    expect(open({ width: 'ordinary' })).toHaveClass('max-w-3xl');
    cleanup();
    expect(open({ width: 'sections' })).toHaveClass('max-w-5xl');
  });

  it('leaves the width of a dialog that still brings its own', () => {
    const dialog = open({ className: 'max-w-lg' });
    expect(dialog).toHaveClass('max-w-lg');
    expect(dialog).not.toHaveClass('max-w-3xl');
  });

  it('is the same for a dialog inside another one', () => {
    open({ children: <Dialog id="inner" isOpen onClose={vi.fn()} title="Inner" width="sections"><p>Inner body</p></Dialog> });
    expect(screen.getByText('Inner body').closest('[role="dialog"]')).toHaveClass('max-w-5xl');
  });
});

describe('Dialog height', () => {
  it('follows the content unless the dialog is tall', () => {
    expect(open({})).not.toHaveClass('h-[85vh]');
    cleanup();
    expect(open({ tall: true, className: 'max-w-4xl' })).toHaveClass('h-[85vh]', 'max-w-4xl');
  });
});

describe('Dialog focus on opening', () => {
  it('goes to the first field, past the help icon of its label', async () => {
    open({
      hideCloseButton: true,
      children: <FormField label="Name" help="As on the invoice."><Input value="" onChange={vi.fn()} /></FormField>,
    });
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus());
  });
});
