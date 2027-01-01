/** @vitest-environment jsdom */

import React from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { AsyncSearchableSelect } from './AsyncSearchableSelect';
import { Checkbox } from './Checkbox';
import { ClientPicker } from './ClientPicker';
import { ContactPicker } from './ContactPicker';
import { CurrencyInput } from './CurrencyInput';
import CustomSelect from './CustomSelect';
import { DatePicker } from './DatePicker';
import { DateTimePicker } from './DateTimePicker';
import { FormField } from './FormField';
import { initFormTestI18n } from './formTestI18n';
import { Input } from './Input';
import { Label } from './Label';
import MultiUserAndTeamPicker from './MultiUserAndTeamPicker';
import MultiUserPicker from './MultiUserPicker';
import { NumericInput } from './NumericInput';
import { PhoneInput } from './PhoneInput';
import SearchableSelect from './SearchableSelect';
import { BoardPicker } from './settings/general/BoardPicker';
import { Switch } from './Switch';
import { TextArea } from './TextArea';
import { TimePicker } from './TimePicker';
import TreeSelect from './TreeSelect';
import UserAndTeamPicker from './UserAndTeamPicker';
import UserPicker from './UserPicker';

beforeAll(async () => {
  await initFormTestI18n();
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});
afterEach(cleanup);

const noop = () => undefined;
const options = [{ value: 'a', label: 'Option A' }];

// The role of the element the label points at, and whether its name keeps the button's own text.
const CONTROLS: Array<[string, React.ReactElement, string, RegExp?]> = [
  ['Input', <Input label="Own label" value="" onChange={noop} />, 'textbox'],
  ['TextArea', <TextArea label="Own label" value="" onChange={noop} />, 'textbox'],
  ['NumericInput', <NumericInput value={1} onChange={noop} />, 'textbox'],
  ['CurrencyInput', <CurrencyInput value={100} onChange={noop} />, 'textbox'],
  ['PhoneInput', <PhoneInput value="" onChange={noop} allowExtensions onExtensionChange={noop} />, 'textbox'],
  ['CustomSelect', <CustomSelect label="Own label" options={options} value="" onValueChange={noop} />, 'combobox'],
  ['SearchableSelect', <SearchableSelect label="Own label" options={options} value="" onChange={noop} />, 'combobox'],
  ['AsyncSearchableSelect', <AsyncSearchableSelect label="Own label" value="" onChange={noop} loadOptions={async () => ({ options, total: 1 })} />, 'combobox'],
  ['TreeSelect', <TreeSelect label="Own label" options={[]} value="" onValueChange={noop} />, 'combobox'],
  ['DatePicker', <DatePicker label="Own label" value={undefined} onChange={noop} />, 'combobox'],
  ['DateTimePicker', <DateTimePicker label="Own label" value={undefined} onChange={noop} />, 'combobox'],
  ['TimePicker', <TimePicker label="Own label" value="" onChange={noop} />, 'combobox'],
  ['Switch', <Switch label="Own label" checked={false} />, 'switch'],
  ['Checkbox', <Checkbox label="Own label" checked={false} onChange={noop} />, 'checkbox'],
  ['ClientPicker', <ClientPicker clients={[]} onSelect={noop} selectedClientId={null} />, 'button', /^\*?Frame label Select client$/],
  ['ContactPicker', <ContactPicker contacts={[]} value="" onValueChange={noop} />, 'button', /^\*?Frame label Select contact$/],
  ['UserPicker', <UserPicker label="Own label" value="" users={[]} onValueChange={noop} getUserAvatarUrlsBatch={async () => new Map()} />, 'button', /^\*?Frame label Not assigned$/],
  ['UserAndTeamPicker', <UserAndTeamPicker label="Own label" value="" users={[]} teams={[]} onValueChange={noop} getUserAvatarUrlsBatch={async () => new Map()} />, 'button', /^\*?Frame label Not assigned$/],
  ['MultiUserPicker', <MultiUserPicker label="Own label" values={[]} users={[]} onValuesChange={noop} getUserAvatarUrlsBatch={async () => new Map()} />, 'button', /^\*?Frame label Select users\.\.\.$/],
  ['MultiUserAndTeamPicker', <MultiUserAndTeamPicker label="Own label" values={[]} users={[]} onValuesChange={noop} getUserAvatarUrlsBatch={async () => new Map()} />, 'button', /^\*?Frame label Select users\.\.\.$/],
  ['BoardPicker', <BoardPicker boards={[]} onSelect={noop} selectedBoardId={null} filterState="all" onFilterStateChange={noop} />, 'button', /^\*?Frame label Select board$/],
];

