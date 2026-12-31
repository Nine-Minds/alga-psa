import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { DEFAULT_TAB_BY_PATH, getBreadcrumbTrailByPath, getMenuItemNameByPath } from '../../../components/layout/Header';
import { CO_MANAGED_BREADCRUMB_ONLY_ITEMS, CO_MANAGED_MENU_GROUP } from '../../../config/coManagedMenu';
import {
  billingNavigationSections,
  bottomMenuItems,
  extensionsNavigationSections,
  inventoryNavigationSections,
  menuItems,
  settingsNavigationSections,
  type MenuItem,
  type NavigationSection,
} from '../../../config/menuConfig';
import { billingTabDefinitions } from '@alga-psa/billing/components/billing-dashboard/billingTabsConfig';
import type { PageCrumb } from '@alga-psa/ui/components/RecordCrumb';

const translate = (_key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? '');

/** The trail for a full address, query included. */
const trailAt = (address: string, page?: PageCrumb, t = translate) => {
  const [path, query] = address.split('?');
  return getBreadcrumbTrailByPath(path, t, undefined, page, query);
};

const trailNames = (path: string | null | undefined) =>
  getBreadcrumbTrailByPath(path, translate).map((crumb) => crumb.name);

describe('getMenuItemNameByPath', () => {
  it('prefers the most specific nested route for the maintenance breadcrumb', () => {
    expect(getMenuItemNameByPath('/msp/assets/maintenance', translate)).toBe('Maintenance');
  });

  it('preserves existing parent and nested route labels', () => {
    expect(getMenuItemNameByPath('/msp/assets', translate)).toBe('All assets');
    expect(getMenuItemNameByPath('/msp/documents', translate)).toBe('All documents');
  });

  it('labels the tickets list and the recurring tickets page', () => {
    expect(getMenuItemNameByPath('/msp/tickets', translate)).toBe('All tickets');
    expect(getMenuItemNameByPath('/msp/tickets/recurring', translate)).toBe('Recurring tickets');
    expect(getMenuItemNameByPath('/msp/tickets/recurring/new', translate)).toBe('Recurring tickets');
  });

  it('uses the specific settings route instead of the settings landing page', () => {
    expect(getMenuItemNameByPath('/msp/settings/integrations', translate)).toBe('Integrations');
  });

  it('labels workflow run pages as Workflows instead of falling back to Dashboard', () => {
    expect(getMenuItemNameByPath('/msp/workflows/runs/3f2c9a8e-0000-4000-8000-000000000001', translate)).toBe('Workflows');
    expect(getMenuItemNameByPath('/msp/workflow-control', translate)).toBe('Control panel');
  });
});

