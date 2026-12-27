// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import type { IUser } from '@alga-psa/types';
import postcss, { type Rule } from 'postcss';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CustomSelect from './CustomSelect';
import { Input } from './Input';
import { usePageCrumb } from './RecordCrumb';
import { SettingsPageFrame } from './SettingsPageFrame';
import { SettingsFact, SettingsFacts, SettingsRow, SettingsSection, SettingsSwitchField } from './SettingsSection';
import UserPicker from './UserPicker';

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

describe('the width of a short control', () => {
  const css = postcss.parse(readFileSync(resolve(__dirname, '../styles/settings-section.css'), 'utf8'));
  const styleOf = (element: Element, pseudo = '') => {
    const style: Record<string, string> = {};
    css.walkRules((rule: Rule) => {
      const [selector, rulePseudo = ''] = rule.selector.split('::');
      if (rulePseudo === pseudo && element.matches(selector)) rule.walkDecls((decl) => { style[decl.prop] = decl.value; });
    });
    return style;
  };
  const dropdown = (id: string) => <CustomSelect id={id} value="7" options={[{ value: '7', label: '7 days' }]} onValueChange={vi.fn()} />;

  it('is one for dropdowns and numbers in a group, and leaves text fields the full column', () => {
    render(
      <>
        <SettingsSection title="Invitations">
          {dropdown('validity')}
          <Input id="days" type="number" />
          <Input id="name" />
        </SettingsSection>
        {dropdown('outside')}
      </>,
    );
    const style = (id: string) => styleOf(document.getElementById(id)!);
    expect(style('validity')).toEqual({
      width: 'fit-content',
      'min-width': 'min(100%, var(--ui-short-control-width))',
      'max-width': '100%',
      'vertical-align': 'top',
    });
    expect(style('days')).toEqual({ 'max-width': 'var(--ui-short-control-width)' });
    expect(style('name')).toEqual({});
    expect(style('outside')).toEqual({});
  });

  it('never makes a short text field wider than its group', () => {
    render(<SettingsSection title="Numbering"><SettingsRow><Input id="prefix" className="w-short-control" /></SettingsRow></SettingsSection>);
    expect(styleOf(document.getElementById('prefix')!)).toEqual({ 'max-width': '100%' });
    expect(styleOf(document.querySelector('[data-settings-row]')!.firstElementChild!)).toEqual({ 'min-width': '0' });
  });

  it('lets the dropdowns of a row share the line up to that width, or to a longer text', () => {
    render(<SettingsSection title="Queue"><SettingsRow>{dropdown('status')}<button>Refresh</button></SettingsRow></SettingsSection>);
    const container = document.getElementById('status-container')!;
    expect(styleOf(container)).toEqual({ flex: '1 1 min-content', 'min-width': '0', 'max-width': 'max-content' });
    expect(styleOf(container, 'after')).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'minmax(10rem, var(--ui-short-control-width))',
      'max-width': '100%',
    });
    expect(styleOf(screen.getByRole('button', { name: 'Refresh' }))).toEqual({});
  });

  it('keeps the name in a user picker on one line', () => {
    render(<UserPicker value="u1" onValueChange={vi.fn()} users={[{ user_id: 'u1', first_name: 'Christopher', last_name: 'Montgomery-Henderson', user_type: 'internal' } as IUser]} />);
    const name = screen.getByText('Christopher Montgomery-Henderson');
    expect(name).toHaveClass('truncate');
    expect(name.parentElement).toHaveClass('min-w-0');
    expect(name.closest('button')).toHaveClass('max-w-full');
  });

  it('keeps a user picker with a short text at 150px, and lets a full-width one shrink', () => {
    const pickerClasses = (buttonWidth: 'fit' | 'full') => {
      render(<UserPicker id={buttonWidth} value="" onValueChange={vi.fn()} users={[]} buttonWidth={buttonWidth} />);
      const button = document.getElementById(buttonWidth)!;
      return [button, button.parentElement!];
    };
    // A percentage in this minimum would count as nothing: the wrapper takes its width from the button.
    pickerClasses('fit').forEach(element => expect(element).toHaveClass('min-w-[150px]', 'max-w-full'));
    const [button, wrapper] = pickerClasses('full');
    expect(button).toHaveClass('w-full');
    expect(wrapper).toHaveClass('w-full', 'min-w-0');
  });

  it('leaves the toolbar of a list alone', () => {
    render(<SettingsRow>{dropdown('status')}</SettingsRow>);
    expect(styleOf(document.getElementById('status')!)).toEqual({});
    expect(styleOf(document.getElementById('status-container')!)).toEqual({});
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
