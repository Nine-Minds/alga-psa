import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const contactsListSource = readFileSync(
  new URL('../../../../../packages/clients/src/components/contacts/Contacts.tsx', import.meta.url),
  'utf8'
);

const clientContactsListSource = readFileSync(
  new URL('../../../../../packages/clients/src/components/contacts/ClientContactsList.tsx', import.meta.url),
  'utf8'
);

const ticketPropertiesSource = readFileSync(
  new URL('../../../../../packages/tickets/src/components/ticket/TicketProperties.tsx', import.meta.url),
  'utf8'
);

/**
 * The ticket page's phone rule moved into one resolver shared with the bento
 * layout (#alga-2026-0003510), so the pin follows it there. Its behaviour —
 * contact default, then the client — is exercised in
 * `packages/tickets/src/components/ticket/bento/ticketCallPhone.test.ts`.
 */
const ticketCallPhoneSource = readFileSync(
  new URL('../../../../../packages/tickets/src/components/ticket/bento/ticketCallPhone.ts', import.meta.url),
  'utf8'
);

const ticketBentoLayoutSource = readFileSync(
  new URL('../../../../../packages/tickets/src/components/ticket/bento/TicketBentoLayout.tsx', import.meta.url),
  'utf8'
);

describe('Contact phone display contracts', () => {
  it('T022: Contacts.tsx renders the derived default phone number from normalized contact phone rows', () => {
    expect(contactsListSource).toContain("dataIndex: 'default_phone_number'");
    expect(contactsListSource).toContain('record.default_phone_number');
    expect(contactsListSource).toContain('record.phone_numbers?.find((phoneNumber) => phoneNumber.is_default)');
    expect(contactsListSource).toContain('value={record.default_phone_number || defaultPhone?.phone_number}');
    expect(contactsListSource).toContain('extension={defaultPhone?.extension}');
    expect(contactsListSource).not.toMatch(/\brecord\.phone_number\b/);
  });

  it('T023: ClientContactsList.tsx renders the derived default phone number from normalized contact phone rows', () => {
    expect(clientContactsListSource).toContain("dataIndex: 'default_phone_number'");
    expect(clientContactsListSource).toContain('record.default_phone_number');
    expect(clientContactsListSource).toContain('record.phone_numbers?.find((phoneNumber: any) => phoneNumber.is_default)?.phone_number');
    expect(clientContactsListSource).not.toMatch(/\brecord\.phone_number\b/);
  });

  it('T026: the ticket page shows the default contact phone from normalized contact phone rows before falling back to the client phone', () => {
    // One resolver, asked by both ticket surfaces, so neither can drift back to
    // showing the client's switchboard while the contact has a direct line.
    expect(ticketCallPhoneSource).toContain('input.contact?.default_phone_number');
    expect(ticketCallPhoneSource).toContain(
      'input.contact?.phone_numbers?.find((phoneNumber) => phoneNumber.is_default)?.phone_number'
    );
    expect(ticketCallPhoneSource).toContain("return { phone: contactPhone, source: 'contact' }");
    expect(ticketCallPhoneSource).toContain("return { phone: input.clientPhone, source: 'client' }");

    for (const [name, source] of [
      ['TicketProperties.tsx', ticketPropertiesSource],
      ['TicketBentoLayout.tsx', ticketBentoLayoutSource],
    ] as const) {
      expect(source, `${name} must resolve the phone through the shared helper`).toContain(
        'resolveTicketCallPhoneWithSource({'
      );
      expect(source, `${name} must offer the client phone as the fallback`).toContain('clientPhone: ');
      expect(source).not.toMatch(/\bcontactInfo\.phone_number\b/);
    }
  });
});