describe('FormField around each shared control', () => {
  it.each(CONTROLS)('%s takes its label, description and state from the frame', async (_name, control, role, name = /^\*?Frame label$/) => {
    const { container } = render(
      <FormField label="Frame label" required help="What it is for." error="Enter a value." warnings={['Looks odd.']}>
        {control}
      </FormField>,
    );

    const element = await screen.findByRole(role, { name });
    expect(element).toHaveAttribute('aria-invalid', 'true');
    expect(element).toHaveAccessibleDescription(/What it is for\. Enter a value\. .*Looks odd\./);

    // One label, one star, one message: the control draws none of its own and no margin.
    expect(screen.queryByText('Own label')).toBeNull();
    expect(container.querySelectorAll('[data-required-mark]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-field-error]')).toHaveLength(1);
    expect(container.querySelector('[class*="mb-field"]')).toBeNull();
    expect(container.querySelector('[class*="max-w-4xl"]')).toBeNull();
    // Named by itself, so not as a group.
    expect(screen.queryByRole('group')).toBeNull();

    if (role !== 'button') {
      const isRequired = element.getAttribute('aria-required') === 'true' || (element as HTMLInputElement).required;
      expect(isRequired).toBe(true);
    }
  });

  it.each(CONTROLS)('%s is reached by a click on the label', async (_name, control, role, name = /^\*?Frame label$/) => {
    const user = userEvent.setup();
    const { container } = render(<FormField label="Frame label">{control}</FormField>);
    const element = await screen.findByRole(role, { name });
    const label = container.querySelector('label')!;

    expect(container.querySelectorAll(`[id="${CSS.escape(element.id)}"]`)).toHaveLength(1);
    if (role !== 'button') expect(label.htmlFor).toBe(element.id);
    await user.click(label);
    // A dropdown opens and hands the focus to its list.
    if (element.matches('button[role="combobox"]')) expect(element).toHaveAttribute('aria-expanded', 'true');
    else expect(element).toHaveFocus();
  });

  it('keeps the id a screen gave the control', () => {
    render(<FormField label="Name"><Input id="client-name" value="" onChange={noop} /></FormField>);
    expect(screen.getByLabelText('Name')).toHaveAttribute('id', 'client-name');
  });

  it('is not claimed by the search field of an open dropdown', async () => {
    const user = userEvent.setup();
    render(
      <FormField label="Contact" required>
        <ContactPicker id="contact" contacts={[]} value="" onValueChange={noop} />
      </FormField>,
    );
    await user.click(screen.getByRole('button', { name: /Contact Select contact/ }));

    const search = await waitFor(() => document.querySelector<HTMLInputElement>('[role="textbox"], input')!);
    expect(search).not.toHaveAttribute('aria-required');
    expect(screen.queryByRole('group')).toBeNull();
  });
});

describe('FormField', () => {
  it('names a group of controls, and one that does not know the frame, as a group', async () => {
    const { rerender } = render(
      <FormField label="Duration" error="Enter how long it took.">
        <NumericInput aria-label="Hours" value={1} onChange={noop} />
        <NumericInput aria-label="Minutes" value={1} onChange={noop} />
      </FormField>,
    );
    expect(screen.getByRole('group', { name: 'Duration' })).toHaveAccessibleDescription('Enter how long it took.');
    expect(screen.getByRole('textbox', { name: 'Hours' })).toBeInTheDocument();

    rerender(<FormField label="Colour"><input type="color" /></FormField>);
    expect(await screen.findByRole('group', { name: 'Colour' })).toBeInTheDocument();
  });

  it('puts the star before the label, in the accent colour, and hides it from the name', () => {
    render(<FormField label="Name" required><Input value="" onChange={noop} /></FormField>);
    const label = screen.getByText('Name');
    const star = label.querySelector('[data-required-mark]')!;
    expect(label.firstChild).toBe(star);
    expect(star).toHaveClass('text-primary');
    expect(star).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows every message it is given, and none when there is none', () => {
    const { rerender, container } = render(
      <FormField label="Name" error={['Use capital letters.', 'Leave out spaces.']}><Input value="" onChange={noop} /></FormField>,
    );
    expect(screen.getByText('Use capital letters.')).toBeInTheDocument();
    expect(screen.getByText('Leave out spaces.')).toBeInTheDocument();

    rerender(<FormField label="Name" error={null}><Input value="" onChange={noop} /></FormField>);
    expect(container.querySelector('[data-field-error]')).toBeNull();
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-describedby');
  });

  it('keeps the help behind the icon and opens it on a tap', async () => {
    const user = userEvent.setup();
    render(<FormField label="Renewal term" help="In whole months."><Input value="" onChange={noop} /></FormField>);
    expect(screen.queryByRole('tooltip')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Help for Renewal term' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('In whole months.');
  });

  it('puts a switch before its label with layout="inline"', () => {
    const { container } = render(<FormField label="Active" layout="inline"><Switch checked /></FormField>);
    const row = container.querySelector('[data-form-field] > div')!;
    expect(row.firstElementChild).toContainElement(screen.getByRole('switch', { name: 'Active' }));
    expect(row.lastElementChild).toHaveTextContent('Active');
  });
});

describe('The same label outside the frame', () => {
  it.each([
    ['Label', <Label required>Name</Label>],
    ['Input', <Input label="Name" required value="" onChange={noop} />],
    ['TextArea', <TextArea label="Name" required value="" onChange={noop} />],
    ['CustomSelect', <CustomSelect label="Name" required options={options} value="" onValueChange={noop} />],
    ['SearchableSelect', <SearchableSelect label="Name" required options={options} value="" onChange={noop} />],
    ['AsyncSearchableSelect', <AsyncSearchableSelect label="Name" required value="" onChange={noop} loadOptions={async () => ({ options, total: 1 })} />],
  ])('%s puts the star before its label', (_name, control) => {
    const { container } = render(control);
    const stars = container.querySelectorAll('[data-required-mark]');
    expect(stars).toHaveLength(1);
    expect(stars[0]).toHaveClass('text-primary');
    expect(stars[0].nextSibling).toHaveTextContent('Name');
  });

  it('ties the error of an Input to the input', () => {
    render(<Input label="Email" value="x" onChange={noop} error="Enter an email address." />);
    expect(screen.getByLabelText('Email')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Email')).toHaveAccessibleDescription('Enter an email address.');
  });

  it('leaves labelled dropdowns their own gap and text areas none', () => {
    const { container } = render(
      <>
        <TextArea label="Notes" value="" onChange={noop} />
        <CustomSelect label="Status" options={options} value="" onValueChange={noop} />
      </>,
    );
    const gapped = container.querySelectorAll('.mb-field');
    expect(gapped).toHaveLength(1);
    expect(gapped[0]).toHaveTextContent('Status');
  });
});