describe('getBreadcrumbTrailByPath', () => {
  it('names the co-managed export workspace page instead of the Dashboard fallback', () => {
    const trail = getBreadcrumbTrailByPath('/msp/co-management/export', translate);
    expect(trail[trail.length - 1].name).toBe('Export workspace');
    expect(trailNames('/msp/co-management/export')).not.toContain('Dashboard');
  });

  it('names the parent section ahead of the sub-page', () => {
    expect(trailNames('/msp/assets/custody')).toEqual(['Assets', 'Equipment in custody']);
    expect(trailNames('/msp/assets/checkouts')).toEqual(['Assets', 'Checkouts']);
    expect(trailNames('/msp/assets/maintenance')).toEqual(['Assets', 'Maintenance']);
    expect(trailNames('/msp/tickets/recurring')).toEqual(['Tickets', 'Recurring tickets']);
    expect(trailNames('/msp/knowledge-base')).toEqual(['Documents', 'Knowledge base']);
  });

  it('leaves a top-level page as a single crumb', () => {
    expect(trailNames('/msp/clients')).toEqual(['Clients']);
    expect(trailNames('/msp/reports')).toEqual(['Reports']);
  });

  it.each([
    ['Tickets', '/msp/tickets/recurring', '/msp/tickets'],
    ['Service requests', '/msp/service-requests/submit', '/msp/service-requests'],
    ['Projects', '/msp/projects/templates', '/msp/projects'],
    ['Marketing', '/msp/marketing/posts', '/msp/marketing/calendar'],
    ['Documents', '/msp/knowledge-base', '/msp/documents'],
    ['Assets', '/msp/assets/custody', '/msp/assets'],
    ['Time management', '/msp/time-sheet-approvals', '/msp/time-entry'],
    ['Workflows', '/msp/workflow-editor', '/msp/workflow-control'],
    ['System monitoring', '/msp/email-logs', '/msp/jobs'],
    ['Settings', '/msp/profile', '/msp/settings'],
  ])('links the %s group to its first page', (name, path, href) => {
    expect(getBreadcrumbTrailByPath(path, translate)[0]).toEqual({ name, href });
  });

  it('has no group whose first page needs a permission or tier of its own', () => {
    // The header cannot see permissions or tiers, so such a page would be a dead link for some users.
    const groups = [...menuItems, ...bottomMenuItems].filter((item) => item.subItems && !item.href);
    expect(groups.length).toBeGreaterThan(0);
    for (const { name, subItems } of groups) {
      const { href, requiredPermission, requiredAnyPermission, requiredFeature } = subItems![0];
      expect({ name, linked: Boolean(href), requiredPermission, requiredAnyPermission, requiredFeature })
        .toEqual({ name, linked: true });
    }
  });

  it('skips pages the product does not include when it links a group', () => {
    const withoutAllAssets = (item: { href?: string }) => item.href !== '/msp/assets';
    expect(getBreadcrumbTrailByPath('/msp/assets/custody', translate, withoutAllAssets)[0])
      .toEqual({ name: 'Assets', href: '/msp/assets/maintenance' });
  });

  it.each(['/msp/licenses/purchase', '/msp/licenses/purchase/success'])('links License on %s only where its page exists', (path) => {
    const settings = { name: 'Settings', href: '/msp/settings' };
    expect(getBreadcrumbTrailByPath(path, translate)).toEqual([settings, { name: 'License', href: '/msp/licenses' }]);
    expect(getBreadcrumbTrailByPath(path, translate, (item) => !item.requiresSelfHost)).toEqual([settings, { name: 'License' }]);
  });

  it('never links a crumb to the page a later crumb names, or to the open page', () => {
    // The group's landing page is the next crumb's page.
    expect(getBreadcrumbTrailByPath('/msp/tickets', translate)).toEqual([{ name: 'Tickets' }, { name: 'All tickets' }]);
    expect(getBreadcrumbTrailByPath('/msp/tickets/ticket-1', translate))
      .toEqual([{ name: 'Tickets' }, { name: 'All tickets', href: '/msp/tickets' }]);
    // AlgaDesk has no All documents page, so its Documents group lands on the Knowledge base.
    expect(getBreadcrumbTrailByPath('/msp/knowledge-base', translate, (item) => item.href !== '/msp/documents'))
      .toEqual([{ name: 'Documents' }, { name: 'Knowledge base' }]);
    // A group that lands elsewhere stays a link, on the page and on its records.
    const documents = { name: 'Documents', href: '/msp/documents' };
    expect(getBreadcrumbTrailByPath('/msp/knowledge-base', translate)).toEqual([documents, { name: 'Knowledge base' }]);
    expect(getBreadcrumbTrailByPath('/msp/knowledge-base/article-1', translate))
      .toEqual([documents, { name: 'Knowledge base', href: '/msp/knowledge-base' }]);
  });

  it('ends at the open record and links the list before it', () => {
    expect(getBreadcrumbTrailByPath('/msp/tickets/ticket-1', translate, undefined, { record: '#TIC001047', title: 'Printer' }))
      .toEqual([{ name: 'Tickets' }, { name: 'All tickets', href: '/msp/tickets' }, { name: '#TIC001047' }]);
    expect(getBreadcrumbTrailByPath('/msp/clients/client-1', translate, undefined, { record: 'Emerald City' }))
      .toEqual([{ name: 'Clients', href: '/msp/clients' }, { name: 'Emerald City' }]);
  });

  it('keeps the number of the open record apart from its name', () => {
    expect(getBreadcrumbTrailByPath('/msp/tickets/ticket-1', translate, undefined, { record: 'Printer is down', number: 'TIC001047', title: 'Printer' }).at(-1))
      .toEqual({ name: 'Printer is down', number: 'TIC001047' });
    // A number without its record belongs to nothing on screen.
    expect(getBreadcrumbTrailByPath('/msp/tickets/ticket-1', translate, undefined, { number: 'TIC001047', title: 'Printer' }).at(-1))
      .toEqual({ name: 'Printer' });
  });

  it('links the list when the record opens on the list\'s own URL', () => {
    // The Knowledge base opens an article at ?article=, so the path is the list's.
    expect(getBreadcrumbTrailByPath('/msp/knowledge-base', translate, undefined, { record: 'VPN setup' }))
      .toEqual([
        { name: 'Documents', href: '/msp/documents' },
        { name: 'Knowledge base', href: '/msp/knowledge-base' },
        { name: 'VPN setup' },
      ]);
  });

  it('adds a page title only below the page the menu names', () => {
    const trailWithTitle = (path: string, title: string) => getBreadcrumbTrailByPath(path, translate, undefined, { title });
    expect(trailWithTitle('/msp/assets/asset-1', 'LAPTOP-7').at(-1)).toEqual({ name: 'LAPTOP-7' });
    expect(trailWithTitle('/msp/contacts', 'People')).toEqual([{ name: 'Contacts' }]);
    expect(trailWithTitle('/msp/reports/sla', 'Reports')).toEqual([{ name: 'Reports', href: '/msp/reports' }]);
    expect(trailWithTitle('/msp/billing', 'Billing').map(({ name }) => name)).toEqual(['Billing', 'Quotes']);
    expect(trailWithTitle('/msp/settings/mcp-server', 'MCP Server'))
      .toEqual([{ name: 'Settings', href: '/msp/settings' }, { name: 'MCP server' }]);
    expect(trailWithTitle('/msp/extensions/ext-1', 'Backup'))
      .toEqual([{ name: 'Extensions', href: '/msp/extensions' }, { name: 'Backup' }]);
  });

  it('names a page the menu does not know by its record or its title alone', () => {
    expect(trailAt('/msp/account', { title: 'Account' })).toEqual([{ name: 'Account' }]);
    expect(trailAt('/msp/quote-approvals', { record: 'Q-0012', title: 'Quote approvals' })).toEqual([{ name: 'Q-0012' }]);
  });

  it('links a group matched through its related paths to its first page', () => {
    const path = '/msp/workflows/runs/run-1';
    expect(getBreadcrumbTrailByPath(path, translate)).toEqual([{ name: 'Workflows', href: '/msp/workflow-control' }]);
    expect(getBreadcrumbTrailByPath(path, translate, () => false)).toEqual([{ name: 'Workflows' }]);
  });

  it('falls back to the dashboard label for unknown routes', () => {
    expect(getBreadcrumbTrailByPath('/msp/not-a-route', translate)).toEqual([{ name: 'Dashboard' }]);
    expect(trailNames(null)).toEqual(['Dashboard']);
  });
});

