// @vitest-environment jsdom
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITag } from '@alga-psa/types';
import { TagList } from './TagList';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));

vi.mock('../../lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));

const tag: ITag = {
  tag_id: 'mapping-1', tenant: 'tenant-1', tag_text: 'Waiting on vendor approval', tagged_id: 'task-1', tagged_type: 'project_task',
};

const renderTags = (props: Partial<React.ComponentProps<typeof TagList>> = {}) =>
  render(<TagList tags={[tag]} onRemoveTag={vi.fn()} onTagUpdate={vi.fn()} {...props} />);

/** jsdom has no layout: give every element the same content and visible width. */
function stubWidths(scrollWidth: number, clientWidth: number) {
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(scrollWidth);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(clientWidth);
}

function hover(element: HTMLElement) {
  fireEvent.pointerMove(element);
  act(() => { vi.advanceTimersByTime(1000); });
}

describe('TagList tooltips', () => {
  beforeAll(() => {
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as typeof ResizeObserver;
    // jsdom reports the layout widths on Element; define them where the stubs spy.
    for (const name of ['scrollWidth', 'clientWidth']) {
      Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => 0 });
    }
  });

  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('names its controls without native title attributes', () => {
    const { container } = renderTags();
    expect(container.querySelectorAll('[title]')).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: 'Edit tag' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Remove tag' })).toHaveLength(1);
  });

  it('renders neither control when read-only', () => {
    renderTags({ readOnly: true });
    expect(screen.getByText(tag.tag_text)).toBeTruthy();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('shows the full name when the chip cuts it off', () => {
    stubWidths(200, 80);
    renderTags();
    hover(screen.getByText(tag.tag_text));
    expect(screen.getByRole('tooltip').textContent).toBe(tag.tag_text);
  });

  it('shows nothing for a name that fits', () => {
    stubWidths(80, 80);
    renderTags();
    hover(screen.getByText(tag.tag_text));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it.each(['Edit tag', 'Remove tag'])('describes the "%s" control on hover', (name) => {
    renderTags();
    hover(screen.getByRole('button', { name }));
    expect(screen.getByRole('tooltip').textContent).toBe(name);
  });

  it('leaves no tooltip behind when the edit dialog hands focus back', async () => {
    renderTags();
    const edit = screen.getByRole('button', { name: 'Edit tag' });
    edit.focus();
    fireEvent.click(edit);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(document.activeElement).toBe(edit));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('opens no tooltip when focus returns to the remove control', () => {
    renderTags();
    act(() => screen.getByRole('button', { name: 'Remove tag' }).focus());
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
