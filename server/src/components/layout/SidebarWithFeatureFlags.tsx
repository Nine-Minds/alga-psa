'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useCapability, useFeatureFlag, useServedCapabilities } from '@alga-psa/ui/hooks';
import { resolveUiSlots } from '@alga-psa/ui/capability/uiSlotRegistry';
import '@/config/coManagedMenu';
import { useCoManagedPurchaseNavigation } from '@enterprise/components/co-managed/useCoManagedPurchaseNavigation';
import { CO_MANAGED_ACCESS_CHANGED } from '@/components/co-managed/accessRefresh';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getCurrentUser } from '@alga-psa/user-composition/actions/userQueryActions';
import { canShowInventoryValue } from '@/lib/actions/inventoryValueNavigation';
import Sidebar from './Sidebar';
import {
  bottomMenuItems,
  billingNavigationSections,
  collectRequiredPermissionKeys,
  extensionsNavigationSections,
  inventoryNavigationSections,
  isInternalAdmin,
  menuItems as legacyMenuItems,
  navigationSections as originalSections,
  settingsNavigationSections,
  type MenuItem,
  type MenuEdition,
  type NavigationSection,
} from '@/config/menuConfig';
export { collectRequiredPermissionKeys };
import { resolveCurrentUserGrants } from '@/lib/auth/currentUserGrants';
import { useTier } from '@/context/TierContext';
import { TIER_FEATURES } from '@alga-psa/types';
import { useProduct } from '@/context/ProductContext';
import { filterMenuSectionsByProduct } from '@/lib/productSurfaceRegistry';
import { CO_MANAGED_SEAT_SURFACE } from '@shared/services/productSurfaceKinds';
import { getLicenseStatus } from '@/lib/actions/licenseManagementActions';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

const CO_MANAGED_ROOT_HREF = '/msp/co-managed';
const CO_MANAGED_ADMINISTRATION_HREF = '/msp/co-management/administration';
const ALGA_PAY_BILLING_HREF = '/msp/billing?tab=payments';
const MARKETPLACE_ISSUES_BILLING_HREF = '/msp/billing?tab=marketplace-issues';
const ASSET_CHECKOUTS_HREF = '/msp/assets/checkouts';
/** Menu rows that exist only while the co-managed capability is served. */
export const CO_MANAGED_GATED_HREFS: ReadonlySet<string> = new Set([CO_MANAGED_ADMINISTRATION_HREF, '/msp/tickets/customer']);

function filterSettingsSections(
  sections: readonly NavigationSection[],
  selfHostMode: boolean,
  isAdmin: boolean,
): NavigationSection[] {
  return sections
    .map((section) => ({
      ...section,
      items: section.items.filter((item) =>
        (!item.requiresSelfHost || selfHostMode) && (!item.requiresAdmin || isAdmin)
      ),
    }))
    .filter((section) => section.items.length > 0);
}

export function filterMenuItemsByFeatureAccess(
  items: readonly MenuItem[],
  hasFeature: (feature: NonNullable<MenuItem['requiredFeature']>) => boolean
): MenuItem[] {
  return items.reduce<MenuItem[]>((visibleItems, item) => {
    if (item.requiredFeature && !hasFeature(item.requiredFeature)) {
      return visibleItems;
    }

    const filteredSubItems = item.subItems
      ? filterMenuItemsByFeatureAccess(item.subItems, hasFeature)
      : undefined;

    visibleItems.push({
      ...item,
      subItems: filteredSubItems,
    });

    return visibleItems;
  }, []);
}

export function filterMenuItemsByEdition(
  items: readonly MenuItem[],
  edition: MenuEdition,
): MenuItem[] {
  return items.reduce<MenuItem[]>((visibleItems, item) => {
    if (item.availableEditions && !item.availableEditions.includes(edition)) {
      return visibleItems;
    }

    const filteredSubItems = item.subItems
      ? filterMenuItemsByEdition(item.subItems, edition)
      : undefined;

    if (item.subItems && filteredSubItems?.length === 0 && !item.href) {
      return visibleItems;
    }

    visibleItems.push({
      ...item,
      subItems: filteredSubItems,
    });

    return visibleItems;
  }, []);
}

export function filterNavigationSectionsByEdition(
  sections: readonly NavigationSection[],
  edition: MenuEdition,
): NavigationSection[] {
  return sections
    .map((section) => ({
      ...section,
      items: filterMenuItemsByEdition(section.items, edition),
    }))
    .filter((section) => section.items.length > 0);
}

export function filterNavigationSectionsByFeatureAccess(
  sections: readonly NavigationSection[],
  hasFeature: (feature: NonNullable<MenuItem['requiredFeature']>) => boolean
): NavigationSection[] {
  return sections
    .map((section) => ({
      ...section,
      items: filterMenuItemsByFeatureAccess(section.items, hasFeature),
    }))
    .filter((section) => section.items.length > 0);
}

