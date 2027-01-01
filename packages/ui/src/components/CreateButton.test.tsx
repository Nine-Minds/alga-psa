/** @vitest-environment jsdom */

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateButton } from './CreateButton';

// jsdom has no layout: a button with its text is 120 wide, without it 36, and a row is as wide as `room`.
let room = 1000;
const observers = new Set<(entries: []) => void>();
const buttonsWidth = (row: Element) => [...row.querySelectorAll('button, a')]
  .reduce((sum, button) => sum + (button.hasAttribute('data-create-collapsed') ? 36 : 120), 0);

async function resize(width: number) {
  room = width;
  await act(async () => { observers.forEach((notify) => notify([])); });
}

describe('CreateButton', () => {
  beforeEach(() => {
    room = 1000;
    observers.clear();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly notify: (entries: []) => void) {}
      observe() { observers.add(this.notify); }
      unobserve() {}
      disconnect() { observers.delete(this.notify); }
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, room, 36));
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => room);
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
      return this.hasAttribute('data-action-row') ? buttonsWidth(this) : 0;
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('draws one plus in front of its text, which is its accessible name', () => {
    const onClick = vi.fn();
    const { container } = render(<CreateButton id="new-ticket" label="New ticket" onClick={onClick} />);
    const button = screen.getByRole('button', { name: 'New ticket' });
    expect(button.id).toBe('new-ticket');
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    expect(button.firstElementChild?.tagName).toBe('svg');
    expect(button.hasAttribute('data-create-collapsed')).toBe(false);
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('keeps the text while the row has room, and gives no tooltip then', async () => {
    render(<div data-action-row><CreateButton id="new-ticket" label="New ticket" /></div>);
    await resize(400);
    const button = screen.getByRole('button', { name: 'New ticket' });
    expect(button.hasAttribute('data-create-collapsed')).toBe(false);
    await userEvent.setup().hover(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('collapses to the plus with a tooltip and the same name, and expands again', async () => {
    const user = userEvent.setup();
    render(<div data-action-row><CreateButton id="new-ticket" label="New ticket" /></div>);
    await resize(100);
    const button = screen.getByRole('button', { name: 'New ticket' });
    expect(button.hasAttribute('data-create-collapsed')).toBe(true);
    await user.hover(button);
    expect((await screen.findByRole('tooltip')).textContent).toBe('New ticket');
    await user.unhover(button);

    await resize(400);
    expect(button.hasAttribute('data-create-collapsed')).toBe(false);
  });

  it('shows the tooltip of a collapsed button on keyboard focus', async () => {
    render(<CreateButton id="new-ticket" label="New ticket" collapse="always" />);
    await userEvent.setup().tab();
    expect((await screen.findByRole('tooltip')).textContent).toBe('New ticket');
  });

  it('is always the plus alone with collapse="always"', async () => {
    render(<div data-action-row><CreateButton id="add-task" label="Add task" collapse="always" /></div>);
    await resize(1000);
    expect(screen.getByRole('button', { name: 'Add task' }).hasAttribute('data-create-collapsed')).toBe(true);
  });

  it('collapses all create buttons of a row together, and those of another row on their own', async () => {
    render(
      <>
        <div data-action-row>
          <CreateButton id="add-phase" label="Add phase" />
          <CreateButton id="add-task" label="Add task" />
        </div>
        <div data-action-row><CreateButton id="new-project" label="New project" /></div>
      </>,
    );
    await resize(200); // room for one button with its text, not for two
    const collapsed = () => screen.getAllByRole('button').map((button) => button.hasAttribute('data-create-collapsed'));
    expect(collapsed()).toEqual([true, true, false]);
    await resize(240);
    expect(collapsed()).toEqual([false, false, false]);
  });

  describe('in a row nobody marked', () => {
    // The card is as wide as `room`; what stands in it starts at its left edge.
    const layOut = (widthOf: (element: Element) => number) => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return new DOMRect(0, 0, widthOf(this), 36);
      });
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
        return widthOf(this);
      });
    };
    const buttonWidth = (button: Element) => (button.hasAttribute('data-create-collapsed') ? 36 : 120);
    const isCollapsed = () => screen.getByRole('button', { name: 'New board' }).hasAttribute('data-create-collapsed');

    it('collapses where the row grows with the button past the card around it', async () => {
      layOut((element) => (element.querySelector('h3') || element.tagName === 'H3' ? room : buttonWidth(screen.getByRole('button'))));
      render(<div><h3>No boards yet</h3><div><CreateButton id="new-board" label="New board" /></div></div>);
      await resize(110);
      expect(isCollapsed()).toBe(true);
      await resize(200);
      expect(isCollapsed()).toBe(false);
    });

    it('collapses beside a neighbour that is too wide on its own', async () => {
      layOut((element) => (element.id === 'new-board' ? buttonWidth(element) : element.id === 'import' ? 170 : room));
      vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
        return this.id === 'row' ? Math.max(room, 170) : 0;
      });
      render(
        <div id="row" style={{ display: 'flex', flexWrap: 'wrap' }}>
          <CreateButton id="new-board" label="New board" />
          <button id="import" type="button">Import standard boards</button>
        </div>,
      );
      await resize(80);
      expect(isCollapsed()).toBe(true);
      await resize(140); // the neighbour still sticks out, but the text has room
      expect(isCollapsed()).toBe(false);
    });

    it('keeps its text in a sideways scroller, however wide the content is', async () => {
      layOut((element) => (element.id === 'scroller' ? room : element.id === 'new-board' ? buttonWidth(element) : 900));
      render(
        <div id="scroller" style={{ overflowX: 'auto' }}>
          <div><CreateButton id="new-board" label="New board" /></div>
        </div>,
      );
      await resize(80);
      expect(isCollapsed()).toBe(false);
    });
  });

  it('is a link with an href', () => {
    render(<CreateButton id="new-template" label="New template" href="/msp/tickets/templates/new" />);
    const link = screen.getByRole('link', { name: 'New template' });
    expect(link.getAttribute('href')).toBe('/msp/tickets/templates/new');
    expect(link.id).toBe('new-template');
    expect(link.querySelectorAll('svg')).toHaveLength(1);
  });

  it('is disabled while busy and keeps its name', () => {
    render(<CreateButton id="add-comment" label="Add comment" busy />);
    expect((screen.getByRole('button', { name: /Add comment/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    [undefined, 'white'],
    ['outline', ''],
  ] as const)('spins in a colour that shows on the fill of variant %s', (variant, colour) => {
    render(<CreateButton id="add-comment" label="Add comment" variant={variant} busy />);
    expect(screen.getByRole('status').style.borderTopColor).toBe(colour);
  });
});
