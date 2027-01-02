// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { cn } from '../lib/utils';
import { Button } from './Button';
import CustomSelect from './CustomSelect';
import { Input } from './Input';
import { SettingsField, SettingsSection } from './SettingsSection';
import ViewSwitcher from './ViewSwitcher';

afterEach(cleanup);

/** The named height: fixed on a field, a minimum on a button, whose label may wrap. */
const heightOf = (element: HTMLElement) =>
  element.className
    .split(/\s+/)
    .filter((name) => /^(min-)?h-/.test(name) && name !== 'h-fit')
    .map((name) => name.replace(/^min-/, ''));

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
    expect(cn('min-w-8', 'min-w-control')).toBe('min-w-control');
  });

  it('still lets a screen override a button height', () => {
    render(<Button id="b" className="h-8">Save</Button>);
    expect(heightOf(screen.getByRole('button', { name: 'Save' }))).toEqual(['h-8']);
  });

  it('lets every button with a label grow when the label wraps', () => {
    for (const [size, name] of [['default', 'control'], ['sm', 'control-sm'], ['xs', 'control-xs'], ['lg', 'control-lg']] as const) {
      render(<Button id={`grow-${size}`} size={size}>Save</Button>);
      const classes = document.getElementById(`grow-${size}`)!.className.split(/\s+/);
      expect(classes).toEqual(expect.arrayContaining(['h-fit', `min-h-${name}`]));
    }
  });

  it('gives an icon button, a link in a sentence and a row button their named shapes', () => {
    const padding = (id: string) =>
      document.getElementById(id)!.className.split(/\s+/).filter((name) => /^(p[xy]?|min-h|h|w|gap)-/.test(name)).sort();
    render(
      <>
        <Button id="icon" size="icon">x</Button>
        <Button id="icon-xs" size="icon-xs">x</Button>
        <Button id="icon-bare" size="icon-bare">x</Button>
        <Button id="inline" size="inline">more</Button>
        <Button id="row" size="row">A row</Button>
      </>,
    );
    expect(padding('icon')).toEqual(['gap-toolbar', 'h-control', 'p-0', 'w-control']);
    expect(padding('icon-xs')).toEqual(['gap-toolbar', 'h-control-xs', 'p-0', 'w-control-xs']);
    expect(padding('icon-bare')).toEqual(['gap-toolbar', 'h-4', 'p-0', 'w-4']);
    expect(padding('inline')).toEqual(['gap-toolbar', 'h-auto', 'min-h-0', 'p-0']);
    expect(padding('row')).toEqual(['gap-toolbar', 'h-fit', 'px-tile-x', 'py-list-row', 'w-full']);
  });

  it('keeps room for what stands at the right end of a field, and nothing without it', () => {
    render(
      <>
        <Input id="plain" aria-label="plain" />
        <Input id="secret" aria-label="secret" trailingAdornment={<button type="button">Show</button>} />
      </>,
    );
    expect(document.getElementById('plain')!.className).not.toContain('pr-');
    expect(document.getElementById('secret')!.className.split(/\s+/)).toContain('pr-10');
    expect(screen.getByRole('button', { name: 'Show' }).closest('[aria-hidden]')).toBeNull();
  });

  it('lets a button at the right end of a field take clicks over the height of the field', () => {
    render(<Input id="secret" aria-label="secret" trailingAdornment={<Button id="show" size="icon-bare">Show</Button>} />);
    expect(screen.getByRole('button', { name: 'Show' }).parentElement!.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['inset-y-0', '[&>button]:static', '[&>button]:before:inset-y-0']),
    );
  });

  it('gives a view switch one look at every size, and size only the height', () => {
    const options = [{ value: 'grid', label: 'Grid' }, { value: 'list', label: 'List' }];
    const lookAt = (size: 'default' | 'sm') => {
      const { unmount } = render(<ViewSwitcher size={size} currentView="grid" onChange={() => {}} options={options} />);
      const classesOf = (element: HTMLElement) => element.className.split(/\s+/);
      const looks = (name: string) =>
        classesOf(screen.getByRole('button', { name })).filter((c) => /(^|:)(bg-|text-\[|border)/.test(c)).sort();
      const result = {
        pressed: screen.getByRole('button', { pressed: true }).textContent,
        chosen: looks('Grid'),
        other: looks('List'),
        group: classesOf(screen.getByRole('group')),
      };
      unmount();
      return result;
    };
    const normal = lookAt('default');
    const compact = lookAt('sm');

    expect(normal.pressed).toBe('Grid');
    expect(normal.chosen).toEqual(expect.arrayContaining([
      'bg-[rgb(var(--color-primary-500)/0.18)]',
      'dark:bg-[rgb(var(--color-primary-500)/0.30)]',
    ]));
    expect(normal.chosen).not.toContain('bg-[rgb(var(--color-primary-500))]');
    expect(normal.other.filter((c) => c.startsWith('bg-'))).toEqual([]);
    expect(normal.other).not.toContain('border');
    expect(compact.chosen).toEqual(normal.chosen);
    expect(compact.other).toEqual(normal.other);
    expect(normal.group).toContain('min-h-control');
    expect(compact.group).toContain('min-h-control-xs');
  });

  it('drops the minimum when a caller sets a height or a minimum', () => {
    expect(cn('h-fit min-h-control', 'h-6')).toBe('h-6');
    expect(cn('h-fit min-h-control', 'size-6')).toBe('size-6');
    expect(cn('h-fit min-h-control', 'min-h-[44px]')).toBe('h-fit min-h-[44px]');
    expect(cn('h-fit min-h-control', 'h-auto min-h-control')).toBe('h-auto min-h-control');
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
