import { describe, expect, it } from 'vitest';
import {
  canChangeClientLogo,
  isClientLocationFieldHidden,
  isClientLocationResourceHidden,
  isClientLogoHidden,
  isClientLogoWriteRestricted,
  isClientQuickViewFieldHidden,
} from './clientFieldRedaction';
import { isFieldHiddenByRedaction } from './redaction';

describe('client quick-view field redaction', () => {
  it('matches wildcard, fields-prefixed, parent, nested, and child source paths', () => {
    for (const redaction of ['*', 'fields', 'fields.location_address', 'address']) {
      expect(isClientQuickViewFieldHidden([redaction], 'location_address')).toBe(true);
    }
    expect(isClientQuickViewFieldHidden(['properties.website'], 'location_address')).toBe(false);
    expect(isClientQuickViewFieldHidden(['properties'], 'properties.industry')).toBe(true);
    expect(isClientQuickViewFieldHidden(['clients.properties.website'], 'url')).toBe(true);
    expect(isClientQuickViewFieldHidden(['tax_id_number'], 'client_name')).toBe(false);
  });

  it('applies location aliases to the corresponding location fields and resource identifiers', () => {
    expect(isClientLocationFieldHidden(['location_address'], 'address_line1')).toBe(true);
    expect(isClientLocationFieldHidden(['fields.client_locations.city'], 'city')).toBe(true);
    expect(isClientLocationFieldHidden(['location_phone'], 'fax_extension')).toBe(true);
    expect(isClientLocationFieldHidden(['location_email'], 'email')).toBe(true);
    expect(isClientLocationResourceHidden(['client_locations'])).toBe(true);
    expect(isClientLocationResourceHidden(['fields.client_locations.location_id'])).toBe(true);
    expect(isClientLocationResourceHidden(['fields.client_locations.city'])).toBe(false);
    expect(isClientLocationResourceHidden([])).toBe(false);
  });

  it('uses the same nested-path matcher for derived and source aliases', () => {
    expect(isFieldHiddenByRedaction(['fields.properties.website'], ['url', 'properties.website'])).toBe(true);
    expect(isFieldHiddenByRedaction(['properties'], ['properties.website'])).toBe(true);
    expect(isFieldHiddenByRedaction(['properties.website.extra'], ['properties.website'])).toBe(true);
  });

  it('matches square, wide, prefixed, wildcard, and whole-resource logo keys for read and update', () => {
    const logoKeys = [
      'logoUrl',
      'logo',
      'client_logo_url',
      'logoWideUrl',
      'logo_wide_url',
      'properties.logo',
    ];
    const prefixes = ['', 'fields.', 'client.', 'clients.', 'values.', 'fields.clients.', 'fields.client.', 'fields.values.'];

    for (const key of logoKeys) {
      for (const prefix of prefixes) {
        const entry = `${prefix}${key}`;
        expect(isClientLogoHidden([entry]), `read hidden: ${entry}`).toBe(true);
        expect(isClientLogoWriteRestricted([entry]), `write restricted: ${entry}`).toBe(true);
        expect(canChangeClientLogo([entry], []), `read denies logo change: ${entry}`).toBe(false);
        expect(canChangeClientLogo([], [entry]), `update denies logo change: ${entry}`).toBe(false);
      }
    }

    for (const broadRule of ['*', 'fields', 'client', 'clients', 'fields.client', 'fields.clients', 'values.client', 'clients.*', 'properties', 'properties.*']) {
      expect(isClientLogoHidden([broadRule]), `read broad rule: ${broadRule}`).toBe(true);
      expect(isClientLogoWriteRestricted([broadRule]), `write broad rule: ${broadRule}`).toBe(true);
      expect(canChangeClientLogo([broadRule], []), `read broad denies: ${broadRule}`).toBe(false);
      expect(canChangeClientLogo([], [broadRule]), `update broad denies: ${broadRule}`).toBe(false);
    }

    for (const unrelated of ['tax_id_number', 'properties.website', 'location_address', 'billing_email']) {
      expect(isClientLogoHidden([unrelated]), `read unrelated: ${unrelated}`).toBe(false);
      expect(isClientLogoWriteRestricted([unrelated]), `write unrelated: ${unrelated}`).toBe(false);
      expect(canChangeClientLogo([unrelated], [unrelated]), `unrelated allows: ${unrelated}`).toBe(true);
    }
    expect(canChangeClientLogo([], [])).toBe(true);
  });

  it('hides the logo when client name is read-hidden but keeps logo editing when only client name is write-restricted', () => {
    for (const nameKey of ['client_name', 'clientName', 'name', 'clients.client_name', 'client.name', 'fields.client_name', 'values.clientName']) {
      expect(isClientLogoHidden([nameKey]), `read name alias hides logo: ${nameKey}`).toBe(true);
      expect(isClientLogoWriteRestricted([nameKey]), `update name alias allows logo: ${nameKey}`).toBe(false);
      expect(canChangeClientLogo([nameKey], []), `read name denies logo change: ${nameKey}`).toBe(false);
      expect(canChangeClientLogo([], [nameKey]), `update name allows logo change: ${nameKey}`).toBe(true);
    }
  });
});
