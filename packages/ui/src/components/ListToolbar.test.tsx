// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ListFilterChips, ListPageHeading, type ListFilterChip } from './ListToolbar';

afterEach(cleanup);

describe('ListFilterChips remove label', () => {
  it('uses exactly the supplied translated removeLabel as the remove button name', () => {
    const onRemove = vi.fn();
    render(
      <ListFilterChips
        chips={[{ key: 'status', label: 'Open', onRemove, removeId: 'chip-remove-status', removeLabel: 'Filter entfernen: Open' }]}
      />,
    );
    const button = screen.getByRole('button', { name: 'Filter entfernen: Open' });
    expect(button).toHaveAttribute('aria-label', 'Filter entfernen: Open');
    fireEvent.click(button);
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('gives the full label on hover, because a long label is cut off', () => {
    const label = 'Contact group = Approvers · A client with a long name';
    render(<ListFilterChips chips={[{ key: 'group', label, onRemove: vi.fn(), removeLabel: 'Remove' }]} />);
    expect(screen.getByText(label)).toHaveAttribute('title', label);
  });

  it('renders no English literal of its own for the remove control', () => {
    const source = readFileSync(resolve(__dirname, 'ListToolbar.tsx'), 'utf8');
    expect(source).not.toMatch(/aria-label=["'`]Remove/);
    expect(source).toContain('aria-label={chip.removeLabel}');
  });

  it('requires removeLabel at the type level', () => {
    // @ts-expect-error removeLabel is required: the toolbar owns no strings
    const incomplete: ListFilterChip = { key: 'k', label: 'L', onRemove: () => undefined };
    expect(incomplete.key).toBe('k');
  });
});

describe('ListPageHeading', () => {
  it('is a PageHeader with the list spacing', () => {
    const { container } = render(<ListPageHeading title="Tickets" subtitle="All boards" actions={<button>Add</button>} />);
    expect(container.querySelector('[data-page-header]')).toHaveClass('mb-page-head');
    expect(screen.getByRole('heading', { level: 1, name: 'Tickets' })).toBeInTheDocument();
    expect(screen.getByText('All boards')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
  });
});
