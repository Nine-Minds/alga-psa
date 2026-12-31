import type { ListColumn, ListColumnCatalog } from '@alga-psa/types';

export const OPTIONAL_CLIENT_COLUMNS = [
  { id: 'location_email', labelKey: 'clientLocations.email', label: 'Email', hiddenByDefault: true },
  { id: 'city', labelKey: 'clientLocations.city', label: 'City', hiddenByDefault: true },
  { id: 'state_province', labelKey: 'clientLocations.stateProvince', label: 'State/province', hiddenByDefault: true },
  { id: 'country_name', labelKey: 'clientLocations.country', label: 'Country', hiddenByDefault: true },
] as const satisfies readonly ListColumn[];

/** The columns of the client list, for `ListViewMenu`, the saved views and the table. */
export const CLIENT_LIST_COLUMNS: ListColumnCatalog = {
  namespace: 'msp/clients',
  columns: [
    { id: 'checkbox', labelKey: '', label: '', fixed: 'first' },
    { id: 'client_name', labelKey: 'clientsList.name', label: 'Name', required: true },
    { id: 'created_at', labelKey: 'clientsList.created', label: 'Created' },
    { id: 'client_type', labelKey: 'clientsList.type', label: 'Type' },
    { id: 'phone_no', labelKey: 'clientsList.phone', label: 'Phone' },
    { id: 'address', labelKey: 'clientsList.address', label: 'Address' },
    { id: 'account_manager_full_name', labelKey: 'clientsList.accountManager', label: 'Account manager' },
    { id: 'url', labelKey: 'clientsList.url', label: 'URL' },
    { id: 'tags', labelKey: 'clientsList.tags', label: 'Tags' },
    ...OPTIONAL_CLIENT_COLUMNS,
    { id: 'actions', labelKey: '', label: '', fixed: 'last' },
  ],
};

export const CONTACT_LIST_COLUMNS: ListColumnCatalog = {
  namespace: 'msp/contacts',
  columns: [
    { id: 'full_name', labelKey: 'contactsPage.table.name', label: 'Name', required: true },
    { id: 'created_at', labelKey: 'contactsPage.table.created', label: 'Created' },
    { id: 'email', labelKey: 'contactsPage.table.email', label: 'Email' },
    { id: 'default_phone_number', labelKey: 'contactsPage.table.phoneNumber', label: 'Phone number' },
    { id: 'primaryLocation', labelKey: 'contactsPage.table.location', label: 'Location' },
    { id: 'client_name', labelKey: 'contactsPage.table.client', label: 'Client' },
    { id: 'tags', labelKey: 'contactsPage.table.tags', label: 'Tags' },
    { id: 'actions', labelKey: '', label: '', fixed: 'last' },
  ],
};
