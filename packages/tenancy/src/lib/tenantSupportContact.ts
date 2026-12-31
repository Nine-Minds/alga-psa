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
  // A support block is published to clients, so a location the admin
  // deactivated sorts last — behind any office still in use. is_active is
  // nullable, and a null there has always meant active.
  default: '(cl.is_active IS NOT FALSE) DESC, cl.is_default DESC NULLS LAST, cl.is_billing_address DESC NULLS LAST',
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
      'cl.country_code',
      'cl.country_name',
      'cl.is_active'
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
 * The contact details on the tenant's own company location: what a support
 * field left blank falls back to, and the only source of the address line
 * (there is no support-address field). Null when that company, its location or
 * every one of its contact fields is missing.
 *
 * A location the admin deactivated is not an address to send clients to, so it
 * is dropped: the query sorts active locations first, and if the only match is
 * a retired one there is no contact at all. Invoices keep their own rule.
 */
export async function fetchTenantCompanyContact(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
): Promise<TenantSupportContact | null> {
  const row = await fetchTenantDefaultCompanyLocationRow(knexOrTrx, tenant, 'default');
  const location = row?.is_active === false ? undefined : row;

  const contact: TenantSupportContact = {
    phone: asTrimmedString(location?.phone) || null,
    email: asTrimmedString(location?.email) || null,
    address: buildLocationAddress(location),
  };

  return contact.phone || contact.email || contact.address ? contact : null;
}

/**
 * Which lines the portal may print, field by field: what the admin typed under
 * Settings -> Client Portal -> Branding wins, anything blank falls back to the
 * company contact above, and an unticked line is left out entirely. Pure, so
 * one company lookup can serve both this and the settings form's preview.
 */
export function selectPublishedSupportLines(
  support: { supportEmail?: unknown; supportPhone?: unknown; supportContactDisplay?: unknown },
  company: TenantSupportContact | null,
): TenantSupportContact | null {
  const display = parseSupportContactDisplay(support.supportContactDisplay);

  const contact: TenantSupportContact = {
    phone: display.phone
      ? asTrimmedString(support.supportPhone) || company?.phone || null
      : null,
    email: display.email
      ? asTrimmedString(support.supportEmail) || company?.email || null
      : null,
    address: display.address ? company?.address ?? null : null,
  };

  return contact.phone || contact.email || contact.address ? contact : null;
}

/**
 * The contact a client should reach the MSP on, resolved as above.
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

  return selectPublishedSupportLines(support, await fetchTenantCompanyContact(knexOrTrx, tenant));
}