export function filterMenuItemsByPermission(
  items: readonly MenuItem[],
  permissions: readonly string[],
): MenuItem[] {
  return items.reduce<MenuItem[]>((visibleItems, item) => {
    const required = item.requiredPermission === undefined ? [] : [item.requiredPermission].flat();
    if (!required.every((key) => permissions.includes(key))) {
      return visibleItems;
    }

    if (
      item.requiredAnyPermission &&
      item.requiredAnyPermission.length > 0 &&
      !item.requiredAnyPermission.some((key) => permissions.includes(key))
    ) {
      return visibleItems;
    }

    const filteredSubItems = item.subItems
      ? filterMenuItemsByPermission(item.subItems, permissions)
      : undefined;

    // A group whose children were all hidden has nothing left to open.
    if (item.subItems && filteredSubItems?.length === 0 && !item.href) {
      return visibleItems;
    }

    visibleItems.push(filteredSubItems ? { ...item, subItems: filteredSubItems } : item);
    return visibleItems;
  }, []);
}

export function filterNavigationSectionsByPermission(
  sections: readonly NavigationSection[],
  permissions: readonly string[],
): NavigationSection[] {
  return sections
    .map((section) => ({
      ...section,
      items: filterMenuItemsByPermission(section.items, permissions),
    }))
    .filter((section) => section.items.length > 0);
}

/**
 * Merges the commercial first-purchase contribution into the sections. Commercial eligibility is its own
 * fact: it shows the overview root without `co_management:read`, and only the root (the archive row keeps its
 * own gate). When the served group already carries the root the two paths collapse to one link; otherwise the
 * contribution supplies it. Exactly one Co-managed IT link survives either way.
 */
export function mergeCoManagedPurchaseSection(
  sections: readonly NavigationSection[],
  purchase: NavigationSection | null,
): NavigationSection[] {
  if (!purchase) return [...sections];
  const hasRoot = sections.some((section) => section.items.some((item) => item.href === CO_MANAGED_ROOT_HREF));
  if (!hasRoot) return [...sections, purchase];
  return sections.map((section) => ({
    ...section,
    items: section.items.map((item) => item.href === CO_MANAGED_ROOT_HREF && item.requiredPermission
      ? { ...item, requiredPermission: undefined }
      : item),
  }));
}

import type { DirectoryShellSeed } from '@/lib/loadDirectoryShell';

type SidebarWithFeatureFlagsProps = React.ComponentProps<typeof Sidebar> & {
  directoryShell?: DirectoryShellSeed;
};

