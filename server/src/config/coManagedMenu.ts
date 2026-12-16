import { Archive, Download, Gauge, Handshake } from 'lucide-react';
import { registerUiSlot } from '@alga-psa/ui/capability/uiSlotRegistry';
import type { NavigationSection } from './menuConfig';

/**
 * The Co-managed IT menu group. It is not a menuConfig row: it is contributed
 * through the `msp.navigation.group` UI slot, so it exists only while the
 * `co-managed` capability is served. SidebarWithFeatureFlags splices it in
 * before the edition → tier → permission → product filter chain, so the
 * `co_management:read` requirement and the product boundary apply to it exactly
 * as they do to every menuConfig item.
 */
export const CO_MANAGED_MENU_GROUP: NavigationSection = {
  id: 'co-managed',
  title: '',
  items: [
    {
      name: 'Co-managed IT',
      translationKey: 'nav.coManaged',
      icon: Handshake,
      href: '/msp/co-managed',
      requiredPermission: 'co_management:read',
      // The archive and SLA mappings are reached from this page and have no row of their own.
      relatedPaths: ['/msp/co-managed/archive', '/msp/co-management/sla'],
      highlightOnRelatedPaths: true,
    },
  ],
};

/**
 * Titled routes that are reached from a page rather than the sidebar. They are not nav items
 * (never spliced into the menu) but the header breadcrumb resolves them. The archive is reached
 * from the Archive button in the Co-managed IT overview header; `/msp/co-management/...` is not
 * under a nav item's `/msp/co-managed` href.
 */
export const CO_MANAGED_BREADCRUMB_ONLY_ITEMS: NavigationSection['items'] = [
  // Pages reached from the Co-managed IT overview: their trail reads "Co-managed IT > <page>".
  {
    ...CO_MANAGED_MENU_GROUP.items[0],
    subItems: [
      {
        name: 'Co-managed archive',
        translationKey: 'nav.coManagedArchive',
        icon: Archive,
        href: '/msp/co-managed/archive',
        requiredPermission: 'co_management:read',
      },
      {
        name: 'SLA priority mappings',
        translationKey: 'nav.coManagedSla',
        icon: Gauge,
        href: '/msp/co-management/sla',
        requiredPermission: 'co_management:read',
      },
    ],
  },
  {
    name: 'Export workspace',
    translationKey: 'nav.coManagedExport',
    icon: Download,
    href: '/msp/co-management/export',
    requiredPermission: 'co_management:read',
  },
];

registerUiSlot<NavigationSection>('msp.navigation.group', {
  id: 'co-managed.menu',
  capability: 'co-managed',
  order: 60,
  props: CO_MANAGED_MENU_GROUP,
});
