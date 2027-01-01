import { describe, expect, it } from 'vitest';
import type { ListViewAdapter } from '@alga-psa/types';
import stored from '../../../../../packages/list-views/src/lib/__fixtures__/storedViewsFromMain.json';
import { createClientListViewAdapter, createContactListViewAdapter } from '../../../../../packages/clients/src/lib/clientListViewAdapters';
import { assetListColumns } from '../../../../../packages/assets/src/lib/assetListColumns';
import { createAssetListViewAdapter } from '../../../../../packages/assets/src/lib/assetListViewAdapter';
import { getListViewDefinition, migrateListViewSettings } from '../../../../../packages/list-views/src/lib/registry';
import { createProjectListViewAdapter } from '../../../../../packages/projects/src/lib/projectListViewAdapter';
import { TICKET_COLUMNS } from '../../../../../packages/tickets/src/lib/ticketColumnCatalog';
import { createTicketListViewAdapter } from '../../../../../packages/tickets/src/lib/ticketListViewAdapter';
import { resolveTicketViewSettings, sanitizeStoredTicketView } from '../../../../../packages/tickets/src/lib/ticketViewSettings';

/**
 * `storedViewsFromMain.json` holds views and ticket defaults as the lists stored them before there
 * was one list view control, with what the code of that time made of each. They must open the same.
 */

const ticketColumns = ({ columnOrder, columnVisibility }: { columnOrder: string[]; columnVisibility: Record<string, boolean> }) =>
  columnOrder.filter((id) => columnVisibility[id] && TICKET_COLUMNS.find((column) => column.id === id)?.kind !== 'folded');

const everyone = sanitizeStoredTicketView(stored.ticketDefaults[0].tenant);
const table = { filters: {}, sort: { by: 'x', direction: 'asc' }, pageSize: 10 };
const tickets = { filters: {}, presentation: resolveTicketViewSettings({ tenant: everyone }), pageSize: 10 };

const adapters: Record<string, (view: { checkoutEnabled?: boolean }) => ListViewAdapter<any, any>> = {
  clients: () => createClientListViewAdapter({ defaultPageSize: 10 }),
  contacts: () => createContactListViewAdapter({ defaultPageSize: 10 }),
  assets: ({ checkoutEnabled }) => createAssetListViewAdapter({ defaultPageSize: 10, columnCatalog: assetListColumns(checkoutEnabled === true) }),
  projects: () => createProjectListViewAdapter({
    defaultFilters: { status: 'active' }, defaultSort: { by: 'project_name', direction: 'asc' }, defaultPageSize: 10, known: {},
  }),
  tickets: () => createTicketListViewAdapter({
    neutralFilters: () => ({
      statusId: '__status_filter__:open', priorityId: 'all', showOpenOnly: true, boardFilterState: 'active',
      bundleView: 'bundled', searchQuery: '', sortBy: 'entered_at', sortDirection: 'desc',
    }),
    resolveBaselineForBoard: () => tickets.presentation,
    baseline: (live) => live,
    known: {},
  }),
};

/** The only two that change, on purpose: these columns now stay at the ends and can not be hidden. */
const CHANGED: Record<string, string[]> = {
  'a column switched off and on again lies after the row menu':
    ['select', 'name', 'agent', 'patching', 'coverage', 'client_name', 'location', 'asset_tag', 'actions'],
  'checkbox and name columns hidden': ['select', 'name', 'agent', 'client_name', 'location', 'actions'],
};

const VIP_TAG_ID = 'a0000000-0000-4000-8000-000000000001';

/** Projects views have since moved to version 2, where tags are ids: they are upgraded as they are read. */
function asRead(view: (typeof stored.views)[number]) {
  if (view.list !== 'projects') return view;
  const settings = migrateListViewSettings(getListViewDefinition('projects')!, view.settings as any, 1, {
    projectTagIdsByText: new Map([['vip', VIP_TAG_ID]]),
  });
  const { tags: _tags, ...filters } = (view.applied as any).filters;
  return { ...view, settings, applied: { ...view.applied, filters: { ...filters, tagIds: [VIP_TAG_ID] } } };
}

describe('views stored before the list view control', () => {
  it.each(stored.views.map((view) => [`${view.list}: ${view.name}`, view] as const))('opens as before and unchanged: %s', (_title, asStored) => {
    const view = asRead(asStored) as any;
    const adapter = adapters[view.list](view);
    const applied = adapter.apply(view.settings, view.list === 'tickets' ? tickets : table);
    expect(applied).toMatchObject(view.applied);
    expect(view.list === 'tickets' ? ticketColumns(applied.presentation) : applied.columnOrder).toEqual(CHANGED[view.name] ?? view.shown);
    expect(adapter.differs(applied, view.settings)).toBe(false);
  });

  it.each(stored.ticketDefaults.map((view) => [view.name, view] as const))('resolves as before: %s', (_title, { board, tenant, resolved }) => {
    expect(resolveTicketViewSettings({ board: sanitizeStoredTicketView(board), tenant: sanitizeStoredTicketView(tenant) })).toEqual(resolved);
  });
});
