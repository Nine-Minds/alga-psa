/** @vitest-environment jsdom */

import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { FormRow, FormSection } from './FormSection';
import { SettingsSection } from './SettingsSection';

afterEach(cleanup);

describe('FormSection', () => {
  it('names the section, says what it is for and holds its fields', () => {
    render(<FormSection title="Renewal" description="What happens at the end."><p>Fields</p></FormSection>);
    expect(screen.getByRole('heading', { level: 3, name: 'Renewal' })).toBeInTheDocument();
    expect(screen.getByText('What happens at the end.')).toBeInTheDocument();
    expect(screen.getByText('Fields').parentElement).toHaveClass('space-y-field');
  });

  it('stands in the same columns as a settings section, by its own width', () => {
    const columns = (container: HTMLElement) => container.querySelector('[class*="@[900px]:grid-cols"]')!.className;
    const form = render(<FormSection title="Renewal" description="What happens."><p>Fields</p></FormSection>);
    const settings = render(<SettingsSection title="Renewal" description="What happens."><p>Fields</p></SettingsSection>);
    expect(columns(form.container)).toBe(columns(settings.container));
    expect(form.container.querySelector('section')).toHaveClass('@container');
  });

  it('draws a line above every section but the first', () => {
    const { container } = render(<FormSection title="A" description="B"><p /></FormSection>);
    expect(container.querySelector('section')).toHaveClass('border-t', 'first:border-t-0');
  });
});

describe('FormRow', () => {
  it('puts two fields beside each other, or three, and under each other in a narrow window', () => {
    const { container, rerender } = render(<FormRow><p /><p /></FormRow>);
    expect(container.firstChild).toHaveClass('grid-cols-1', 'sm:grid-cols-2', 'gap-field');
    rerender(<FormRow columns={3}><p /><p /><p /></FormRow>);
    expect(container.firstChild).toHaveClass('grid-cols-1', 'sm:grid-cols-3');
  });
});
