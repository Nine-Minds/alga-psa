import { describe, expect, it } from 'vitest';
import { projectTicketClientOption } from './ticketClientOptions';

const candidate = {
  allowed: true,
  redactedFields: [] as string[],
  client_id: 'client-1',
  client_name: 'Visible client',
  client_type: 'company' as const,
  is_inactive: false,
  lifecycle_status: 'active',
  default_currency_code: 'CAD',
  logoUrl: 'https://assets.example/client.png',
  displayTags: [{ tag_id: 'tag-1', tag_text: 'VIP' }] as any,
};

describe('ticket client picker projection', () => {
  it('returns only the approved picker fields for an allowed client', () => {
    expect(projectTicketClientOption(candidate)).toEqual({
      client_id: 'client-1', client_name: 'Visible client', client_type: 'company',
      is_inactive: false, logoUrl: 'https://assets.example/client.png', displayTags: candidate.displayTags,
      lifecycle_status: 'active', default_currency_code: 'CAD',
    });
  });

  it.each([
    ['fields.clients.lifecycle_status', null, 'CAD'],
    ['clients.default_currency_code', 'active', null],
  ])('projects each picker attribute independently with %s', (redaction, lifecycle_status, default_currency_code) => {
    expect(projectTicketClientOption({ ...candidate, redactedFields: [redaction] })).toMatchObject({
      lifecycle_status, default_currency_code,
    });
  });

  it('drops a denied client and a client whose identifier is redacted', () => {
    expect(projectTicketClientOption({ ...candidate, allowed: false })).toBeNull();
    expect(projectTicketClientOption({ ...candidate, redactedFields: ['client_id'] })).toBeNull();
  });

  it('masks identity-derived presentation when the name is redacted', () => {
    expect(projectTicketClientOption({ ...candidate, redactedFields: ['clients.client_name'] })).toMatchObject({
      client_id: 'client-1', client_name: null, logoUrl: null, displayTags: [],
    });
  });
});
