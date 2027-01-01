/** @vitest-environment jsdom */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FormActions } from './FormActions';

// Read at runtime: a static import of server/ would add an Nx edge ui -> server (cycle).
const common = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../server/public/locales/en/common.json'), 'utf8'),
);

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      key.split('.').reduce<any>((node, part) => node?.[part], common) ?? key,
  }),
}));

const names = () => screen.getAllByRole('button').map((button) => button.textContent);
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

describe('FormActions', () => {
  afterEach(cleanup);

  it('reads "Save" for a new entry and "Save changes" for an existing one', () => {
    const { rerender } = render(<FormActions id="client" mode="create" onSave={vi.fn()} />);
    expect(names()).toEqual(['Save']);
    rerender(<FormActions id="client" mode="edit" onSave={vi.fn()} />);
    expect(names()).toEqual(['Save changes']);
  });

  it('puts other ways to finish at the far left, away from Cancel', () => {
    render(
      <FormActions id="client" mode="create" onCancel={vi.fn()} onSave={vi.fn()} extra={<button>Save and open</button>} />,
    );
    expect(names()).toEqual(['Save and open', 'Cancel', 'Save']);
    expect(button('Save and open').parentElement?.className).toContain('mr-auto');
    expect(button('Cancel').parentElement?.className).toContain('flex-wrap');
  });

  it('puts extra buttons first, then Cancel, then the primary button', () => {
    render(
      <FormActions id="client" mode="edit" onCancel={vi.fn()} onSave={vi.fn()}>
        <button>Delete</button>
      </FormActions>,
    );
    expect(names()).toEqual(['Delete', 'Cancel', 'Save changes']);
  });

  it('runs the handlers', () => {
    const onCancel = vi.fn();
    const onSave = vi.fn();
    render(<FormActions id="client" mode="create" onCancel={onCancel} onSave={onSave} />);
    fireEvent.click(button('Cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(button('Save'));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('shows the pending text and disables both buttons while saving', () => {
    render(<FormActions id="client" mode="edit" isSaving onCancel={vi.fn()} onSave={vi.fn()} />);
    expect(names()).toEqual(['Cancel', 'Saving…']);
    expect(button('Cancel').disabled).toBe(true);
    expect(button('Saving…').disabled).toBe(true);
  });

  it('disables only the primary button when the entry cannot be saved yet', () => {
    render(<FormActions id="client" mode="create" saveDisabled onCancel={vi.fn()} onSave={vi.fn()} />);
    expect(button('Cancel').disabled).toBe(false);
    expect(button('Save').disabled).toBe(true);
  });

  it('submits the surrounding form without onSave', () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <FormActions id="client" mode="create" onCancel={vi.fn()} />
      </form>,
    );
    fireEvent.click(button('Cancel'));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(button('Save'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('submits a form elsewhere on the page', () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <>
        <form id="client-form" onSubmit={onSubmit} />
        <FormActions id="client" mode="create" form="client-form" />
      </>,
    );
    fireEvent.click(button('Save'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('derives the button ids and lets a caller keep existing ones', () => {
    const { rerender } = render(<FormActions id="client" mode="create" onCancel={vi.fn()} />);
    expect(button('Cancel').id).toBe('client-cancel');
    expect(button('Save').id).toBe('client-save');
    rerender(
      <FormActions id="client" cancelId="old-cancel" saveId="old-save" mode="create" onCancel={vi.fn()} />,
    );
    expect(button('Cancel').id).toBe('old-cancel');
    expect(button('Save').id).toBe('old-save');
  });

  it('has one look: outlined Cancel, theme tokens only', () => {
    const { container } = render(<FormActions id="client" mode="edit" onCancel={vi.fn()} className="mt-4" />);
    expect(button('Cancel').className).toContain('border-[rgb(var(--color-border-400))]');
    expect(button('Save changes').className).toContain('bg-[rgb(var(--color-primary-500))]');
    expect((container.firstChild as HTMLElement).className).toBe('flex flex-wrap justify-end gap-2 mt-4');
    expect(container.innerHTML).not.toMatch(/\b(?:bg|text|border)-(?:gray|slate|blue|red|green|purple)-\d/);
  });
});
