// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import Drawer from './Drawer';
import { PageHeader } from './PageHeader';
import { TabCrumb, usePageCrumb, useRecordCrumb } from './RecordCrumb';

afterEach(cleanup);

const follows = (first: Element, second: Element) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

function TopBar() {
  return <output>{JSON.stringify(usePageCrumb())}</output>;
}
const topBar = () => JSON.parse(document.querySelector('output')!.textContent!);
const nothing = { record: null, number: null, under: null, title: null, tab: null };

describe('PageHeader', () => {
  it('renders back, title, badges, subtitle and actions in reading order', () => {
    render(
      <PageHeader
        back={<button>Back to licenses</button>}
        title="Office suite"
        badges={<span data-testid="badge">Active</span>}
        subtitle="Contoso"
        actions={<button>Edit</button>}
      />,
    );
    const heading = screen.getByRole('heading', { level: 1, name: 'Office suite' });
    expect(screen.getAllByRole('heading')).toHaveLength(1);

    const order = [
      screen.getByRole('button', { name: 'Back to licenses' }),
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

  it('puts the logo between the back control and the title', () => {
    render(<PageHeader back={<button>Back</button>} media={<img alt="Contoso logo" />} title="Contoso" />);
    const logo = screen.getByRole('img', { name: 'Contoso logo' });
    expect(screen.getByRole('button', { name: 'Back' }).nextElementSibling).toBe(logo);
    expect(logo.nextElementSibling).toContainElement(screen.getByRole('heading', { level: 1 }));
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

describe('the name in the top bar', () => {
  function Record({ name, number }: { name?: string; number?: string }) {
    useRecordCrumb(name, { number });
    return null;
  }

  it('is the text title, with no change on the page', () => {
    const { rerender } = render(<><TopBar /><PageHeader title="LAPTOP-7" /></>);
    expect(topBar()).toEqual({ ...nothing, title: 'LAPTOP-7' });
    rerender(<><TopBar /><PageHeader title="LAPTOP-8" /></>);
    expect(topBar().title).toBe('LAPTOP-8');
    rerender(<TopBar />);
    expect(topBar()).toEqual(nothing);
  });

  it('comes from crumb when the title is not plain text', () => {
    const { rerender } = render(<><TopBar /><PageHeader title={<em>Activity</em>} /></>);
    expect(topBar()).toEqual(nothing);
    rerender(<><TopBar /><PageHeader title={<em>Activity</em>} crumb="Alice" /></>);
    expect(topBar()).toEqual({ ...nothing, record: 'Alice' });
  });

  it('follows the open record and clears when the page is left', () => {
    const { rerender } = render(<><TopBar /><Record /></>);
    expect(topBar().record).toBeNull();
    rerender(<><TopBar /><Record name="#TIC001047" /></>);
    expect(topBar().record).toBe('#TIC001047');
    rerender(<><TopBar /><Record name="#TIC001048" /></>);
    expect(topBar().record).toBe('#TIC001048');
    rerender(<TopBar />);
    expect(topBar().record).toBeNull();
  });

  it('hands the number over with the name it belongs to', () => {
    const { rerender } = render(<><TopBar /><Record name="Printer is down" number="TIC001047" /></>);
    expect(topBar()).toEqual({ ...nothing, record: 'Printer is down', number: 'TIC001047' });
    rerender(<><TopBar /><Record name="Printer is down" number="TIC001047" /><PageHeader title="x" crumb="Alice" /></>);
    expect(topBar()).toMatchObject({ record: 'Alice', number: null });
  });

  it('names the list a record belongs to, only while that record is the open one', () => {
    const under = '/msp/workflow-control?section=runs';
    const { rerender } = render(<><TopBar /><PageHeader title="Run Studio" crumb="Triage run" crumbUnder={under} /></>);
    expect(topBar()).toEqual({ ...nothing, record: 'Triage run', under, title: 'Run Studio' });
    rerender(<><TopBar /><PageHeader title="Run Studio" crumb="Triage run" crumbUnder={under} /><Record name="Alice" /></>);
    expect(topBar()).toEqual({ ...nothing, record: 'Alice', title: 'Run Studio' });
  });

  it('follows the open tab, takes plain text only, and clears when the page is left', () => {
    const { rerender } = render(<><TopBar /><TabCrumb label="Roles" /></>);
    expect(topBar()).toEqual({ ...nothing, tab: 'Roles' });
    rerender(<><TopBar /><TabCrumb label="Sessions" /></>);
    expect(topBar().tab).toBe('Sessions');
    rerender(<><TopBar /><TabCrumb label={<em>Sessions</em>} /></>);
    expect(topBar()).toEqual(nothing);
    rerender(<><TopBar /><TabCrumb label="Sessions" /></>);
    rerender(<TopBar />);
    expect(topBar()).toEqual(nothing);
  });

  it('stays with the page while a drawer shows another record', () => {
    render(
      <>
        <TopBar />
        <Record name="#TIC001047" />
        <Drawer isOpen onClose={() => {}}>
          <Record name="Alice" />
          <PageHeader title="Alice in the drawer" crumb="Alice" />
          <TabCrumb label="Notes" />
        </Drawer>
      </>,
    );
    expect(screen.getByText('Alice in the drawer')).toBeInTheDocument();
    expect(topBar()).toEqual({ ...nothing, record: '#TIC001047' });
  });
});