describe('screens chosen by the query string', () => {
  const settings = { name: 'Settings', href: '/msp/settings' };
  const billing = { name: 'Billing', href: '/msp/billing?tab=client-contracts' };

  it.each([
    ['/msp/billing?tab=invoicing', [billing, { name: 'Invoicing' }]],
    ['/msp/billing/credits', [billing, { name: 'Credits' }]],
    ['/msp/billing?tab=client-contracts', [{ name: 'Billing' }, { name: 'Client contracts' }]],
    ['/msp/settings?tab=teams', [settings, { name: 'Teams' }]],
    ['/msp/settings?tab=ticketing&section=boards', [settings, { name: 'Ticketing' }]],
    ['/msp/settings?tab=notifications', [settings, { name: 'Notifications' }]],
    ['/msp/settings/users', [settings, { name: 'Users' }]],
  ])('names the open screen of %s', (address, trail) => {
    expect(trailAt(address)).toEqual(trail);
  });

  it('names the screen an address without a tab opens', () => {
    expect(trailAt('/msp/billing')).toEqual([billing, { name: 'Quotes' }]);
    expect(trailAt('/msp/settings')).toEqual([{ name: 'Settings' }, { name: 'General' }]);
    expect(DEFAULT_TAB_BY_PATH['/msp/billing']).toBe(billingTabDefinitions[0].value);
  });

  it('names only the area for a tab no entry names', () => {
    const page = { title: 'Billing', tab: 'Active' };
    expect(trailAt('/msp/billing?tab=unknown', page)).toEqual([billing]);
    expect(trailAt('/msp/settings?tab=unknown', { title: 'Settings' })).toEqual([settings]);
  });

  it('names the list that a former contracts address opens', () => {
    expect(trailAt('/msp/billing?tab=contracts')).toEqual([{ name: 'Billing' }, { name: 'Client contracts' }]);
    expect(trailAt('/msp/billing?tab=contracts&contractId=c-1', { record: 'Emerald City', title: 'Billing' })).toEqual([
      { name: 'Billing' },
      { name: 'Client contracts', href: '/msp/billing?tab=client-contracts' },
      { name: 'Emerald City' },
    ]);
    expect(trailAt('/msp/billing?tab=contracts&subtab=templates&contractId=c-2', { record: 'Managed IT', title: 'Billing' }))
      .toEqual([
        billing,
        { name: 'Contract templates', href: '/msp/billing?tab=contract-templates' },
        { name: 'Managed IT' },
      ]);
  });

  it('links the list of a record that opens on the list\'s address', () => {
    expect(trailAt('/msp/billing?tab=quotes&quoteId=q-1&mode=edit', { record: 'Q-0012', title: 'Billing' }))
      .toEqual([billing, { name: 'Quotes', href: '/msp/billing?tab=quotes' }, { name: 'Q-0012' }]);
  });

  it('puts a record under the list it names rather than the list in its address', () => {
    expect(trailAt('/msp/billing?tab=quotes&quoteId=q-2&mode=edit', {
      record: 'Managed IT', under: '/msp/billing?tab=quote-business-templates', title: 'Billing',
    })).toEqual([
      billing,
      { name: 'Quote templates', href: '/msp/billing?tab=quote-business-templates' },
      { name: 'Managed IT' },
    ]);
    const run = { record: 'Ticket triage run', under: '/msp/workflow-control?section=runs', title: 'Workflow Run Studio' };
    expect(trailAt('/msp/workflows/runs/run-1', run)).toEqual([
      { name: 'Workflows' },
      { name: 'Control panel', href: '/msp/workflow-control?section=runs' },
      { name: 'Ticket triage run' },
    ]);
    expect(getBreadcrumbTrailByPath('/msp/workflows/runs/run-1', translate, () => false, run))
      .toEqual([{ name: 'Workflows' }, { name: 'Control panel' }, { name: 'Ticket triage run' }]);
  });

  it('ends at the open tab, and links its page unless the address is the page\'s own', () => {
    expect(trailAt('/msp/security-settings?tab=sessions', { title: 'Security Settings', tab: 'Sessions' }))
      .toEqual([settings, { name: 'Security', href: '/msp/security-settings' }, { name: 'Sessions' }]);
    expect(trailAt('/msp/security-settings', { title: 'Security Settings', tab: 'Roles' }))
      .toEqual([settings, { name: 'Security' }, { name: 'Roles' }]);
    expect(trailAt('/msp/settings?tab=ticketing&section=boards', { title: 'Settings', tab: 'Boards' }))
      .toEqual([settings, { name: 'Ticketing', href: '/msp/settings?tab=ticketing' }, { name: 'Boards' }]);
    expect(trailAt('/msp/billing', { title: 'Billing', tab: 'Active' }))
      .toEqual([billing, { name: 'Quotes' }, { name: 'Active' }]);
  });

  it('ends at the record when a tab is open too', () => {
    expect(trailAt('/msp/billing?tab=quotes&subtab=sent&quoteId=q-1', { record: 'Q-0012', tab: 'Sent' }).at(-1))
      .toEqual({ name: 'Q-0012' });
  });

  it('matches whole path segments', () => {
    expect(trailNames('/msp/tickets-archive')).toEqual(['Dashboard']);
  });
});

