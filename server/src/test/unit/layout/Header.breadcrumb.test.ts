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
    expect(getBreadcrumbTrailByPath(path, translate)[0]).toEqual({ name, href, current: false });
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
    const trail = getBreadcrumbTrailByPath(
      '/msp/knowledge-base/article-1', translate, (item) => item.href !== '/msp/documents',
    );
    expect(trail).toEqual([
      { name: 'Documents', href: '/msp/knowledge-base', current: false },
      { name: 'Knowledge base', href: '/msp/knowledge-base', current: false },
    ]);
  });

  it.each(['/msp/licenses/purchase', '/msp/licenses/purchase/success'])('links License on %s only where its page exists', (path) => {
    expect(getBreadcrumbTrailByPath(path, translate))
      .toEqual([{ name: 'License', href: '/msp/licenses', current: false }]);
    expect(getBreadcrumbTrailByPath(path, translate, (item) => !item.requiresSelfHost))
      .toEqual([{ name: 'License', href: undefined, current: true }]);
  });

  it('falls back to the matched page when no page of the group is reachable', () => {
    expect(getBreadcrumbTrailByPath('/msp/assets/custody', translate, () => false)[0].href).toBe('/msp/assets/custody');
  });

  it('marks the last crumb as the current page on a list and as a link on a record', () => {
    expect(getBreadcrumbTrailByPath('/msp/tickets', translate)[1])
      .toEqual({ name: 'All tickets', href: '/msp/tickets', current: true });
    expect(getBreadcrumbTrailByPath('/msp/tickets/ticket-1', translate)[1])
      .toEqual({ name: 'All tickets', href: '/msp/tickets', current: false });
  });

  it('links a group matched through its related paths to its first page', () => {
    const path = '/msp/workflows/runs/run-1';
    expect(getBreadcrumbTrailByPath(path, translate))
      .toEqual([{ name: 'Workflows', href: '/msp/workflow-control', current: false }]);
    expect(getBreadcrumbTrailByPath(path, translate, () => false))
      .toEqual([{ name: 'Workflows', href: undefined, current: true }]);
  });

  it('falls back to the dashboard label for unknown routes', () => {
    expect(getBreadcrumbTrailByPath('/msp/not-a-route', translate)).toEqual([{ name: 'Dashboard', current: true }]);
    expect(trailNames(null)).toEqual(['Dashboard']);
  });
});
