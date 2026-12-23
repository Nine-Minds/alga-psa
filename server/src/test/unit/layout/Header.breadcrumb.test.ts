import { describe, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { getBreadcrumbTrailByPath, getMenuItemNameByPath } from '../../../components/layout/Header';
import { bottomMenuItems, menuItems } from '../../../config/menuConfig';

const translate = (_key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? '');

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
    expect(trailNames('/msp/settings/integrations')).toEqual(['Integrations']);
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
    expect(getBreadcrumbTrailByPath(path, translate)).toEqual([{ name: 'License', href: '/msp/licenses' }]);
    expect(getBreadcrumbTrailByPath(path, translate, (item) => !item.requiresSelfHost)).toEqual([{ name: 'License' }]);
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
    expect(trailWithTitle('/msp/billing', 'Billing')).toEqual([{ name: 'Dashboard' }]);
  });

  it('names a record on a page the menu does not know by the record alone', () => {
    expect(getBreadcrumbTrailByPath('/msp/billing', translate, undefined, { record: 'Managed IT', title: 'Billing' }))
      .toEqual([{ name: 'Managed IT' }]);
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
