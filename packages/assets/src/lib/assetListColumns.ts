import type { ListColumn, ListColumnCatalog } from '@alga-psa/types';

/** `labelKey` is the one of the table header, so the panel and the table say the same. */
const column = <Id extends string>(id: Id, labelKey: string, label: string, more: Omit<ListColumn, 'id' | 'labelKey' | 'label'> = {}) =>
  ({ id, labelKey: `assetDashboardClient.table.${labelKey}`, label, ...more });

const COLUMNS = [
  { id: 'select' as const, labelKey: '', label: '', fixed: 'first' as const },
  column('name', 'name', 'Name', { required: true }),
  // Composite cells (see assetListCells): each pairs a signal with its qualifier.
  column('agent', 'agent', 'Agent'),
  column('patching', 'patching', 'Patching'),
  column('coverage', 'coverage', 'Coverage'),
  column('asset_tag', 'tag', 'Tag', { hiddenByDefault: true }),
  column('asset_type', 'type', 'Type', { hiddenByDefault: true }),
  column('details', 'details', 'Details', { hiddenByDefault: true }),
  column('status', 'status', 'Status', { hiddenByDefault: true }),
  // The plain single value beside the composite 'agent'.
  column('agent_status', 'agentStatus', 'Agent status', { hiddenByDefault: true }),
  column('client_name', 'client', 'Client'),
  column('contact_name', 'assignedTo', 'Assigned to', { hiddenByDefault: true }),
  // Views saved before asset checkout do not name these two, and keep them hidden.
  column('held_by', 'heldBy', 'Held by', { addedLater: true }),
  column('due', 'due', 'Due', { addedLater: true }),
  column('group', 'group', 'Group', { hiddenByDefault: true }),
  column('import_source', 'importSource', 'Import source', { hiddenByDefault: true }),
  column('manufacturer', 'manufacturer', 'Manufacturer', { hiddenByDefault: true }),
  column('model', 'model', 'Model', { hiddenByDefault: true }),
  column('location', 'location', 'Location'),
  { id: 'actions' as const, labelKey: '', label: '', fixed: 'last' as const },
];

export type AssetColumnId = (typeof COLUMNS)[number]['id'];

const catalogWithout = (...hidden: AssetColumnId[]): ListColumnCatalog => ({
  namespace: 'msp/assets',
  columns: COLUMNS.filter(({ id }) => !hidden.includes(id)),
});

/** Every column an asset view can name, whatever the asset-checkout flag says. */
export const ASSET_LIST_COLUMNS = catalogWithout();

const WITH_CHECKOUT = catalogWithout('contact_name');
const WITHOUT_CHECKOUT = catalogWithout('held_by', 'due');

/** S36: asset checkout replaces "Assigned to" with "Held by" and "Due". */
export const assetListColumns = (checkoutEnabled: boolean): ListColumnCatalog =>
  (checkoutEnabled ? WITH_CHECKOUT : WITHOUT_CHECKOUT);