describe('every menu entry', () => {
  const key = (item: MenuItem) => item.translationKey ?? item.name;
  const byKey = (translationKey: string) =>
    [...menuItems, ...bottomMenuItems].find((item) => item.translationKey === translationKey)!;

  type Entry = { href: string; trail: string[] };
  const entriesOf = (items: readonly MenuItem[], parents: string[] = []): Entry[] => items.flatMap((item) => {
    const trail = [...parents, key(item)];
    return [
      ...(item.href?.startsWith('/') ? [{ href: item.href, trail }] : []),
      ...entriesOf(item.subItems ?? [], trail),
    ];
  });
  const sectionEntries = (area: MenuItem, sections: readonly NavigationSection[]) =>
    entriesOf(sections.flatMap((section) => section.items), [key(area)]);

  const areas = {
    billing: byKey('nav.billing.label'),
    inventory: byKey('nav.inventory.label'),
    extensions: byKey('nav.extensions'),
    settings: byKey('sidebar.settings'),
  };
  const areaEntries = [
    ...sectionEntries(areas.billing, billingNavigationSections),
    ...sectionEntries(areas.inventory, inventoryNavigationSections),
    ...sectionEntries(areas.extensions, extensionsNavigationSections),
    ...sectionEntries(areas.settings, settingsNavigationSections),
    ...entriesOf([areas.settings]),
  ];
  // An area's own link opens the first page listed under it with the same address, so that page is named too.
  const areaPages = new Set(areaEntries.map(({ href }) => href));
  const otherEntries = [
    ...entriesOf([...menuItems, ...bottomMenuItems]),
    ...entriesOf(CO_MANAGED_MENU_GROUP.items),
    ...entriesOf(CO_MANAGED_BREADCRUMB_ONLY_ITEMS),
  ].filter(({ href }) => !areaPages.has(href));

  // The translation key stands for the label, so a change of label text does not touch this table.
  it.each([...areaEntries, ...otherEntries])('$href reads $trail', ({ href, trail }) => {
    const crumbs = trailAt(href, undefined, (translationKey) => translationKey);
    expect(crumbs.map(({ name }) => name)).toEqual(trail);
    expect(crumbs.at(-1)!.href).toBeUndefined();
    expect(crumbs[0].name).not.toBe('header.breadcrumb.dashboard');
  });

  it('puts every billing, inventory, extensions and settings page under its area', () => {
    expect(areaEntries.filter(({ trail }) => trail.length < 2)).toEqual([]);
    for (const { href } of [areas.billing, areas.inventory, areas.extensions]) expect(areaPages).toContain(href);
  });
});
