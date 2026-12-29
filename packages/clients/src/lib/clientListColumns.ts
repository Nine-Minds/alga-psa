import type { TableListColumns } from '@alga-psa/list-views';

export interface ListColumn {
  id: string;
  labelKey: string;
  label: string;
  hiddenByDefault?: boolean;
  required?: boolean;
  position?: 'first' | 'last';
}

export const OPTIONAL_CLIENT_COLUMNS = [
  { id: 'location_email', labelKey: 'clientLocations.email', label: 'Email', hiddenByDefault: true },
  { id: 'city', labelKey: 'clientLocations.city', label: 'City', hiddenByDefault: true },
  { id: 'state_province', labelKey: 'clientLocations.stateProvince', label: 'State/province', hiddenByDefault: true },
  { id: 'country_name', labelKey: 'clientLocations.country', label: 'Country', hiddenByDefault: true },
] as const satisfies readonly ListColumn[];

export const CLIENT_LIST_COLUMNS: readonly ListColumn[] = [
  { id: 'checkbox', labelKey: '', label: '', position: 'first' },
  { id: 'client_name', labelKey: 'clientsList.name', label: 'Name', required: true },
  { id: 'created_at', labelKey: 'clientsList.created', label: 'Created' },
  { id: 'client_type', labelKey: 'clientsList.type', label: 'Type' },
  { id: 'phone_no', labelKey: 'clientsList.phone', label: 'Phone' },
  { id: 'address', labelKey: 'clientsList.address', label: 'Address' },
  { id: 'account_manager_full_name', labelKey: 'clientsList.accountManager', label: 'Account manager' },
  { id: 'url', labelKey: 'clientsList.url', label: 'URL' },
  { id: 'tags', labelKey: 'clientsList.tags', label: 'Tags' },
  ...OPTIONAL_CLIENT_COLUMNS,
  { id: 'actions', labelKey: '', label: '', position: 'last' },
];

export const CONTACT_LIST_COLUMNS: readonly ListColumn[] = [
  { id: 'full_name', labelKey: 'contactsPage.table.name', label: 'Name', required: true },
  { id: 'created_at', labelKey: 'contactsPage.table.created', label: 'Created' },
  { id: 'email', labelKey: 'contactsPage.table.email', label: 'Email' },
  { id: 'default_phone_number', labelKey: 'contactsPage.table.phoneNumber', label: 'Phone number' },
  { id: 'primaryLocation', labelKey: 'contactsPage.table.location', label: 'Location' },
  { id: 'client_name', labelKey: 'contactsPage.table.client', label: 'Client' },
  { id: 'tags', labelKey: 'contactsPage.table.tags', label: 'Tags' },
  { id: 'actions', labelKey: '', label: '', position: 'last' },
];

export interface ListColumnPreferences {
  columnVisibility: Record<string, boolean>;
  columnOrder: string[];
}

export function normalizeListColumns(
  catalog: readonly ListColumn[],
  { columnVisibility, columnOrder }: TableListColumns = {},
): ListColumnPreferences {
  const visibility = Object.fromEntries(catalog.map(({ id, position, required, hiddenByDefault }) => [
    id,
    position || required ? true : (columnVisibility?.[id] ?? !hiddenByDefault),
  ]));
  const movable = new Set(catalog.filter(({ id, position }) => !position && visibility[id]).map(({ id }) => id));
  // Hidden, unknown and duplicate IDs have no effect on the displayed order.
  const ordered = (columnOrder ?? []).filter((id) => movable.delete(id));
  return {
    columnVisibility: visibility,
    columnOrder: [
      ...catalog.filter(({ position }) => position === 'first').map(({ id }) => id),
      ...ordered,
      ...movable,
      ...catalog.filter(({ position }) => position === 'last').map(({ id }) => id),
    ],
  };
}
