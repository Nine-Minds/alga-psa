import type { IClientLocation } from '@alga-psa/types';
import { isFieldHiddenByRedaction, isResourceHiddenByRedaction } from './redaction';

const CLIENT_QUICK_VIEW_FIELD_ALIASES: Record<string, string[]> = {
  location_email: ['email'],
  location_phone: ['phone', 'phone_no', 'fax'],
  location_phone_extension: ['phone', 'phone_no', 'fax', 'phone_extension'],
  location_country_code: ['country', 'country_code'],
  location_address: [
    'address', 'address_line1', 'address_line2', 'address_line3', 'city',
    'state_province', 'postal_code', 'country', 'country_code', 'country_name', 'region_code',
  ],
  account_manager_full_name: ['account_manager_id'],
  url: ['properties.website'],
  'properties.website': ['url'],
  client_id: ['id'],
  client_name: ['clientName', 'name'],
  logoUrl: ['logo', 'properties.logo', 'client_name', 'clientName', 'name'],
  logoWideUrl: ['logo_wide_url', 'properties.logo', 'client_name', 'clientName', 'name'],
};

export function isClientQuickViewFieldHidden(redactedFields: readonly string[], field: string, includeDescendants = true): boolean {
  const aliases = Object.hasOwn(CLIENT_QUICK_VIEW_FIELD_ALIASES, field) ? CLIENT_QUICK_VIEW_FIELD_ALIASES[field] : [];
  return isResourceHiddenByRedaction(redactedFields, ['client', 'clients'])
    || (field.startsWith('location_') && isResourceHiddenByRedaction(redactedFields, ['client_locations']))
    || isFieldHiddenByRedaction(redactedFields, [
      field,
      `clients.${field}`,
      `client.${field}`,
      `values.${field}`,
      ...aliases,
      ...aliases.flatMap((alias) => [`clients.${alias}`, `client.${alias}`, `values.${alias}`]),
      ...(field.startsWith('location_') ? aliases.map((alias) => `client_locations.${alias}`) : []),
    ], includeDescendants);
}

const CLIENT_LOGO_FIELD_KEYS = [
  'logoUrl',
  'logo',
  'client_logo_url',
  'logoWideUrl',
  'logo_wide_url',
  'properties.logo',
] as const;

export function isClientLogoHidden(readFields: readonly string[]): boolean {
  return isClientQuickViewFieldHidden(readFields, 'logoUrl')
    || isClientQuickViewFieldHidden(readFields, 'logoWideUrl')
    || isClientQuickViewFieldHidden(readFields, 'client_logo_url');
}

export function isClientLogoWriteRestricted(updateFields: readonly string[]): boolean {
  return isResourceHiddenByRedaction(updateFields, ['client', 'clients'])
    || isFieldHiddenByRedaction(
      updateFields,
      CLIENT_LOGO_FIELD_KEYS.flatMap((key) => [key, `clients.${key}`, `client.${key}`, `values.${key}`]),
    );
}

export function canChangeClientLogo(readFields: readonly string[], updateFields: readonly string[]): boolean {
  return !isClientLogoHidden(readFields) && !isClientLogoWriteRestricted(updateFields);
}

export function isClientTagFieldHidden(redactedFields: readonly string[]): boolean {
  return isClientQuickViewFieldHidden(redactedFields, 'tags')
    || isClientQuickViewFieldHidden(redactedFields, 'displayTags');
}

/** Whether the properties object itself is hidden, excluding redactions of individual aliases inside it. */
export function isClientQuickViewPropertiesHidden(redactedFields: readonly string[]): boolean {
  return isClientQuickViewFieldHidden(redactedFields, 'properties', false);
}

export function isClientPropertyObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function hasHiddenClientProperty(
  properties: Record<string, unknown> | unknown[], fields: readonly string[], parent: string,
): boolean {
  return Object.entries(properties).some(([key, value]) => {
    const path = `${parent}.${key}`;
    return isClientQuickViewFieldHidden(fields, path, false)
      || ((isClientPropertyObject(value) || Array.isArray(value)) && hasHiddenClientProperty(value, fields, path));
  });
}

/** Project nested properties while retaining siblings of a restricted leaf. */
export function projectClientQuickViewProperties(
  properties: Record<string, unknown>, fields: readonly string[], maskedValue?: null, parent = 'properties',
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(properties).flatMap(([key, value]) => {
    const path = `${parent}.${key}`;
    if (isClientQuickViewFieldHidden(fields, path, false)
      || (Array.isArray(value) && hasHiddenClientProperty(value, fields, path))) {
      return maskedValue === null ? [[key, null]] : [];
    }
    return [[key, isClientPropertyObject(value) ? projectClientQuickViewProperties(value, fields, maskedValue, path) : value]];
  }));
}

export function isContactIdentityHidden(fields: readonly string[]): boolean {
  return isResourceHiddenByRedaction(fields, ['contact', 'contacts'])
    || isFieldHiddenByRedaction(fields, ['id', 'contact_name_id', 'contactId', 'full_name', 'contact_name', 'name']
      .flatMap((alias) => [alias, `contacts.${alias}`, `contact.${alias}`, `values.${alias}`]));
}

const CLIENT_LOCATION_FIELD_SOURCES: Partial<Record<keyof IClientLocation, string>> = {
  email: 'location_email',
  phone: 'location_phone', phone_extension: 'location_phone',
  fax: 'location_phone', fax_extension: 'location_phone',
  address_line1: 'location_address', address_line2: 'location_address', address_line3: 'location_address',
  city: 'location_address', state_province: 'location_address', postal_code: 'location_address',
  country_code: 'location_address', country_name: 'location_address', region_code: 'location_address',
};

export function isClientLocationFieldHidden(redactedFields: readonly string[], field: string): boolean {
  return (field === 'phone_extension' && isClientQuickViewFieldHidden(redactedFields, 'location_phone_extension'))
    || isClientQuickViewFieldHidden(redactedFields, CLIENT_LOCATION_FIELD_SOURCES[field as keyof IClientLocation] ?? field)
    || isFieldHiddenByRedaction(redactedFields, [field, `clients.${field}`, `client_locations.${field}`]);
}

/** A phone or fax write can also set its extension during normalization. */
export function isClientLocationFieldWriteRestricted(fields: readonly string[], field: string): boolean {
  return isClientLocationFieldHidden(fields, field)
    || ((field === 'phone' || field === 'fax') && isClientLocationFieldHidden(fields, `${field}_extension`));
}

export function isClientLocationResourceHidden(redactedFields: readonly string[]): boolean {
  return isResourceHiddenByRedaction(redactedFields, ['client_locations'])
    || isClientLocationFieldHidden(redactedFields, 'location_id')
    || isClientLocationFieldHidden(redactedFields, 'client_id');
}
