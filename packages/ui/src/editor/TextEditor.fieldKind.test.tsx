/** @vitest-environment jsdom */

import React, { act } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { FormField } from '../components/FormField';
import { initFormTestI18n } from '../components/formTestI18n';
import { Input } from '../components/Input';
import TextEditor from './TextEditor';

// The real BlockNote editor: what it draws and what it leaves out is what these tests are about.
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));

beforeAll(async () => {
  await initFormTestI18n();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
  Element.prototype.scrollIntoView = vi.fn();
  document.elementsFromPoint ??= () => [];
});
afterEach(cleanup);

const surface = (container: HTMLElement) => container.querySelector<HTMLElement>('.bn-editor')!;
const kind = (container: HTMLElement) => container.querySelector('[data-editor-kind]')!.getAttribute('data-editor-kind');

describe('TextEditor in a form field', () => {
  it('starts its text where the text of an Input starts', () => {
    const { container } = render(
      <>
        <FormField label="Title"><Input value="" onChange={vi.fn()} /></FormField>
        <FormField label="Description"><TextEditor /></FormField>
      </>,
    );
    expect(kind(container)).toBe('field');
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveClass('px-control-x');
    const css = readFileSync(resolve(__dirname, 'blocknote-styles.css'), 'utf8');
    const rule = css.slice(css.indexOf('[data-editor-kind="field"] .bn-editor {'));
    expect(rule.slice(0, rule.indexOf('}'))).toContain('padding-inline: var(--ui-space-control-x);');
    // The frame adds nothing to that inset.
    expect(container.querySelector('.editor-paper')!.className).not.toMatch(/\bp[xl]?-/);
  });

  it('has the label, the description and the state of the field', async () => {
    const { container, rerender } = render(
      <FormField label="Description" required help="What happened." error="Enter a description."><TextEditor /></FormField>,
    );
    const editor = await screen.findByRole('textbox', { name: 'Description' });
    expect(editor).toBe(surface(container));
    expect(editor).toHaveAttribute('aria-required', 'true');
    expect(editor).toHaveAttribute('aria-invalid', 'true');
    expect(editor).toHaveAccessibleDescription('What happened. Enter a description.');
    expect(container.querySelector('.editor-paper')).toHaveClass('border-destructive');

    rerender(<FormField label="Description"><TextEditor /></FormField>);
    await waitFor(() => expect(editor).not.toHaveAttribute('aria-invalid'));
    expect(editor).not.toHaveAttribute('aria-required');
    expect(container.querySelector('.editor-paper')).not.toHaveClass('border-destructive');
  });

  it('takes the focus from a click on the label', async () => {
    const { container } = render(<FormField label="Description"><TextEditor /></FormField>);
    // BlockNote takes the focus only once its editor is ready, a moment after it is drawn.
    await waitFor(() => {
      fireEvent.click(screen.getByText('Description'));
      expect(surface(container)).toHaveFocus();
    });
  });

  it('shows the toolbar under the text while the field has the focus', async () => {
    const { container } = render(
      <>
        <FormField label="Description"><TextEditor /></FormField>
        <button>Next</button>
      </>,
    );
    expect(screen.queryByRole('toolbar')).toBeNull();

    act(() => surface(container).focus());
    const toolbar = await screen.findByRole('toolbar');
    expect(surface(container).compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector('.editor-paper')).toContainElement(toolbar);

    act(() => screen.getByText('Next').focus());
    await waitFor(() => expect(screen.queryByRole('toolbar')).toBeNull());
  });

  it('has no menu at the left of a line', async () => {
    const { container } = render(<FormField label="Description"><TextEditor initialContent="Hello" /></FormField>);
    fireEvent.mouseMove(screen.getByText('Hello'), { clientX: 5, clientY: 5 });
    await act(() => new Promise((done) => setTimeout(done, 30)));
    expect(container.ownerDocument.querySelector('.bn-side-menu')).toBeNull();
  });

  it('shows no toolbar when it cannot be edited', async () => {
    const { container } = render(<FormField label="Description"><TextEditor editable={false} initialContent="Hello" /></FormField>);
    fireEvent.focus(surface(container));
    await act(() => new Promise((done) => setTimeout(done, 10)));
    expect(screen.queryByRole('toolbar')).toBeNull();
  });
});

describe('TextEditor anywhere else', () => {
  it('stays a writing surface', async () => {
    const { container } = render(<TextEditor />);
    expect(kind(container)).toBe('writing');
    expect(container.querySelector('.editor-paper')).toHaveClass('p-4');
    expect(surface(container)).not.toHaveAttribute('aria-labelledby');
    act(() => surface(container).focus());
    await act(() => new Promise((done) => setTimeout(done, 10)));
    expect(container.querySelector('[data-editor-toolbar]')).toBeNull();
  });
});
