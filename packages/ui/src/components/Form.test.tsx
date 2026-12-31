/** @vitest-environment jsdom */

import React, { useRef, useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { ContactPicker } from './ContactPicker';
import { Dialog } from './Dialog';
import { Form, type FormHandle } from './Form';
import { FormActions } from './FormActions';
import { FormField } from './FormField';
import { initFormTestI18n } from './formTestI18n';
import { Input } from './Input';

// The server suite mocks `t` without plural forms; the box's wording needs the real one.
vi.unmock('@alga-psa/ui/lib/i18n/client');

beforeAll(async () => {
  await initFormTestI18n();
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});
afterEach(cleanup);

const box = () => document.querySelector<HTMLElement>('[data-form-error-summary]');
const links = () => Array.from(document.querySelectorAll('[data-field-link]')).map((link) => link.textContent);
const messages = () => Array.from(document.querySelectorAll('[data-field-error]')).map((error) => error.textContent);
const save = () => screen.getByRole('button', { name: 'Save' });

interface SampleProps {
  onSubmit?: () => void;
  error?: string;
  nested?: boolean;
  withPhone?: boolean;
  formRef?: React.Ref<FormHandle>;
}

function Sample({ onSubmit = vi.fn(), error, nested, withPhone, formRef }: SampleProps) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  return (
    <Form id="sample" ref={formRef} onSubmit={onSubmit} error={error} nested={nested}>
      <FormField label="Name" required error={name ? null : 'Enter a name.'}>
        <Input value={name} onChange={(event) => setName(event.target.value)} />
      </FormField>
      {withPhone && (
        <FormField label="Phone" error={phone ? null : 'Enter a phone number.'}>
          <Input value={phone} onChange={(event) => setPhone(event.target.value)} />
        </FormField>
      )}
      <FormField label="Email" error={!email || email.includes('@') ? null : 'Enter an email address such as jo@example.com.'}>
        <Input value={email} onChange={(event) => setEmail(event.target.value)} />
      </FormField>
      {!nested && <FormActions id="sample-actions" mode="create" />}
    </Form>
  );
}

describe('When an error shows', () => {
  it('waits until the person leaves the field, and goes once the value is right', async () => {
    const user = userEvent.setup();
    render(<Sample />);
    expect(messages()).toEqual([]);

    await user.type(screen.getByRole('textbox', { name: 'Email' }), 'jo');
    expect(messages()).toEqual([]);
    await user.tab();
    await waitFor(() => expect(messages()).toEqual(['Enter an email address such as jo@example.com.']));

    await user.type(screen.getByRole('textbox', { name: 'Email' }), '@example.com');
    expect(messages()).toEqual([]);
    // Leaving a field says nothing about the others and draws no box.
    expect(box()).toBeNull();
  });

  it('does not take a move into the dropdown of a picker for leaving the field', async () => {
    const user = userEvent.setup();
    render(
      <Form onSubmit={vi.fn()}>
        <FormField label="Contact" error="Select a contact.">
          <ContactPicker id="contact" contacts={[]} value="" onValueChange={vi.fn()} />
        </FormField>
        <FormField label="Name"><Input value="" onChange={vi.fn()} /></FormField>
      </Form>,
    );
    await user.click(screen.getByRole('button', { name: /^Contact / }));
    await waitFor(() => expect(document.activeElement?.tagName).toBe('INPUT'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(messages()).toEqual([]);

    await user.keyboard('{Escape}');
    act(() => screen.getByRole('textbox', { name: 'Name' }).focus());
    await waitFor(() => expect(messages()).toEqual(['Select a contact.']));
  });

  it('keeps the page still while the mouse button is down', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Sample onSubmit={onSubmit} />);
    await user.click(screen.getByRole('textbox', { name: 'Name' }));

    await user.pointer({ keys: '[MouseLeft>]', target: save() });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(messages()).toEqual([]);

    await user.pointer({ keys: '[/MouseLeft]', target: save() });
    await waitFor(() => expect(messages()).toEqual(['Enter a name.']));
  });
});

