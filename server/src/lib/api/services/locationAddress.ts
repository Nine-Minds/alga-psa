import { formatPostalAddress, type PostalAddressLocation } from '@alga-psa/core/address';
import type { Knex } from 'knex';

export interface LocationAddressParts {
  location_address_parts: PostalAddressLocation | null;
}

// Both queries join the location as cl. Keep the raw fields in a separate
// object so they cannot collide with fields on the client or ticket.
export function selectLocationAddressParts(knex: Knex): Knex.Raw {
  return knex.raw(`json_build_object(
    'address_line1', cl.address_line1,
    'address_line2', cl.address_line2,
    'address_line3', cl.address_line3,
    'city', cl.city,
    'state_province', cl.state_province,
    'postal_code', cl.postal_code,
    'country_name', cl.country_name
  ) as location_address_parts`);
}

export function formatRestLocationAddress(location: PostalAddressLocation | null): string | null {
  return formatPostalAddress([
    location?.address_line1,
    location?.address_line2,
    location?.address_line3,
    location?.city,
    location?.state_province,
    location?.postal_code,
    location?.country_name,
  ]) || null;
}
