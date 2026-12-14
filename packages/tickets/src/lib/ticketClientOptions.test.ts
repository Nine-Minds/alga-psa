import { describe, expect, it } from 'vitest';
import { projectTicketClientOption, type TicketClientOptionCandidate } from './ticketClientOptions';

const candidate = (overrides: Partial<TicketClientOptionCandidate> = {}): TicketClientOptionCandidate => ({
  allowed: true,
  redactedFields: [],
  client_id: 'client-1',
  client_name: 'Visible client',
  client_type: 'company',
  is_inactive: false,
  logoUrl: 'https://private.test/logo',
  displayTags: [{ tag_id: 'tag-1', tag_text: 'Private tag' }],
  ...overrides,
});

describe('ticket client option response projection', () => {
  it('keeps canaries out of complete initial and location-save response payloads', () => {
    const clientRow = projectTicketClientOption(candidate({
      // Simulates accidental extra columns and hydrated metadata reaching the final boundary.
      ...(candidate() as any),
      redactedFields: ['clients.tax_id_number', 'clients.notes'],
      tax_id_number: 'CANARY-TAX',
      notes: 'CANARY-NOTES',
      privateLocationName: 'CANARY-LOCATION',
    } as any));
    const initialHtmlPayload = JSON.stringify({ consolidatedData: { options: { clients: [clientRow] }, tickets: [] } });
    const locationSaveResponse = JSON.stringify({ consolidatedData: { options: { clients: [clientRow] }, tickets: [] } });

    for (const payload of [initialHtmlPayload, locationSaveResponse]) {
      expect(payload).not.toContain('CANARY-TAX');
      expect(payload).not.toContain('CANARY-NOTES');
      expect(payload).not.toContain('CANARY-LOCATION');
      expect(payload).toContain('Visible client');
    }
  });

  it('denies coarse or record reads and suppresses redacted identity and protected metadata', () => {
    expect(projectTicketClientOption(candidate({ allowed: false }))).toBeNull();
    expect(projectTicketClientOption(candidate({ redactedFields: ['clients'] }))).toBeNull();

    const hidden = projectTicketClientOption(candidate({
      redactedFields: ['client_name', 'logo', 'client_tags'],
    }));
    expect(hidden?.client_name).toBeNull();
    expect(hidden?.logoUrl).toBeNull();
    expect(hidden?.displayTags).toEqual([]);
  });
});
