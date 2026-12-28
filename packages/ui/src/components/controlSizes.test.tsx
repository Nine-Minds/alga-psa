// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

describe('view switch layout', () => {
  const OPTION_WIDTH = 80;
  let space = 0;
  let observers: { targets: Set<Element>; callback: () => void }[] = [];

  /** The line an option stands on, as the browser's `flex-wrap` places it in `space` pixels. */
  function lineOf(option: HTMLElement) {
    const index = Array.from(option.parentElement!.querySelectorAll('button')).indexOf(option as HTMLButtonElement);
    if (option.parentElement!.hasAttribute('data-stacked')) return index;
    return Math.floor(index / Math.max(1, Math.floor(space / OPTION_WIDTH)));
  }

  /** A stack keeps its own width, so a new width of its place reaches only what stands around it. */
  function resizeTo(width: number) {
    space = width;
    const group = screen.getByRole('group');
    const stacked = group.hasAttribute('data-stacked');
    for (const { targets, callback } of [...observers]) {
      if (Array.from(targets).some((target) => !stacked || !group.contains(target))) callback();
    }
  }

  const lines = () => screen.getAllByRole('button').map(lineOf);
  const optionsOf = (count: number) => Array.from({ length: count }, (_, i) => ({ value: `v${i}`, label: `View ${i}` }));

  beforeEach(() => {
    observers = [];
    vi.stubGlobal('ResizeObserver', class {
      targets = new Set<Element>();
      constructor(public callback: () => void) { observers.push(this); }
      observe(target: Element) { this.targets.add(target); }
      disconnect() { this.targets.clear(); }
    });
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run(); return 0; });
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
      return this.tagName === 'BUTTON' ? lineOf(this) * 28 : 0;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  for (const size of ['default', 'sm'] as const) {
    for (const count of [2, 3, 4]) {
      it(`has one row or one stack of ${count} options, never a mix (${size})`, () => {
        const row = Array(count).fill(0);
        const stack = row.map((_, index) => index);
        const full = count * OPTION_WIDTH;
        space = full;
        render(<ViewSwitcher size={size} currentView="v0" onChange={() => {}} options={optionsOf(count)} />);
        expect(lines()).toEqual(row);

        for (let width = full - 1; width >= OPTION_WIDTH; width -= 13) {
          resizeTo(width);
          expect(lines()).toEqual(stack);
        }
        resizeTo(full - 1);
        expect(lines()).toEqual(stack);
        resizeTo(full);
        expect(lines()).toEqual(row);
      });
    }
  }

  it('stacks on the first render in a narrow place, and measures again when its options change', () => {
    space = 2 * OPTION_WIDTH;
    const { rerender } = render(<ViewSwitcher currentView="v0" onChange={() => {}} options={optionsOf(3)} />);
    expect(lines()).toEqual([0, 1, 2]);
    rerender(<ViewSwitcher currentView="v0" onChange={() => {}} options={optionsOf(2)} />);
    expect(lines()).toEqual([0, 0]);
  });

  it('stops watching when it leaves the page', () => {
    space = OPTION_WIDTH;
    const { unmount } = render(<ViewSwitcher currentView="v0" onChange={() => {}} options={optionsOf(3)} />);
    expect(observers.some(({ targets }) => targets.size > 0)).toBe(true);
    unmount();
    expect(observers.every(({ targets }) => targets.size === 0)).toBe(true);
  });

  it('keeps labels whole, and gives stacked options one width', () => {
    render(<ViewSwitcher currentView="v0" onChange={() => {}} options={optionsOf(2)} />);
    const group = screen.getByRole('group').className.split(/\s+/);
    expect(group).toEqual(expect.arrayContaining(['min-h-control', 'min-w-min', 'max-w-full', 'data-[stacked]:w-min']));
    const option = screen.getByRole('button', { name: 'View 0' });
    expect(option.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['whitespace-nowrap', 'group-data-[stacked]/switcher:basis-full']),
    );
    expect(heightOf(option)).toEqual(['h-auto']);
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
