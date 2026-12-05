import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { displayAddressField, displayCountry, formatPostalAddress } from '@alga-psa/core';
import { parseSupportContactDisplay } from './supportContactDisplay';

/**
 * Which location of the tenant's own company a caller wants.
 *
 * Invoices and quotes speak to accounts payable, so they ask for 'billing'.
 * A support block points a client at the main office, so it asks for 'default'.
 */
export type TenantLocationPreference = 'billing' | 'default';

const LOCATION_ORDER: Record<TenantLocationPreference, string> = {
  billing: 'cl.is_billing_address DESC NULLS LAST, cl.is_default DESC NULLS LAST',
  default: 'cl.is_default DESC NULLS LAST, cl.is_billing_address DESC NULLS LAST',
};

const asTrimmedString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * The client the tenant marked as its own company, joined to the location the
 * caller prefers. One query shared by every surface that prints the MSP's own
 * contact details, so they cannot drift apart.
 */
export async function fetchTenantDefaultCompanyLocationRow(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  prefer: TenantLocationPreference,
): Promise<Record<string, unknown> | undefined> {
  const db = tenantDb(knexOrTrx, tenant);
  const query = db.table('tenant_companies as tc')
    .select(
      'tc.client_id',
      'c.client_name',
      'cl.phone',
      'cl.email',
      'cl.address_line1',
      'cl.address_line2',
      'cl.address_line3',
      'cl.city',
      'cl.state_province',
      'cl.postal_code',
      'cl.country_name'
    )
    .where({ 'tc.is_default': true })
    .whereNull('tc.deleted_at')
    .orderByRaw(LOCATION_ORDER[prefer]);
  db.tenantJoin(query, 'clients as c', 'tc.client_id', 'c.client_id');
  db.tenantJoin(query, 'client_locations as cl', 'c.client_id', 'cl.client_id', {
    type: 'left',
    on(join) {
      join.andOn(function preferredLocation() {
        this.on('cl.is_billing_address', '=', knexOrTrx.raw('true'))
          .orOn('cl.is_default', '=', knexOrTrx.raw('true'));
      });
    },
  });

  return query.first<Record<string, unknown>>();
}

export function buildLocationAddress(record: Record<string, unknown> | null | undefined): string | null {
  if (!record) {
    return null;
  }

  const parts = [
    displayAddressField(record.address_line1),
    displayAddressField(record.address_line2),
    displayAddressField(record.address_line3),
    displayAddressField(record.city),
    displayAddressField(record.state_province),
    displayAddressField(record.postal_code),
    displayCountry(record.country_name),
    displayAddressField(record.location_address),
    displayAddressField(record.address),
  ]
    .filter((value, index, collection) => value.length > 0 && collection.indexOf(value) === index);

  return formatPostalAddress(parts) || null;
}

/** What the client portal prints under "Need help?". */
export interface TenantSupportContact {
  phone: string | null;
  email: string | null;
  address: string | null;
}

/** Which of those lines the admin chose to publish. */
export {
  parseSupportContactDisplay,
  SUPPORT_CONTACT_DISPLAY_NONE,
  type TenantSupportContactDisplay,
} from './supportContactDisplay';

/**
 * The contact a client should reach the MSP on, resolved field by field: what
 * the admin typed under Settings -> Client Portal -> Branding wins, and each
 * field left blank falls back to the tenant's own company location. There is no
 * support-address field, so the address always comes from that location.
 *
 * Only the lines the admin ticked are resolved at all, so an unpublished field
 * never reaches a portal client. Null when nothing is ticked or nothing
 * resolves — the portal then prints no block.
 */
export async function resolveTenantSupportContact(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  support: { supportEmail?: unknown; supportPhone?: unknown; supportContactDisplay?: unknown },
): Promise<TenantSupportContact | null> {
  const display = parseSupportContactDisplay(support.supportContactDisplay);

  // Nothing published: skip the lookup entirely, which is every tenant that
  // has not opted in.
  if (!display.phone && !display.email && !display.address) {
    return null;
  }

  const location = await fetchTenantDefaultCompanyLocationRow(knexOrTrx, tenant, 'default');

  const contact: TenantSupportContact = {
    phone: display.phone
      ? asTrimmedString(support.supportPhone) || asTrimmedString(location?.phone) || null
      : null,
    email: display.email
      ? asTrimmedString(support.supportEmail) || asTrimmedString(location?.email) || null
      : null,
    address: display.address ? buildLocationAddress(location) : null,
  };

  return contact.phone || contact.email || contact.address ? contact : null;
}
