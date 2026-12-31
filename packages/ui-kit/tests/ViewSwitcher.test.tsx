// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewSwitcher } from '../src/components/ViewSwitcher';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const OPTION_WIDTH = 80;
let space = 0;
let observers: { targets: Set<Element>; callback: () => void }[] = [];

/** The line an option stands on, as the browser's `flex-wrap` places it in `space` pixels. */
function lineOf(option: HTMLElement) {
  const group = option.parentElement!;
  const index = Array.from(group.querySelectorAll('button')).indexOf(option as HTMLButtonElement);
  if (group.style.getPropertyValue('--alga-view-switcher-basis') === '100%') return index;
  return Math.floor(index / Math.max(1, Math.floor(space / OPTION_WIDTH)));
}

function resizeTo(width: number) {
  space = width;
  for (const { targets, callback } of [...observers]) if (targets.size > 0) callback();
}

const lines = () => screen.getAllByRole('button').map(lineOf);
const layout = () => screen.getByRole('group').dataset.layout;
const optionsOf = (count: number) => Array.from({ length: count }, (_, i) => ({ value: `v${i}`, label: `View ${i}` }));

beforeEach(() => {
  observers = [];
  vi.stubGlobal('ResizeObserver', class {
    targets = new Set<Element>();
    constructor(public callback: () => void) { observers.push(this); }
    observe(target: Element) { this.targets.add(target); }
    disconnect() { this.targets.clear(); }
  });
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
    return this.tagName === 'BUTTON' ? lineOf(this) * 28 : 0;
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('extension view switcher layout', () => {
  for (const count of [2, 3, 4]) {
    it(`has one row or one stack of ${count} options, never a mix`, () => {
      const row = Array(count).fill(0);
      const stack = row.map((_, index) => index);
      const full = count * OPTION_WIDTH;
      space = full;
      render(<ViewSwitcher currentView="v0" onChange={() => {}} options={optionsOf(count)} />);
      expect([layout(), lines()]).toEqual(['row', row]);

      for (let width = full - 1; width >= OPTION_WIDTH; width -= 13) {
        resizeTo(width);
        expect([layout(), lines()]).toEqual(['stack', stack]);
      }
      resizeTo(full - 1);
      expect(layout()).toBe('stack');
      resizeTo(full);
      expect([layout(), lines()]).toEqual(['row', row]);
    });
  }

  it('stacks on the first render in a narrow place, and measures again when its options change', () => {
    space = 2 * OPTION_WIDTH;
    const { rerender } = render(<ViewSwitcher currentView="v0" onChange={() => {}} options={optionsOf(3)} />);
    expect(layout()).toBe('stack');
    rerender(<ViewSwitcher currentView="v0" onChange={() => {}} options={optionsOf(2)} />);
    expect(layout()).toBe('row');
  });

  it('keeps the pressed option, whole labels and its own height in a stack', () => {
    space = OPTION_WIDTH;
    render(<ViewSwitcher currentView="v1" onChange={() => {}} options={optionsOf(3)} />);
    expect(layout()).toBe('stack');
    expect(screen.getByRole('button', { pressed: true }).textContent).toBe('View 1');
    expect(screen.getAllByRole('button').map((option) => option.textContent)).toEqual(['View 0', 'View 1', 'View 2']);
    expect(screen.getByRole('group').style.height).toBe('');
  });

  it('stops watching when it leaves the page, and renders without ResizeObserver', () => {
    space = 3 * OPTION_WIDTH;
    const { unmount } = render(<ViewSwitcher currentView="v0" onChange={() => {}} options={optionsOf(3)} />);
    expect(observers.some(({ targets }) => targets.size > 0)).toBe(true);
    unmount();
    expect(observers.every(({ targets }) => targets.size === 0)).toBe(true);

    vi.stubGlobal('ResizeObserver', undefined);
    render(<ViewSwitcher currentView="v0" onChange={() => {}} options={optionsOf(3)} />);
    expect(layout()).toBe('row');
  });
});
