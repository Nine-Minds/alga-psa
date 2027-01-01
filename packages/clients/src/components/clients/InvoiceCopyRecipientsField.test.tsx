/* @vitest-environment jsdom */
import fs from 'node:fs';
import path from 'node:path';
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { InvoiceCopyRecipientRow } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const read = (name: string) => JSON.parse(
    fs.readFileSync(path.resolve(__dirname, `../../../../../server/public/locales/en/msp/${name}.json`), 'utf8'),
  );
  const packs: Record<string, any> = { 'msp/clients': read('clients'), 'msp/contacts': read('contacts') };
  return {
    useTranslation: (namespace: string) => ({
      t: (key: string, values: Record<string, unknown> = {}) => {
        const text = key.split('.').reduce((node: any, part) => node?.[part], packs[namespace]);
        if (typeof text !== 'string') return `MISSING:${key}`;
        return text.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(values[name]));
      },
    }),
  };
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
  default: ({ id, value, options, onValueChange }: any) => (
    <select data-testid={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

import InvoiceCopyRecipientsField, { toCopyRecipientInputs } from './InvoiceCopyRecipientsField';

const dana = {
  contact_name_id: 'dana', client_id: 'client-1', full_name: 'Dana Owner', email: 'dana@example.com', is_inactive: false,
  additional_email_addresses: [{ email_address: 'Dana.Billing@example.com', canonical_type: 'billing' }],
} as any;

let latest: InvoiceCopyRecipientRow[] = [];

function Harness({ initial = [], onSubmit }: { initial?: InvoiceCopyRecipientRow[]; onSubmit?: () => void }) {
  const [rows, setRows] = useState(initial);
  latest = rows;
  return (
    <form onSubmit={(event) => { event.preventDefault(); onSubmit?.(); }}>
      <InvoiceCopyRecipientsField id="copies" clientId="client-1" recipients={rows} candidates={[dana]} onChange={setRows} emptyHint="Nobody yet" />
    </form>
  );
}

const row = (email: string): InvoiceCopyRecipientRow => ({
  recipientId: email, kind: 'address', contactNameId: null, contactEmailAddress: null, name: null, email, status: 'send',
});

afterEach(cleanup);

describe('InvoiceCopyRecipientsField', () => {
  it('names the list without implying a billing address or a billing contact', () => {
    render(<Harness />);
    expect(screen.getByText('Also send invoices to')).toBeTruthy();
    expect(document.body.textContent).toContain('The invoice is still addressed to the billing contact.');
    expect(document.body.textContent).not.toMatch(/billing address/i);
    expect(document.body.textContent).not.toContain('MISSING:');
    expect(screen.getByText('Nobody yet')).toBeTruthy();
  });

  it('adds a contact at the primary email by default, and at another address only when it is chosen', async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Add contact' }));
    await userEvent.selectOptions(screen.getByTestId('copies-contact'), 'dana');
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));

    await userEvent.click(screen.getByRole('button', { name: 'Add contact' }));
    await userEvent.selectOptions(screen.getByTestId('copies-contact'), 'dana');
    expect(within(screen.getByTestId('copies-contact-address')).getByText('Billing: Dana.Billing@example.com')).toBeTruthy();
    await userEvent.selectOptions(screen.getByTestId('copies-contact-address'), 'dana.billing@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));

    expect(toCopyRecipientInputs(latest)).toEqual([
      { contact_name_id: 'dana', contact_email_address: null },
      { contact_name_id: 'dana', contact_email_address: 'dana.billing@example.com' },
    ]);
  });

  it('adds a typed address on Enter without submitting the form around it', async () => {
    const onSubmit = vi.fn();
    render(<Harness onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole('button', { name: 'Add address' }));
    await userEvent.type(screen.getByLabelText('Name (optional)'), 'Accountant');
    await userEvent.type(screen.getByLabelText('Email'), 'accountant@example.com{Enter}');
    expect(toCopyRecipientInputs(latest)).toEqual([{ email: 'accountant@example.com', name: 'Accountant' }]);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('refuses a bad address and a repeated one, whatever its case', async () => {
    render(<Harness initial={[row('a@example.com')]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Add address' }));
    await userEvent.type(screen.getByLabelText('Email'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));
    expect(screen.getByRole('alert').textContent).toBe('Enter a valid email address.');
    await userEvent.clear(screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'A@Example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }));
    expect(screen.getByRole('alert').textContent).toBe('A@Example.com is already in the list.');
    expect(latest).toHaveLength(1);
  });

  it('stops at the limit, removes a row, and says why a row is not sent', async () => {
    const rows = Array.from({ length: 10 }, (_, index) => row(`p${index}@example.com`));
    rows[0] = { ...rows[0], status: 'skipped', skipReason: 'inactive_contact' };
    render(<Harness initial={rows} />);
    expect(screen.getByText('Not sent: the contact is inactive')).toBeTruthy();
    expect(screen.getByText('The list is full: it can hold 10 people.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add contact' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Remove p0@example.com' }));
    expect(latest).toHaveLength(9);
    expect(screen.getByRole('button', { name: 'Add contact' })).toBeTruthy();
  });
});
