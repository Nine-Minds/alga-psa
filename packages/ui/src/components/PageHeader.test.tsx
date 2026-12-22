// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { PageHeader } from './PageHeader';

afterEach(cleanup);

const follows = (first: Element, second: Element) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('PageHeader', () => {
  it('renders back, title, badges, subtitle and actions in reading order', () => {
    render(
      <PageHeader
        back={<button>Back to Licenses</button>}
        title="Office suite"
        badges={<span data-testid="badge">Active</span>}
        subtitle="Contoso"
        actions={<button>Edit</button>}
      />,
    );
    const heading = screen.getByRole('heading', { level: 1, name: 'Office suite' });
    expect(screen.getAllByRole('heading')).toHaveLength(1);

    const order = [
      screen.getByRole('button', { name: 'Back to Licenses' }),
      heading,
      screen.getByTestId('badge'),
      screen.getByText('Contoso'),
      screen.getByRole('button', { name: 'Edit' }),
    ];
    order.slice(1).forEach((element, index) => expect(follows(order[index], element)).toBe(true));
  });

  it('puts the back control first in the title row, never on a row of its own', () => {
    const { container } = render(
      <PageHeader back={<button>Back</button>} title="Office suite" subtitle="Contoso" actions={<button>Edit</button>} />,
    );
    const row = container.querySelector('[data-page-header]')!.children;
    expect(row).toHaveLength(1);
    const back = screen.getByRole('button', { name: 'Back' });
    // The title block sits beside the back control and holds the subtitle too.
    expect(back.nextElementSibling).toContainElement(screen.getByRole('heading', { level: 1 }));
    expect(back.nextElementSibling).toContainElement(screen.getByText('Contoso'));
    expect(back.parentElement).toHaveClass('flex', 'items-start');
    // The actions wrap as a group, so they cannot separate the arrow from the title.
    expect(back.parentElement).not.toContainElement(screen.getByRole('button', { name: 'Edit' }));
  });

  it('keeps badges out of the heading', () => {
    render(<PageHeader title="Office suite" badges={<span data-testid="badge">Active</span>} />);
    expect(screen.getByRole('heading', { level: 1 })).not.toContainElement(screen.getByTestId('badge'));
  });

  it('renders only the title when nothing else is passed', () => {
    const { container } = render(<PageHeader title="Tickets" back={false} subtitle={false} actions={null} />);
    expect(container.querySelector('p')).toBeNull();
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelector('[data-page-header]')).toHaveTextContent(/^Tickets$/);
  });

  it('passes ids and spacing through', () => {
    const { container } = render(<PageHeader title="Tickets" id="page" titleId="page-title" className="mb-6" />);
    expect(container.querySelector('#page')).toHaveClass('mb-6');
    expect(screen.getByRole('heading', { level: 1 })).toHaveAttribute('id', 'page-title');
  });

  it('is not painted as the app top bar in dark theme', () => {
    const { container } = render(
      <div className="dark">
        {/* The element rule of server/src/app/globals.css, with a literal colour. */}
        <style>{'.dark header { background-color: rgb(8, 47, 73) !important; }'}</style>
        <PageHeader title="Tickets" back={<button>Back</button>} subtitle="All open" actions={<button>Add</button>} />
      </div>,
    );
    const root = container.querySelector('[data-page-header]')!;
    [root, ...root.querySelectorAll('div, p, h1')].forEach((element) => {
      expect(getComputedStyle(element).backgroundColor).not.toBe('rgb(8, 47, 73)');
    });
  });

  it('uses theme tokens rather than palette classes', () => {
    const source = readFileSync(resolve(__dirname, 'PageHeader.tsx'), 'utf8');
    expect(source).not.toMatch(/\b(?:text|bg|border)-(?:gray|slate|zinc|neutral)-\d/);
  });
});