describe('A failed save', () => {
  it('keeps the form from being saved, names each field and moves the focus to the first link', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Sample onSubmit={onSubmit} withPhone />);
    await user.type(screen.getByRole('textbox', { name: 'Email' }), 'jo');
    await user.click(save());

    expect(onSubmit).not.toHaveBeenCalled();
    expect(within(box()!).getByRole('alert')).toHaveTextContent('3 fields need attention');
    expect(links()).toEqual(['Name', 'Phone', 'Email']);
    expect(messages()).toHaveLength(3);
    expect(document.activeElement).toHaveTextContent('Name');

    await user.click(screen.getByRole('button', { name: 'Phone' }));
    expect(screen.getByRole('textbox', { name: 'Phone' })).toHaveFocus();
  });

  it('names only the fields on the form at that moment', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Sample withPhone />);
    await user.click(save());
    expect(links()).toEqual(['Name', 'Phone']);

    rerender(<Sample />);
    expect(links()).toEqual(['Name']);
    expect(box()).toHaveTextContent('1 field needs attention');

    // A field that comes later stands in its place on the page, not at the end.
    rerender(<Sample withPhone />);
    expect(links()).toEqual(['Name', 'Phone']);
  });

  it('drops a field that was put right, goes with the last one, and lets the save through', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Sample onSubmit={onSubmit} withPhone />);
    await user.click(save());
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Acme');
    expect(links()).toEqual(['Phone']);
    await user.type(screen.getByRole('textbox', { name: 'Phone' }), '1');
    expect(box()).toBeNull();

    // From here on a wrong value shows under its field again, without a box over a save nobody tried.
    await user.clear(screen.getByRole('textbox', { name: 'Name' }));
    expect(messages()).toEqual(['Enter a name.']);
    expect(box()).toBeNull();

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Acme');
    await user.click(save());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('leaves the person alone after a save the server refused, until the next save', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    const { rerender } = render(<Sample onSubmit={onSubmit} />);
    const name = screen.getByRole('textbox', { name: 'Name' });
    await user.type(name, 'Acme');
    await user.click(save());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    rerender(<Sample onSubmit={onSubmit} error="This name is taken." />);

    await user.clear(name);
    expect(links()).toEqual([]);
    expect(name).toHaveFocus();
    await user.type(name, 'Emerald');
    expect(name).toHaveValue('Emerald');

    // A required field that comes later says nothing before it was left.
    rerender(<Sample onSubmit={onSubmit} error="This name is taken." withPhone />);
    expect(links()).toEqual([]);
    expect(messages()).toEqual([]);
    expect(name).toHaveFocus();

    await user.click(save());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(links()).toEqual(['Phone']);
    expect(document.activeElement).toHaveTextContent('Phone');
  });

  it('shows an error that belongs to no field in the same place, without any attempt', () => {
    render(<Sample error="You cannot add clients." />);
    expect(within(box()!).getByRole('alert')).toHaveTextContent('You cannot add clients.');
    expect(links()).toEqual([]);
  });

  it('lets a button outside the form run the same check', async () => {
    const user = userEvent.setup();
    const onDraft = vi.fn();
    function WithDraft() {
      const ref = useRef<FormHandle>(null);
      return (
        <>
          <Sample formRef={ref} nested />
          <button onClick={() => { if (ref.current?.check()) onDraft(); }}>Save as draft</button>
        </>
      );
    }
    const { container } = render(<WithDraft />);
    expect(container.querySelector('form')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Save as draft' }));
    expect(onDraft).not.toHaveBeenCalled();
    expect(links()).toEqual(['Name']);

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Acme');
    await user.click(screen.getByRole('button', { name: 'Save as draft' }));
    expect(onDraft).toHaveBeenCalledTimes(1);
  });

  it('is counted again when the same save fails twice', async () => {
    const user = userEvent.setup();
    render(<Sample />);
    await user.click(save());
    await user.click(screen.getByRole('textbox', { name: 'Email' }));
    await user.click(save());
    expect(document.activeElement).toHaveTextContent('Name');
    expect(document.activeElement).toHaveAttribute('data-field-link');
  });
});

describe('Where the box stands', () => {
  it('stays at the top of the scroll area on a page', async () => {
    const user = userEvent.setup();
    render(<Sample />);
    await user.click(save());
    expect(box()).toHaveClass('sticky', 'top-[var(--ui-form-pin-top,0px)]');
    expect(box()!.closest('form')).not.toBeNull();
  });

  it.each([['on its own', false], ['inside another dialog', true]])('stands over the scrolling part of a dialog %s', async (_name, isNested) => {
    const user = userEvent.setup();
    const dialog = (
      <Dialog id="inner" isOpen onClose={vi.fn()} title="New client" footer={<FormActions id="client" mode="create" form="sample" />}>
        <Sample nested={false} />
      </Dialog>
    );
    render(isNested ? <Dialog id="outer" isOpen onClose={vi.fn()} title="Outer">{dialog}</Dialog> : dialog);
    await user.click(document.getElementById('client-save')!);

    const scrolls = document.getElementById('sample')!.closest('.overflow-y-auto')!;
    expect(scrolls).not.toContainElement(box());
    expect(box()!.compareDocumentPosition(scrolls) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(box()!.closest('[role="dialog"]')).toBe(scrolls.closest('[role="dialog"]'));
  });

  it('keeps the fields of a dialog opened from the form out of that form', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <Form onSubmit={onSubmit}>
        <FormField label="Name"><Input value="Acme" onChange={vi.fn()} /></FormField>
        <Dialog isOpen={false} onClose={vi.fn()} title="Closed">
          <FormField label="Other" error="Enter it."><Input value="" onChange={vi.fn()} /></FormField>
        </Dialog>
        <FormActions id="outer" mode="create" />
      </Form>,
    );
    await user.click(save());
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('does not send the submit on to the form that opened the dialog', async () => {
    const user = userEvent.setup();
    const onOuter = vi.fn((event: React.FormEvent) => event.preventDefault());
    const onInner = vi.fn();
    render(
      <form onSubmit={onOuter}>
        <Dialog id="inner" isOpen onClose={vi.fn()} title="New client">
          <Form onSubmit={onInner}><FormActions id="client" mode="create" /></Form>
        </Dialog>
      </form>,
    );
    await user.click(save());
    expect(onInner).toHaveBeenCalledTimes(1);
    expect(onOuter).not.toHaveBeenCalled();
  });
});
