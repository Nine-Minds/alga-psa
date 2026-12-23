// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Breadcrumbs, type BreadcrumbItem } from './Breadcrumbs';

afterEach(cleanup);

const home: BreadcrumbItem = { label: 'Home', href: '/', icon: <svg data-testid="home-icon" />, iconOnly: true };
const group: BreadcrumbItem = { label: 'Tickets', href: '/msp/tickets' };

const linkTargets = () => screen.getAllByRole('link').map((link) => link.getAttribute('href'));

describe('Breadcrumbs', () => {
  it('links every crumb except the current page', () => {
    render(<Breadcrumbs items={[home, group, { label: 'All tickets' }]} />);
    expect(linkTargets()).toEqual(['/', '/msp/tickets']);
    expect(screen.getByText('All tickets')).toHaveAttribute('aria-current', 'page');
    expect(within(screen.getByRole('navigation')).getAllByRole('listitem')).toHaveLength(3);
  });

  it('links the last crumb when it leads somewhere else', () => {
    const { container } = render(<Breadcrumbs items={[home, group, { label: 'All tickets', href: '/msp/tickets' }]} />);
    expect(screen.getByRole('link', { name: 'All tickets' })).toHaveAttribute('href', '/msp/tickets');
    expect(container.querySelector('[aria-current]')).toBeNull();
  });

  it('gives an icon-only crumb its label as accessible name', () => {
    render(<Breadcrumbs items={[home, { label: 'Clients' }]} />);
    expect(screen.getByRole('link', { name: 'Home' })).toContainElement(screen.getByTestId('home-icon'));
  });

  it('keeps the full text of the last crumb, which may be cut off', () => {
    render(<Breadcrumbs items={[home, { label: 'A very long record name' }]} />);
    expect(screen.getByTitle('A very long record name')).toHaveClass('truncate');
  });

  it('gives the last crumb the room when the trail is narrow', () => {
    render(<Breadcrumbs items={[home, { label: 'Tickets' }, { label: 'All tickets', href: '/msp/tickets' }, { label: '#TIC001047' }]} />);
    const [homeCrumb, tickets, allTickets, record] = screen.getAllByRole('listitem');
    // Container widths, not screen widths: the group goes first, then home and the list, never the record.
    expect(tickets).toHaveClass('hidden', '@sm:flex');
    [homeCrumb, allTickets].forEach((crumb) => expect(crumb).toHaveClass('hidden', '@[14rem]:flex'));
    expect(record).not.toHaveClass('hidden');
    expect(allTickets).toHaveClass('shrink-[50]');
    expect(screen.getByRole('link', { name: 'All tickets' })).toHaveAttribute('title', 'All tickets');
  });

  it('runs onClick crumbs as buttons', () => {
    const onClick = vi.fn();
    render(<Breadcrumbs items={[{ label: 'Folders', onClick }, { label: 'Invoices' }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Folders' }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('shortens the middle of the trail to maxItems', () => {
    render(<Breadcrumbs maxItems={2} items={[home, group, { label: 'Boards', href: '/boards' }, { label: 'Urgent' }]} />);
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Home', '…', 'Urgent']);
  });

  it('uses theme tokens rather than palette classes', () => {
    const source = readFileSync(resolve(__dirname, 'Breadcrumbs.tsx'), 'utf8');
    expect(source).not.toMatch(/\b(?:text|bg|border)-(?:gray|slate|zinc|neutral)-\d/);
  });
});
