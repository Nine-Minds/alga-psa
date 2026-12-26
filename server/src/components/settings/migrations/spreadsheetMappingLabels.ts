import type { AmpEntityType } from '@alga-psa/migration-spec';
import type { MigrationTranslate } from './migrationUi';

/** The fields a spreadsheet column can go to. Amounts are named as amounts: the cells hold decimals, not minor units. */
export const SPREADSHEET_FIELD_LABELS = {
  source_record_id: 'ID in the source system',
  created_at: 'Created on',
  updated_at: 'Last changed on',
  closed_at: 'Closed on',
  name: 'Name',
  website: 'Website',
  phone: 'Phone',
  address_line1: 'Address line 1',
  address_line2: 'Address line 2',
  city: 'City',
  region: 'State / region',
  postal_code: 'Postal code',
  country_code: 'Country code',
  full_name: 'Full name',
  client_name: 'Client name',
  first_name: 'First name',
  last_name: 'Last name',
  email: 'Email',
  job_title: 'Job title',
  title: 'Title',
  description: 'Description',
  status_name: 'Status',
  priority_name: 'Priority',
  category_name: 'Category',
  source_ticket_number: 'Ticket number in the source system',
  body: 'Comment text',
  author_name: 'Author name',
  author_organization: 'Author organization',
  is_internal: 'Internal comment (yes/no)',
  publication_state: 'Publication state (draft, scheduled, published, cancelled)',
  scheduled_at: 'Scheduled for',
  published_at: 'Published on',
  asset_type_name: 'Asset type',
  asset_tag: 'Asset tag',
  tag: 'Asset tag (older format)',
  status: 'Status',
  serial_number: 'Serial number',
  manufacturer: 'Manufacturer',
  model: 'Model',
  purchase_date: 'Purchase date',
  warranty_ends_on: 'Warranty end date',
  assignee_external_identifier: 'Assigned person (source ID)',
  sku: 'SKU',
  unit_of_measure: 'Unit of measure',
  price_minor: 'Price (amount)',
  price_currency: 'Price currency',
  cost_minor: 'Cost (amount)',
  cost_currency: 'Cost currency',
  is_active: 'Active (yes/no)',
  vendor_name: 'Vendor name',
  product_sku: 'Product SKU',
  vendor_sku: 'Vendor SKU',
  unit_cost_minor: 'Unit cost (amount)',
  lead_time_days: 'Lead time (days)',
  is_preferred: 'Preferred vendor (yes/no)',
  organization_link: 'Client (source ID)',
  ticket_link: 'Ticket (source ID)',
  parent_link: 'Reply to comment (source ID)',
} as const;

type FieldLabel = keyof typeof SPREADSHEET_FIELD_LABELS;

const LINK_LABELS: Record<string, FieldLabel> = {
  organization_package_record_id: 'organization_link',
  ticket_package_record_id: 'ticket_link',
  parent_package_record_id: 'parent_link',
};

/** Null for a field without a label of its own. */
function fieldLabelKey(entityType: AmpEntityType, target: string): FieldLabel | null {
  if (entityType === 'contacts' && target === 'title') return 'job_title';
  const key = LINK_LABELS[target] ?? target;
  return Object.hasOwn(SPREADSHEET_FIELD_LABELS, key) ? key as FieldLabel : null;
}

export function spreadsheetFieldLabel(entityType: AmpEntityType, target: string, translate: MigrationTranslate): string {
  const key = fieldLabelKey(entityType, target);
  // What is left are links that only appear when a file has a column of exactly that name.
  return key
    ? translate(`importExport.migration.spreadsheet.fields.${key}`, { defaultValue: SPREADSHEET_FIELD_LABELS[key] })
    : translate('importExport.migration.spreadsheet.fields.other_link', { defaultValue: 'Link to another record: {{column}}', column: target });
}
