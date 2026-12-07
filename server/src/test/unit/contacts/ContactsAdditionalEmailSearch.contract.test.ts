import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { IContact } from '@alga-psa/types';
import { matchesContactListText } from '@alga-psa/clients/lib/contactListQuery';

const read = (relative: string) =>
  readFileSync(new URL(`../../../../../packages/clients/src/${relative}`, import.meta.url), 'utf8');

const contact = {
  contact_name_id: 'contact-1',
  full_name: 'Dorothy Gale',
  email: 'dorothy@kansas.oz',
  additional_email_addresses: [{ email_address: 'Billing.Dorothy@Emerald.oz' }],
} as unknown as IContact;

describe('Contacts additional-email search wiring', () => {
  it('matches a contact by any of its additional email addresses, case-insensitively', () => {
    expect(matchesContactListText(contact, 'billing.dorothy')).toBe(true);
    expect(matchesContactListText(contact, 'EMERALD.OZ')).toBe(true);
    expect(matchesContactListText(contact, 'someone-else@oz')).toBe(false);
  });

  it('uses that one matcher for both the server page query and the in-browser filter', () => {
    expect(read('actions/queryActions.ts')).toContain('matchesContactListText(contact, searchText, digits)');
    expect(read('components/contacts/Contacts.tsx')).toContain('matchesContactListText(contact, searchTerm, searchDigits)');
  });
});
