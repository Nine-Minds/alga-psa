import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const contactsSource = readFileSync(
  new URL('../../../../../packages/clients/src/components/contacts/Contacts.tsx', import.meta.url),
  'utf8'
);

// Search moved out of the component into the matcher the server page query and the component share.
const contactListQuerySource = readFileSync(
  new URL('../../../../../packages/clients/src/lib/contactListQuery.ts', import.meta.url),
  'utf8'
);

const clientDetailsSource = readFileSync(
  new URL('../../../../../packages/clients/src/components/clients/ClientDetails.tsx', import.meta.url),
  'utf8'
);

const contactPickerSource = readFileSync(
  new URL('../../../../../packages/ui/src/components/ContactPicker.tsx', import.meta.url),
  'utf8'
);

const contactPickerDialogSource = readFileSync(
  new URL('../../../../../packages/ui/src/components/ContactPickerDialog.tsx', import.meta.url),
  'utf8'
);

describe('Contact summary email compatibility', () => {
  it('T024: contacts and client-contact summary surfaces continue using contact.email as the visible email field', () => {
    expect(contactsSource).toContain("title: t('contactsPage.table.email', { defaultValue: 'Email' })");
    expect(contactsSource).toContain("record.email || t('common.states.na', { defaultValue: 'N/A' })");
    expect(contactListQuerySource).toContain('contact.email?.toLowerCase().includes(text)');
    expect(contactsSource).toContain('matchesContactListText(contact, searchTerm, searchDigits)');
    expect(clientDetailsSource).toContain('{contact.email && ` (${contact.email})`}');
  });

  it('T025: ContactPicker and related picker dialogs keep filtering and rendering the primary contact.email summary field', () => {
    expect(contactPickerSource).toContain("(contact.email ?? '').toLowerCase().includes(lowerSearchTerm)");
    // The row's secondary line now carries the primary-location hint after the email, so the email
    // is no longer the last node in that div — it is still the field rendered there.
    expect(contactPickerSource).toMatch(/\{contact\.email\}\s+\{contactLocationHint\(contact, remoteLabel\) \?/);
    expect(contactPickerDialogSource).toContain("(contact.email?.toLowerCase().includes(searchTerm.toLowerCase()) ?? false)");
  });
});
