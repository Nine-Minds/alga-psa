// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePageCrumb } from './RecordCrumb';
import { SettingsPageFrame } from './SettingsPageFrame';
import { SettingsFact, SettingsFacts, SettingsRow, SettingsSection, SettingsSwitchField } from './SettingsSection';

afterEach(cleanup);

const TWO_COLUMNS = /@\[900px\]:grid-cols-/;
const layout = () => document.getElementById('group')!.firstElementChild!;

describe('SettingsSection', () => {
  it('puts the heading at the left and the fields at the right in a wide card', () => {
    render(<SettingsSection id="group" title="Currency" description="For new invoices"><input /></SettingsSection>);
    expect(layout().className).toMatch(TWO_COLUMNS);
    const [heading, fields] = [...layout().children];
    expect(heading).toContainElement(screen.getByRole('heading', { name: 'Currency' }));
    expect(heading).toContainElement(screen.getByText('For new invoices'));
    expect(fields).toContainElement(screen.getByRole('textbox'));
  });

  it('keeps the heading above the content at every width when wide', () => {
    render(<SettingsSection id="group" wide title="Price books"><table /></SettingsSection>);
    expect(layout().className).not.toMatch(TWO_COLUMNS);
    expect(layout()).toHaveClass('gap-y-card-head');
  });

  it('puts the actions of the group beside its title', () => {
    render(<SettingsSection id="group" title="Domains" actions={<button>Refresh</button>}>…</SettingsSection>);
    const heading = layout().firstElementChild!;
    expect(heading).toContainElement(screen.getByRole('heading', { name: 'Domains' }));
    expect(heading).toContainElement(screen.getByRole('button', { name: 'Refresh' }));
  });

  it('marks a danger group and no other', () => {
    render(
      <>
        <SettingsSection id="danger" tone="danger" title="Remove domain">…</SettingsSection>
        <SettingsSection id="group" title="Domain">…</SettingsSection>
      </>,
    );
    expect(document.getElementById('danger')).toHaveClass('border-destructive/50');
    expect(screen.getByRole('heading', { name: 'Remove domain' })).toHaveClass('text-destructive');
    expect(document.getElementById('group')).not.toHaveClass('border-destructive/50');
    expect(screen.getByRole('heading', { name: 'Domain' })).not.toHaveClass('text-destructive');
  });

  it('folds the fields away and keeps the actions outside the fold button', () => {
    const onToggle = vi.fn();
    const group = (collapsed: boolean) => (
      <SettingsSection id="group" title="Numbering" actions={<button>Reset</button>} collapse={{ id: 'fold', collapsed, onToggle }}>
        <input />
      </SettingsSection>
    );
    const { rerender } = render(group(true));
    const fold = document.getElementById('fold')!;
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(fold).not.toContainElement(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(fold);
    expect(onToggle).toHaveBeenCalledOnce();
    rerender(group(false));
    expect(screen.getByRole('textbox')).toBeInTheDocument();
  });
});

describe('SettingsRow', () => {
  it('stands its controls on the toolbar step and wraps', () => {
    render(<SettingsRow><input /><button>Add client</button></SettingsRow>);
    const row = screen.getByRole('button').parentElement!;
    expect(row).toHaveClass('flex', 'flex-wrap', 'items-end', 'gap-toolbar');
    expect(row).toHaveAttribute('data-settings-row');
  });
});

describe('SettingsSwitchField', () => {
  it('names the switch by its label and keeps its automation id', () => {
    render(<SettingsSwitchField id="dark" data-automation-id="dark-toggle" checked={false} onCheckedChange={vi.fn()} label="Dark mode" />);
    expect(screen.getByRole('switch', { name: 'Dark mode' })).toHaveAttribute('data-automation-id', 'dark-toggle');
  });
});

describe('SettingsFacts', () => {
  it('pairs each label with its value', () => {
    render(<SettingsFacts><SettingsFact label="Domain">portal.example.com</SettingsFact></SettingsFacts>);
    expect(screen.getByRole('term')).toHaveTextContent('Domain');
    expect(screen.getByRole('definition')).toHaveTextContent('portal.example.com');
  });
});

describe('SettingsPageFrame', () => {
  const TopBar = () => <output>{usePageCrumb().title}</output>;

  it('puts the description under the page title and the groups directly on the page', () => {
    render(<SettingsPageFrame title="Billing settings" subtitle="Manage your billing"><section>Groups</section></SettingsPageFrame>);
    const title = screen.getByRole('heading', { level: 1, name: 'Billing settings' });
    const frame = title.closest('[data-page-header]')!.parentElement!;
    expect(frame).toHaveClass('px-page-edge', 'pt-page-top', 'pb-page-edge');
    expect(screen.getByText('Manage your billing')).toBeInTheDocument();
    expect(screen.getByText('Groups').parentElement).toBe(frame);
  });

  it('keeps the title out of the breadcrumb when the menu names the page', () => {
    const { rerender } = render(<><TopBar /><SettingsPageFrame title="Email configuration">…</SettingsPageFrame></>);
    expect(document.querySelector('output')).toHaveTextContent('Email configuration');
    rerender(<><TopBar /><SettingsPageFrame crumb={false} title="Email configuration">…</SettingsPageFrame></>);
    expect(document.querySelector('output')).toBeEmptyDOMElement();
  });
});
