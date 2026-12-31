// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ListFilterChips,
  ListFilterRow,
  ListPage,
  ListPageActions,
  ListPageHeading,
  ListToolbarSelectAll,
  ListToolbarSurface,
  type ListFilterChip,
} from './ListToolbar';
import { PageHeaderActions, PageHeaderActionsOutlet, PageHeaderActionsScope } from './PageHeaderActions';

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

  it('puts a live summary beside the title, not in a line of its own', () => {
    render(<ListPageHeading title="Kits" summary="12 kits" />);
    const title = screen.getByRole('heading', { level: 1, name: 'Kits' });
    expect(title.parentElement).toContainElement(screen.getByText('12 kits'));
  });
});

describe('ListPage', () => {
  it('ends with the page edge, unless the layout gives it', () => {
    const { container, rerender } = render(<ListPage />);
    expect(container.firstChild).toHaveClass('pb-page-edge');
    rerender(<ListPage edge="shell" />);
    expect(container.firstChild).not.toHaveClass('pb-page-edge');
  });
});

describe('ListPageActions', () => {
  it('puts a destructive action first in the row and last in the menu', async () => {
    render(
      <ListPageActions
        id="client"
        secondary={[{ id: 'merge', label: 'Merge', onSelect: vi.fn() }, { id: 'delete', label: 'Delete', onSelect: vi.fn(), destructive: true }]}
        primary={<button>Edit details</button>}
      />,
    );
    expect(screen.getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'))).toEqual([
      'Delete', 'Merge', 'More actions', 'Edit details',
    ]);
    fireEvent.keyDown(screen.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual(['Merge', 'Delete']);
  });

  it('keeps the primary button last and offers the secondary ones in a menu for a narrow row', () => {
    const onSelect = vi.fn();
    render(
      <ListPageActions
        id="projects"
        controls={<button>Share</button>}
        secondary={[{ id: 'import', label: 'Import', onSelect }]}
        primary={<button>New project</button>}
      />,
    );
    expect(screen.getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'))).toEqual([
      'Share', 'Import', 'More actions', 'New project',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(document.getElementById('import')!.parentElement).toHaveClass('hidden', '@3xl:contents');
    expect(document.getElementById('projects-more')!.parentElement).toHaveClass('@3xl:hidden');
  });

  it('folds more than four secondary buttons earlier, so the name keeps its line', () => {
    const secondary = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: id, onSelect: vi.fn() }));
    render(<ListPageActions id="project" secondary={secondary} />);
    expect(document.getElementById('a')!.parentElement).toHaveClass('hidden', '@7xl:contents');
    expect(document.getElementById('project-more')!.parentElement).toHaveClass('@7xl:hidden');
  });

  it('keeps a create action out of the menu, beside the primary button', () => {
    const onSelect = vi.fn();
    render(
      <ListPageActions
        id="projects"
        secondary={[
          { id: 'from-template', label: 'New from template', create: true, onSelect },
          { id: 'export', label: 'Export', onSelect: vi.fn() },
        ]}
        primary={<button>New project</button>}
      />,
    );
    expect(screen.getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'))).toEqual([
      'Export', 'More actions', 'New from template', 'New project',
    ]);
    const create = screen.getByRole('button', { name: 'New from template' });
    expect(create.closest('.hidden')).toBeNull();
    expect(create.querySelector('svg')).not.toBeNull();
    fireEvent.click(create);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('has no menu when every secondary button starts something new', () => {
    render(<ListPageActions id="rma" secondary={[{ id: 'claim', label: 'New warranty claim', create: true, onSelect: vi.fn() }]} />);
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
  });

  it('has no menu without secondary buttons', () => {
    render(<ListPageActions id="clients" primary={<button>New client</button>} />);
    expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
  });
});

describe('list toolbar', () => {
  it('uses the standard step when a page passes no density', () => {
    const { container } = render(<ListToolbarSurface><ListFilterRow>filters</ListFilterRow></ListToolbarSurface>);
    expect(container.firstChild).toHaveClass('px-list-x', 'py-list-y', 'pb-head');
    expect(screen.getByText('filters')).toHaveClass('gap-toolbar');
  });

  it('names select-all and shows how many are selected', () => {
    const onChange = vi.fn();
    render(<ListToolbarSelectAll id="all" checked={false} onChange={onChange} summary="3 selected" />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(screen.getByText('3 selected')).toBeInTheDocument();
  });
});

describe('PageHeaderActions', () => {
  it('shows the buttons of a tab in the heading of the page', () => {
    render(
      <PageHeaderActionsScope>
        <ListPageHeading title="Quotes" actions={<PageHeaderActionsOutlet />} />
        <section><PageHeaderActions><button>New quote</button></PageHeaderActions></section>
      </PageHeaderActionsScope>,
    );
    expect(document.querySelector('[data-page-header]')).toContainElement(screen.getByRole('button', { name: 'New quote' }));
    expect(document.querySelector('section')).toBeEmptyDOMElement();
  });

  it('shows them where they stand when there is no such page around', () => {
    render(<PageHeaderActions><button>New quote</button></PageHeaderActions>);
    expect(screen.getByRole('button', { name: 'New quote' })).toBeInTheDocument();
  });
});