export default function SidebarWithFeatureFlags({ directoryShell, ...props }: SidebarWithFeatureFlagsProps) {
  const { t } = useTranslation('msp/core');
  const navigationFlag = useFeatureFlag('ui-navigation-v2', { defaultValue: true });
  const useNavigationSections =
    typeof navigationFlag === 'boolean' ? navigationFlag : navigationFlag?.enabled ?? false;
  // Server-bootstrapped capability verdict (serves); never the raw rollout flag.
  const { enabled: coManagedServed } = useCapability('co-managed');
  const servedCapabilities = useServedCapabilities();
  // Server-authoritative commercial eligibility (EE only; the community stub is always null).
  const purchaseNavigation = useCoManagedPurchaseNavigation(directoryShell?.coManagedPurchase);
  const marketingFlag = useFeatureFlag('marketing-module', { defaultValue: false });
  const marketingEnabled =
    typeof marketingFlag === 'boolean' ? marketingFlag : marketingFlag?.enabled ?? false;
  const algaPayFlag = useFeatureFlag('alga-pay', { defaultValue: false });
  const algaPayEnabled =
    typeof algaPayFlag === 'boolean' ? algaPayFlag : algaPayFlag?.enabled ?? false;
  const marketplaceCoreFlag = useFeatureFlag('marketplace-core', { defaultValue: false });
  const marketplaceCoreEnabled =
    typeof marketplaceCoreFlag === 'boolean'
      ? marketplaceCoreFlag
      : Boolean(marketplaceCoreFlag && !marketplaceCoreFlag.loading && marketplaceCoreFlag.enabled);
  const assetCheckoutFlag = useFeatureFlag('asset-checkout', { defaultValue: false });
  const assetCheckoutEnabled =
    typeof assetCheckoutFlag === 'boolean' ? assetCheckoutFlag : assetCheckoutFlag?.enabled ?? false;
  const [userPermissions, setUserPermissions] = useState<string[]>([]);
  const [selfHostMode, setSelfHostMode] = useState(false);
  const { hasFeature } = useTier();
  // Mirrors the menuConfig tier gate so the vault nav item tracks the tenant tier.
  const credentialsVaultEnabled = hasFeature(TIER_FEATURES.CREDENTIALS);
  const { productCode, surfaceKind, edition } = useProduct();
  const isAlgaDesk = productCode === 'algadesk';

  useEffect(() => {
    let isMounted = true;
    const mode = directoryShell?.selfHostMode ?? getLicenseStatus()
      .then((status) => !isActionPermissionError(status) && status.selfHostMode);
    void Promise.resolve(mode).then((selfHost) => {
      if (isMounted) setSelfHostMode(selfHost);
    }).catch(() => {});
    return () => { isMounted = false; };
  }, [directoryShell]);

  useEffect(() => {
    if (!useNavigationSections) return;
    const analytics = (globalThis as any)?.analytics;
    if (analytics?.capture) {
      analytics.capture('ui.nav.v2.enabled');
    }
  }, [useNavigationSections]);

  // Capability-gated contributions join before the edition → tier →
  // permission → product chain, which then filters them like any menu item.
  const contributedSections = useMemo<NavigationSection[]>(
    () => resolveUiSlots<NavigationSection>('msp.navigation.group', servedCapabilities).flatMap((slot) => (slot.props ? [slot.props] : [])),
    [servedCapabilities],
  );

  // Resolve exactly the permissions the menu gates on, through the server's hasPermission engine.
  const requiredPermissionKeys = useMemo(
    () => collectRequiredPermissionKeys([
      ...originalSections,
      { title: '', items: legacyMenuItems },
      ...billingNavigationSections,
      ...contributedSections,
      ...(purchaseNavigation ? [purchaseNavigation] : []),
    ], ['workflow:admin']).join('|'),
    [contributedSections, purchaseNavigation],
  );

  useEffect(() => {
    let isMounted = true;
    const requiredKeys = requiredPermissionKeys.split('|').filter(Boolean);
    const loadPermissions = (initialSeed?: { keys: readonly string[]; granted: PromiseLike<string[]> }) => {
      const seedCoversKeys = initialSeed && requiredKeys.every((key) => initialSeed.keys.includes(key));
      const request = seedCoversKeys
        ? Promise.resolve(initialSeed.granted)
        : resolveCurrentUserGrants(requiredKeys);
      request
        .then((granted) => {
          if (isMounted) setUserPermissions(granted);
        })
        .catch((error) => {
          console.error('[Sidebar] Failed to load user permissions:', error);
          if (isMounted) setUserPermissions([]);
        });
    };

    loadPermissions(directoryShell?.permissions);
    const refreshPermissions = () => { loadPermissions(); };
    // A verified purchase can change the permissions the server derives; re-read them, never infer them.
    window.addEventListener(CO_MANAGED_ACCESS_CHANGED, refreshPermissions);
    return () => {
      isMounted = false;
      window.removeEventListener(CO_MANAGED_ACCESS_CHANGED, refreshPermissions);
    };
  }, [directoryShell, requiredPermissionKeys]);

  const canWorkflowAdmin = userPermissions.includes('workflow:admin');

  // Filter and modify menu items based on permissions
  const menuSections = useMemo<NavigationSection[]>(() => {
    // The contribution joins the same chain; the served group's root is relieved of its permission only
    // when the server's commercial decision is open, and the archive row never is.
    const baseSections = mergeCoManagedPurchaseSection(useNavigationSections
      ? [...originalSections, ...contributedSections]
      : [{ title: '', items: legacyMenuItems } satisfies NavigationSection, ...contributedSections], purchaseNavigation);

    const filteredSections = baseSections.map((section) => ({
      ...section,
      items: section.items
        .filter((item) => coManagedServed || !item.href || !CO_MANAGED_GATED_HREFS.has(item.href))
        .map((item) => (!coManagedServed && item.subItems?.some((sub) => sub.href && CO_MANAGED_GATED_HREFS.has(sub.href))
          ? { ...item, subItems: item.subItems.filter((sub) => !sub.href || !CO_MANAGED_GATED_HREFS.has(sub.href)) }
          : item))
        // Assets → Checkouts (S38) is hidden unless `asset-checkout` is on; with the flag off the menu is unchanged.
        .map((item) => (!assetCheckoutEnabled && item.subItems?.some((sub) => sub.href === ASSET_CHECKOUTS_HREF)
          ? { ...item, subItems: item.subItems.filter((sub) => sub.href !== ASSET_CHECKOUTS_HREF) }
          : item))
        .filter((item) => item.name !== 'Marketing' || marketingEnabled)
        .filter((item) => item.name !== 'Passwords' || credentialsVaultEnabled)
        .map((item) => {
        if (item.name === 'Workflows') {
          const filteredSubItems = item.subItems?.filter((subItem) => {
            if (subItem.name !== 'Dead letter') return true;
            return canWorkflowAdmin;
          });
          return { ...item, subItems: filteredSubItems };
        }

        return item;
      })
    }));

    const editionSections = filterNavigationSectionsByEdition(filteredSections, edition);

    const productSections = filterMenuSectionsByProduct(
      { productCode, surfaceKind },
      filterNavigationSectionsByPermission(
        filterNavigationSectionsByFeatureAccess(editionSections, hasFeature),
        userPermissions,
      ),
    );
    if (surfaceKind !== CO_MANAGED_SEAT_SURFACE) return productSections;

    // Seat technicians use one level of navigation. Keep the section's familiar
    // label for its main destination and promote any other permitted links.
    return productSections.map((section) => ({
      ...section,
      items: section.items.flatMap((item) => item.subItems
        ? item.subItems.map((subItem, index) => index === 0
          ? { ...subItem, name: item.name, translationKey: item.translationKey, icon: item.icon }
          : subItem)
        : [item]),
    }));
  }, [canWorkflowAdmin, userPermissions, useNavigationSections, hasFeature, productCode, surfaceKind, edition, marketingEnabled, assetCheckoutEnabled, credentialsVaultEnabled, coManagedServed, contributedSections, purchaseNavigation]);

  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    if (edition !== 'enterprise' || productCode !== 'psa' || surfaceKind) return;
    if (!directoryShell && props.mode !== 'settings') return;
    let active = true;
    const admin = directoryShell?.identity
      ? Promise.resolve(directoryShell.identity).then((user) => user?.isAdmin ?? false)
      : getCurrentUser().then(isInternalAdmin);
    void admin.then(
      (allowed) => { if (active) setIsAdmin(allowed); },
      () => { if (active) setIsAdmin(false); },
    );
    return () => { active = false; };
  }, [directoryShell, props.mode, edition, productCode, surfaceKind]);

  const settingsSections = useMemo<NavigationSection[]>(() => {
    const editionSections = filterNavigationSectionsByEdition(settingsNavigationSections, edition);
    const productSections = filterMenuSectionsByProduct({ productCode, surfaceKind }, editionSections);

    return filterSettingsSections(productSections, selfHostMode, isAdmin);
  }, [edition, productCode, surfaceKind, selfHostMode, isAdmin]);

  // The footer links answer to the same principal as the sections above: a seat technician's surface
  // reaches neither settings nor the external support link.
  const footerItems = useMemo(
    () => filterMenuSectionsByProduct({ productCode, surfaceKind }, [{ items: bottomMenuItems }]).flatMap((section) => section.items),
    [productCode, surfaceKind],
  );

  const billingSections = useMemo(
    () => {
      const flagFiltered = billingNavigationSections
        .map((section) => ({
          ...section,
          items: section.items.filter((item) => {
            if (item.href === ALGA_PAY_BILLING_HREF) return algaPayEnabled;
            if (item.href === MARKETPLACE_ISSUES_BILLING_HREF) return marketplaceCoreEnabled;
            return true;
          }),
        }))
        .filter((section) => section.items.length > 0);
      return filterNavigationSectionsByPermission(
        filterNavigationSectionsByEdition(flagFiltered, edition),
        userPermissions,
      );
    },
    [algaPayEnabled, marketplaceCoreEnabled, edition, userPermissions],
  );
  const extensionsSections = useMemo(
    () => filterNavigationSectionsByEdition(extensionsNavigationSections, edition),
    [edition],
  );
  const [showInventoryValue, setShowInventoryValue] = useState(false);
  useEffect(() => {
    setShowInventoryValue(false);
    if (props.mode !== 'inventory') return;
    let active = true;
    void canShowInventoryValue().then(
      allowed => { if (active) setShowInventoryValue(allowed); },
      () => { if (active) setShowInventoryValue(false); },
    );
    return () => { active = false; };
  }, [props.mode, userPermissions]);

  const inventorySections = useMemo(
    () => filterNavigationSectionsByEdition(inventoryNavigationSections, edition).map(section => ({
      ...section,
      items: section.items.filter(item => item.href !== '/msp/inventory/value' || showInventoryValue),
    })),
    [edition, showInventoryValue],
  );

  return (
    <Sidebar
      {...props}
      menuSections={menuSections}
      bottomMenuItems={footerItems}
      appDisplayName={isAlgaDesk ? 'AlgaDesk' : 'AlgaPSA'}
      appLogoAlt={t('sidebar.appLogoAlt', {
        appName: isAlgaDesk ? 'AlgaDesk' : 'AlgaPSA',
        defaultValue: '{{appName}} logo',
      })}
      settingsSectionsOverride={settingsSections}
      billingSectionsOverride={billingSections}
      extensionsSectionsOverride={extensionsSections}
      inventorySectionsOverride={inventorySections}
    />
  );
}
