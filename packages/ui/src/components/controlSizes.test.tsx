// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { cn } from '../lib/utils';
import { Button } from './Button';
import CustomSelect from './CustomSelect';
import { Dialog } from './Dialog';
import { Input } from './Input';
import { SettingsField, SettingsSection } from './SettingsSection';

afterEach(cleanup);

const heightOf = (element: HTMLElement) =>
  element.className.split(/\s+/).filter((name) => /^h-/.test(name));

describe('shared control sizes', () => {
  it('gives a button, a field and a dropdown of one size the same named height', () => {
    render(
      <>
        <Button id="b">Save</Button>
        <Input id="i" aria-label="field" />
        <CustomSelect id="s" value="a" options={[{ value: 'a', label: 'A' }]} onValueChange={() => {}} />
        <Button id="b-sm" size="sm">Save sm</Button>
        <Input id="i-sm" size="sm" aria-label="field sm" />
        <Button id="b-lg" size="lg">Save lg</Button>
        <Input id="i-lg" size="lg" aria-label="field lg" />
      </>,
    );

    for (const id of ['b', 'i', 's']) expect(heightOf(document.getElementById(id)!)).toEqual(['h-control']);
    for (const id of ['b-sm', 'i-sm']) expect(heightOf(document.getElementById(id)!)).toEqual(['h-control-sm']);
    for (const id of ['b-lg', 'i-lg']) expect(heightOf(document.getElementById(id)!)).toEqual(['h-control-lg']);
  });

  it('merges the named sizes like any other size', () => {
    expect(cn('h-control', 'h-8')).toBe('h-8');
    expect(cn('h-8', 'h-control')).toBe('h-control');
    expect(cn('px-control-x', 'px-2')).toBe('px-2');
    expect(cn('mb-6', 'mb-page-head')).toBe('mb-page-head');
    expect(cn('p-card', 'p-0')).toBe('p-0');
    expect(cn('h-control', 'text-sm')).toBe('h-control text-sm');
  });

  it('still lets a screen override a button height', () => {
    render(<Button id="b" className="h-8">Save</Button>);
    expect(heightOf(screen.getByRole('button', { name: 'Save' }))).toEqual(['h-8']);
  });
});

describe('sets of sizes', () => {
  it('opens a dialog in the comfortable set unless it asks for the compact one', () => {
    const { rerender } = render(<Dialog id="d" isOpen onClose={() => {}} title="T">body</Dialog>);
    expect(screen.getByRole('dialog').dataset.uiDensity).toBe('comfortable');
    rerender(<Dialog id="d" isOpen onClose={() => {}} title="T" density="compact">body</Dialog>);
    expect(screen.getByRole('dialog').dataset.uiDensity).toBe('compact');
  });
});

describe('SettingsSection', () => {
  it('folds its fields away under a heading button', () => {
    const { rerender } = render(
      <SettingsSection title="Numbering" collapse={{ id: 'toggle', collapsed: true, onToggle: () => {} }}>
        <SettingsField label="Prefix" htmlFor="prefix" help="Comes first"><input id="prefix" /></SettingsField>
      </SettingsSection>,
    );
    expect(document.getElementById('toggle')!.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('Prefix')).toBeNull();

    rerender(
      <SettingsSection title="Numbering" collapse={{ id: 'toggle', collapsed: false, onToggle: () => {} }}>
        <SettingsField label="Prefix" htmlFor="prefix" help="Comes first"><input id="prefix" /></SettingsField>
      </SettingsSection>,
    );
    expect(document.getElementById('toggle')!.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByLabelText('Prefix')).toBeTruthy();
    expect(screen.getByText('Comes first')).toBeTruthy();
  });
});
