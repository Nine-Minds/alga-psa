/* @vitest-environment jsdom */
import fs from 'node:fs';
import path from 'node:path';
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { InvoiceCopyRecipientRow } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';

// The English pack through a real i18next, so plural keys resolve the way they do in the app.
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createInstance } = await import('i18next');
  const read = (name: string) => JSON.parse(
    fs.readFileSync(path.resolve(__dirname, `../../../../../server/public/locales/en/msp/${name}.json`), 'utf8'),
  );
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: { en: { 'msp/clients': read('clients'), 'msp/contacts': read('contacts') } },
    interpolation: { escapeValue: false },
  });
  return { useTranslation: (namespace: string) => ({ t: i18n.getFixedT('en', namespace) }) };
});
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({
  ContactPicker: ({ id, contacts, value, onValueChange }: any) => (
    <select data-testid={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {contacts.map((contact: any) => (
        <option key={contact.contact_name_id} value={contact.contact_name_id}>{contact.full_name}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, label, value, options, onValueChange }: any) => (
    <select id={id} aria-label={label} value={value} onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

import InvoiceCopyRecipientsField, { toCopyRecipientInputs } from './InvoiceCopyRecipientsField';
import type { InvoiceCopyGroup } from './loadInvoiceCopyGroups';

const member = (id: string, change: Partial<InvoiceCopyGroup['members'][number]> = {}) => ({
  contact_name_id: id, full_name: id, email: `${id}@example.com`, is_inactive: false, ...change,
});
const group = (group_id: string, ...members: InvoiceCopyGroup['members']): InvoiceCopyGroup => ({ group_id, name: group_id, members });
const typed = (index: number): InvoiceCopyRecipientRow => ({
  recipientId: `t${index}`, kind: 'address', contactNameId: null, contactEmailAddress: null,
  name: null, email: `typed${index}@example.com`, status: 'send',
});

const onChange = vi.fn();
let latest: InvoiceCopyRecipientRow[] = [];

function Harness({ initial = [], groups }: { initial?: InvoiceCopyRecipientRow[]; groups?: InvoiceCopyGroup[] }) {
  const [rows, setRows] = useState(initial);
  latest = rows;
  return (
    <InvoiceCopyRecipientsField
      id="copies" clientId="client-1" recipients={rows} candidates={[member('dana') as any]} groups={groups}
      onChange={(next) => { onChange(next); setRows(next); }}
    />
  );
}

const pick = async (groupId: string) => {
  await userEvent.click(screen.getByRole('button', { name: 'Add group' }));
  await userEvent.selectOptions(screen.getByLabelText('Contact group'), groupId);
  await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));
};
const result = () => screen.queryByRole('status')?.textContent;

beforeEach(() => onChange.mockClear());
afterEach(cleanup);

describe('filling "Also send invoices to" from a contact group', () => {
  it.each([['no groups prop', undefined], ['no groups', []]])('offers no group with %s, and still adds a contact', async (_name, groups) => {
    render(<Harness groups={groups} />);
    expect(screen.queryByRole('button', { name: 'Add group' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add contact' }));
    await userEvent.selectOptions(screen.getByTestId('copies-contact'), 'dana');
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));
    expect(toCopyRecipientInputs(latest)).toEqual([{ contact_name_id: 'dana', contact_email_address: null }]);
  });

  it('lists the groups with their size and says that the fill happens once', async () => {
    render(<Harness groups={[group('Owners', member('ana')), group('Finance', member('ana'), member('bo'))]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Add group' }));
    const options = within(screen.getByLabelText('Contact group')).getAllByRole('option').map((option) => option.textContent);
    expect(options).toEqual(['', 'Owners (1 member)', 'Finance (2 members)']);
    expect(document.getElementById('copies-group-help')?.textContent)
      .toContain('People who join the group later are not added by themselves.');
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));
    expect(screen.getByRole('alert').textContent).toBe('Choose a group.');
  });

  it('adds the members as ordinary contact rows that can be removed one by one', async () => {
    render(<Harness groups={[group('Finance', member('ana'), member('bo'), member('cy'))]} />);
    await pick('Finance');
    expect(result()).toBe('3 added');
    expect(toCopyRecipientInputs(latest)).toEqual(['ana', 'bo', 'cy'].map((id) => ({ contact_name_id: id, contact_email_address: null })));
    expect(new Set(latest.map((row) => row.recipientId)).size).toBe(3);
    await userEvent.click(screen.getByRole('button', { name: 'Remove bo' }));
    expect(latest.map((row) => row.contactNameId)).toEqual(['ana', 'cy']);
  });

  it('counts who was there already and who was left out', async () => {
    const finance = group('Finance', member('ana'), member('bo'), member('gone', { is_inactive: true }), member('none', { email: null }));
    render(<Harness groups={[finance, group('Owners', member('bo'), member('cy'))]} />);
    await pick('Finance');
    expect(result()).toBe('2 added, 2 left out (inactive or no valid email)');
    await pick('Owners');
    expect(result()).toBe('1 added, 1 already in the list');
    expect(latest.map((row) => row.contactNameId)).toEqual(['ana', 'bo', 'cy']);
  });

  it('leaves the list unedited when there is nobody to add', async () => {
    render(<Harness initial={[{ ...typed(0), email: 'ANA@example.com' }]} groups={[group('Finance', member('ana')), group('Empty')]} />);
    await pick('Finance');
    expect(result()).toBe('0 added, 1 already in the list');
    await pick('Empty');
    expect(result()).toBe('This group has no members.');
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Add contact' }));
    expect(result()).toBeUndefined();
  });

  it('adds nobody when the group does not fit, and says so with the numbers', async () => {
    const rows = Array.from({ length: 9 }, (_, index) => typed(index));
    render(<Harness initial={rows} groups={[group('Finance', member('ana'), member('bo')), group('Owners', member('cy'))]} />);
    await pick('Finance');
    expect(screen.getByRole('alert').textContent)
      .toBe('This group would add 2 people, but there is room for only 1 more. The list can hold 10 people. Nobody was added.');
    expect(onChange).not.toHaveBeenCalled();
    // The panel is still open, so a smaller group can be chosen right away.
    await userEvent.selectOptions(screen.getByLabelText('Contact group'), 'Owners');
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));
    expect(result()).toBe('1 added');
    expect(latest).toHaveLength(10);
    expect(screen.queryByRole('button', { name: 'Add group' })).toBeNull();
  });
});

describe('strings and ids of the field', () => {
  const source = fs.readFileSync(path.join(__dirname, 'InvoiceCopyRecipientsField.tsx'), 'utf8');

  it('has every string in every locale, with all plural forms', () => {
    const root = path.resolve(__dirname, '../../../../../server/public/locales');
    const keys = [...new Set([...source.matchAll(/\bt\('(invoiceCopyRecipients\.[^']+)'/g)].map((match) => match[1]))];
    expect(keys).toEqual(expect.arrayContaining(['invoiceCopyRecipients.addGroup', 'invoiceCopyRecipients.groupLeftOut']));
    for (const locale of fs.readdirSync(root)) {
      const tree = JSON.parse(fs.readFileSync(path.join(root, locale, 'msp/clients.json'), 'utf8'));
      const has = (key: string) => typeof key.split('.').reduce((node: any, part) => node?.[part], tree) === 'string';
      const missing = keys.filter((key) => !has(key) && !['one', 'few', 'many', 'other'].every((form) => has(`${key}_${form}`)));
      expect(missing, locale).toEqual([]);
    }
  });

  it('gives every element a kebab-case id behind the prefix of the list', () => {
    const ids = [...source.matchAll(/\bid=\{`\$\{id\}-([^`]+)`\}/g)].map((match) => match[1].replace(/\$\{[^}]+\}/g, '0'));
    expect(ids).toEqual(expect.arrayContaining(['add-group', 'group', 'group-help', 'group-result']));
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });
});
