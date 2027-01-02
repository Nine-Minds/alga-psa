import React, { useState, useRef, useEffect } from 'react';
import { usePathname, useSearchParams, useRouter } from 'next/navigation';
import Image from 'next/image';
import * as Tooltip from '@radix-ui/react-tooltip';
import { ChevronLeft, ExternalLink } from 'lucide-react';
import { getAppVersion } from '@alga-psa/core/version';
import { CollapseToggleButton } from '@alga-psa/ui/components/CollapseToggleButton';
import { sideMenu } from '@alga-psa/ui/components/sideMenu';
import { DynamicNavigationSlot } from '@alga-psa/ui/components/extensions/DynamicNavigationSlot';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useSurfaceIsLight } from '@alga-psa/ui/hooks/useSurfaceIsLight';
import {
  menuItems as defaultMenuItems,
  bottomMenuItems as defaultBottomMenuItems,
  navigationSections as defaultNavigationSections,
  settingsNavigationSections,
  billingNavigationSections,
  extensionsNavigationSections,
  inventoryNavigationSections,
  type NavigationSection,
  type NavMode,
} from '@/config/menuConfig';
import { useMspBranding } from './MspBrandingContext';
import { pickLogoForSurface } from './mspBranding';
import SidebarMenuItem from './SidebarMenuItem';
import SidebarSubMenuItem from './SidebarSubMenuItem';
import SidebarCollapsedFlyout from './SidebarCollapsedFlyout';
import SidebarBottomMenuItem from './SidebarBottomMenuItem';
import GitHubStarButton from './GitHubStarButton';
import SearchPalette from '@/components/search/SearchPalette';
import type { MenuItem } from '@/config/menuConfig';
import { useUserPreference } from '@alga-psa/user-composition/hooks';

interface SidebarProps {
  sidebarOpen: boolean;
  setSidebarOpen: React.Dispatch<React.SetStateAction<boolean>>;
  menuItems?: MenuItem[];
  bottomMenuItems?: MenuItem[];
  menuSections?: NavigationSection[];
  disableTransition?: boolean;
  mode?: NavMode;
  onBackToMain?: () => void;
  onMenuItemClick?: (href?: string) => void;
  appDisplayName?: string;
  appLogoAlt?: string;
  settingsSectionsOverride?: NavigationSection[];
  billingSectionsOverride?: NavigationSection[];
  extensionsSectionsOverride?: NavigationSection[];
  inventorySectionsOverride?: NavigationSection[];
}

const Sidebar: React.FC<SidebarProps> = ({
  sidebarOpen,
  setSidebarOpen,
  menuItems = defaultMenuItems,
  bottomMenuItems = defaultBottomMenuItems,
  menuSections,
  disableTransition = false,
  mode = 'main',
  onBackToMain,
  onMenuItemClick,
  appDisplayName = 'AlgaPSA',
  appLogoAlt,
  settingsSectionsOverride,
  billingSectionsOverride,
  extensionsSectionsOverride,
  inventorySectionsOverride,
}): React.JSX.Element => {
  const appVersion = getAppVersion();
  const { t } = useTranslation('msp/core');
  const mspBranding = useMspBranding();
  const railRef = useRef<HTMLElement | null>(null);
  // Every shipped theme paints a dark rail, but a custom theme can set a light
  // `sidebarBg` — so ask the rail what colour it actually is.
  const railIsLight = useSurfaceIsLight(railRef, '--color-sidebar-bg');
  const tenantLogoUrl = pickLogoForSurface(mspBranding.logoUrl, mspBranding.logoDarkUrl, railIsLight);
  // The wide wordmark already contains the tenant name, so it replaces both the
  // circular mark and the name span — but only where there is room for it.
  const tenantWideLogoUrl = pickLogoForSurface(mspBranding.logoWideUrl, mspBranding.logoWideDarkUrl, railIsLight);
  const [failedTenantLogoUrl, setFailedTenantLogoUrl] = useState<string | null>(null);
  const [failedWideLogoUrl, setFailedWideLogoUrl] = useState<string | null>(null);
  const brandDisplayName = mspBranding.displayName || appDisplayName;
  const isWhiteLabeled = Boolean(tenantLogoUrl || tenantWideLogoUrl);
  const showWideLogo = sidebarOpen && !!tenantWideLogoUrl && failedWideLogoUrl !== tenantWideLogoUrl;
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null);

  // Track mode changes for transition animation
  const prevModeRef = useRef<NavMode>(mode);
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [transitionDirection, setTransitionDirection] = useState<'in' | 'out'>('in');

  useEffect(() => {
    if (prevModeRef.current !== mode) {
      // Mode has changed - trigger transition animation
      setTransitionDirection('out');
      setIsTransitioning(true);

      // After the exit animation, switch direction for enter animation
      const exitTimer = setTimeout(() => {
        setTransitionDirection('in');
      }, 150);

      // Complete the transition
      const enterTimer = setTimeout(() => {
        setIsTransitioning(false);
        prevModeRef.current = mode;
      }, 400);

      return () => {
        clearTimeout(exitTimer);
        clearTimeout(enterTimer);
      };
    }
  }, [mode]);

  const isSettingsMode = mode === 'settings';
  const isBillingMode = mode === 'billing';
  const isExtensionsMode = mode === 'extensions';
  const isInventoryMode = mode === 'inventory';
  const isSubMode = isSettingsMode || isBillingMode || isExtensionsMode || isInventoryMode;

  const isActive = (path: string) => {
    if (!path) {
      return false;
    }

    const [targetPath, queryString] = path.split('?');

    if (pathname !== targetPath) {
      return false;
    }

    if (!queryString) {
      // For settings mode, if no tab param in target, match when current URL also has no tab
      if (isSettingsMode && targetPath === '/msp/settings') {
        return !searchParams?.get('tab') || searchParams?.get('tab') === 'general';
      }
      // For billing mode, if no tab param in target, match when current URL also has no tab
      if (isBillingMode && targetPath === '/msp/billing') {
        return !searchParams?.get('tab') || searchParams?.get('tab') === 'contracts';
      }
      return true;
    }

    const targetParams = new URLSearchParams(queryString);
    const targetTab = targetParams.get('tab');

    if (!targetTab) {
      return true;
    }

    return searchParams?.get('tab') === targetTab;
  };

  // Routes that belong to a section without being one of its listed links, so a
  // section row stays highlighted across its whole subtree (any /msp/settings
  // page keeps Settings lit, even after "Back to Main").
  const isRelatedPathActive = (paths: readonly string[]) =>
    paths.some((related) => pathname === related || (pathname?.startsWith(`${related}/`) ?? false));

  const toggleSubmenu = (name: string) => {
    setOpenSubmenu(openSubmenu === name ? null : name);
  };

  const handleBackToMain = () => {
    if (onBackToMain) {
      onBackToMain();
    } else {
      // Fallback to navigation if no callback provided
      router.push('/msp/dashboard');
    }
  };

  const translateMenuItem = (item: MenuItem): MenuItem => ({
    ...item,
    name: item.translationKey ? t(item.translationKey, { defaultValue: item.name }) : item.name,
    subItems: item.subItems?.map(translateMenuItem),
  });

  const translateSection = (section: NavigationSection): NavigationSection => ({
    ...section,
    title: section.translationKey ? t(section.translationKey, { defaultValue: section.title }) : section.title,
    items: section.items.map(translateMenuItem),
  });

  const renderMenuItem = (item: MenuItem, idPrefix: 'menu' | 'bottom-menu' = 'menu') => {
    const itemId = `${idPrefix}-${item.name.toLowerCase().replace(/\s+/g, '-')}`;
    const menuItem = (
      <SidebarMenuItem
        id={itemId}
        item={item}
        isActive={isActive}
        isRelatedPathActive={isRelatedPathActive}
        sidebarOpen={sidebarOpen}
        openSubmenu={openSubmenu}
        onToggleSubmenu={toggleSubmenu}
        onMenuItemClick={onMenuItemClick}
      />
    );

    if (sidebarOpen) {
      const isExpanded = Boolean(item.subItems) && openSubmenu === item.name;
      return (
        // An open section is bracketed by the same hairline the rail already uses
        // under the last bottom item, so its sub-items read as one marked group.
        <li
          key={item.name}
          className={isExpanded ? 'my-fact py-fact border-y border-sidebar-text/20' : undefined}
          data-automation-id={isExpanded ? `sidebar-section-open-${itemId}` : undefined}
        >
          {menuItem}
          {item.subItems && openSubmenu === item.name && (
            <ul className={`ml-indent mt-head ${sideMenu.list}`}>
              {item.subItems.map((subItem: MenuItem): React.JSX.Element => (
                <li key={subItem.name}>
                  <SidebarSubMenuItem
                    item={subItem}
                    parentId={itemId}
                    isActive={isActive}
                    onMenuItemClick={onMenuItemClick}
                  />
                </li>
              ))}
            </ul>
          )}
        </li>
      );
    }

    // Collapsed: a flyout beside the rail carries the sub-item labels, because
    // a stack of 4rem-wide sub-icons is unreadable.
    if (item.subItems) {
      return (
        <SidebarCollapsedFlyout
          key={item.name}
          label={item.name}
          parentId={itemId}
          subItems={item.subItems}
          open={openSubmenu === item.name}
          onOpenChange={(next) => setOpenSubmenu(next ? item.name : null)}
          isActive={isActive}
          onMenuItemClick={onMenuItemClick}
        >
          {menuItem}
        </SidebarCollapsedFlyout>
      );
    }

    return (
      <Tooltip.Provider delayDuration={300} key={item.name}>
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <li>{menuItem}</li>
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content
              className="bg-subMenu-bg text-subMenu-text px-inset-x py-fact rounded-md text-sm"
              side="right"
              sideOffset={5}
            >
              {item.name}
              <Tooltip.Arrow style={{ fill: 'rgb(var(--color-submenu-bg))' }} />
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>
      </Tooltip.Provider>
    );
  };

  // Determine which sections to render based on mode
  const settingsSections: NavigationSection[] = settingsSectionsOverride ?? settingsNavigationSections;

  const billingSections: NavigationSection[] = billingSectionsOverride ?? billingNavigationSections;
  const extensionSections: NavigationSection[] = extensionsSectionsOverride ?? extensionsNavigationSections;
  const inventorySections: NavigationSection[] = inventorySectionsOverride ?? inventoryNavigationSections;

  const rawSectionsToRender: NavigationSection[] = isSettingsMode
    ? settingsSections
    : isBillingMode
      ? billingSections
      : isExtensionsMode
        ? extensionSections
        : isInventoryMode
          ? inventorySections
          : (menuSections ?? defaultNavigationSections);

  const sectionsToRender = rawSectionsToRender.map(translateSection);
  const translatedBottomMenuItems = bottomMenuItems.map(translateMenuItem);
  const backToMainLabel = t('sidebar.backToMain', { defaultValue: 'Back to main' });
  // A swapped nav with no name of its own leaves the user guessing which section
  // replaced the main menu, so each sub mode states it.
  const modeTitle = isSettingsMode
    ? t('sidebar.settings', { defaultValue: 'Settings' })
    : isBillingMode
      ? t('nav.billing.label', { defaultValue: 'Billing' })
      : isExtensionsMode
        ? t('nav.extensions', { defaultValue: 'Extensions' })
        : isInventoryMode
          ? t('nav.inventory.label', { defaultValue: 'Inventory' })
          : null;

  // Determine automation ID based on mode
  const sidebarAutomationId = isSettingsMode
    ? 'settings-sidebar'
    : isBillingMode
      ? 'billing-sidebar'
      : isExtensionsMode
        ? 'extensions-sidebar'
        : isInventoryMode
          ? 'inventory-sidebar'
          : 'main-sidebar';

  return (
    <aside
      ref={railRef}
      data-automation-id={sidebarAutomationId}
      className={`bg-sidebar-bg text-sidebar-text h-screen flex flex-col relative ${
        disableTransition ? '' : 'transition-all duration-300 ease-in-out'
      } ${sideMenu.width(sidebarOpen)}`}
      style={{ width: sidebarOpen ? '16rem' : '4rem' }}
    >
      <a
        href="/msp/dashboard"
        className={`${sideMenu.brandRow} hover:bg-sidebar-text/10 cursor-pointer`}
        aria-label={t('sidebar.goToDashboard', { defaultValue: 'Go to dashboard' })}
        id="logo-home-link"
      >
        {showWideLogo && tenantWideLogoUrl ? (
          // Natural width, no circle: a wordmark cropped into 32x32 is unreadable,
          // which is the whole reason this slot exists.
          <img
            src={tenantWideLogoUrl}
            alt={brandDisplayName}
            className={sideMenu.wideLogo}
            onError={() => setFailedWideLogoUrl(tenantWideLogoUrl)}
            data-automation-id="sidebar-wide-logo"
          />
        ) : (
          <>
            {tenantLogoUrl && failedTenantLogoUrl !== tenantLogoUrl ? (
              <div className="w-control h-control bg-sidebar-text/5 rounded-full flex items-center justify-center overflow-hidden flex-shrink-0">
                <img
                  src={tenantLogoUrl}
                  alt={brandDisplayName}
                  className="w-full h-full object-contain"
                  onError={() => setFailedTenantLogoUrl(tenantLogoUrl)}
                />
              </div>
            ) : (
              <div className="w-control h-control bg-[rgb(var(--color-primary-600))] rounded-full flex items-center justify-center overflow-hidden flex-shrink-0">
                <Image
                  src="/images/avatar-purple-background.png"
                  alt={appLogoAlt ?? t('sidebar.logoAlt', { defaultValue: 'AlgaPSA logo' })}
                  width={32}
                  height={32}
                  className="w-full h-full object-cover"
                />
              </div>
            )}
            <span className={`text-xl font-semibold truncate ${sidebarOpen ? '' : 'hidden'}`}>{brandDisplayName}</span>
          </>
        )}
      </a>

      {/* Search sits directly under the logo in every mode, so it never moves
          when the nav swaps. */}
      <SearchPalette
        collapsed={!sidebarOpen}
        onCollapsedClick={() => setSidebarOpen(true)}
      />

      {/* Swapped-nav header: the mode's own name, then the way back out. */}
      {isSubMode && (
        <div
          className={`px-toolbar pb-head transition-all duration-200 ease-out ${
            isTransitioning
              ? transitionDirection === 'out'
                ? 'opacity-0 translate-x-[-10px]'
                : 'opacity-100 translate-x-0'
              : 'opacity-100 translate-x-0'
          }`}
        >
          {sidebarOpen && modeTitle && (
            <h2
              id="sidebar-mode-title"
              data-automation-id="sidebar-mode-title"
              className="px-toolbar pt-fact pb-head text-base font-semibold text-sidebar-text truncate"
            >
              {modeTitle}
            </h2>
          )}
          {sidebarOpen ? (
            <button
              id="settings-back-to-main-button"
              onClick={handleBackToMain}
              className={`${sideMenu.entry(true)} w-[calc(100%-1rem)] text-base text-sidebar-icon hover:text-sidebar-text transition-colors`}
            >
              <ChevronLeft className={`h-5 w-5 flex-shrink-0 ${sideMenu.iconGap(true)}`} />
              <span>{backToMainLabel}</span>
            </button>
          ) : (
            <Tooltip.Provider delayDuration={300}>
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button
                    id="settings-back-to-main-button"
                    onClick={handleBackToMain}
                    className={`${sideMenu.entry(false)} text-sidebar-icon hover:text-sidebar-text transition-colors`}
                  >
                    <ChevronLeft className="h-5 w-5" />
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content
                    className="bg-subMenu-bg text-subMenu-text px-inset-x py-fact rounded-md text-sm z-50"
                    side="right"
                    sideOffset={5}
                  >
                    {/* Collapsed has no room for the mode title, so the tooltip
                        carries both the mode and the way back. */}
                    {modeTitle ? `${modeTitle} — ${backToMainLabel}` : backToMainLabel}
                    <Tooltip.Arrow style={{ fill: 'rgb(var(--color-submenu-bg))' }} />
                  </Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            </Tooltip.Provider>
          )}
        </div>
      )}

      <nav className={`${isSubMode ? 'mt-0' : sideMenu.navTop} ${sideMenu.nav}`}>
        <div
          className={`transition-all duration-200 ease-out ${
            isTransitioning
              ? transitionDirection === 'out'
                ? 'opacity-0 translate-x-[-10px]'
                : 'opacity-100 translate-x-0'
              : 'opacity-100 translate-x-0'
          }`}
        >
        {sectionsToRender.map((section, sectionIndex) => (
          <div key={section.id ?? (section.title || `nav-section-${sectionIndex}`)} className={sideMenu.section}>
            {sidebarOpen && section.title ? (
              <p className={sideMenu.sectionLabel(sectionIndex === 0)} aria-label={section.title}>
                {section.title}
              </p>
            ) : (
              !sidebarOpen && section.title ? (
                <div className={sideMenu.sectionDivider(sectionIndex === 0)} aria-hidden="true" />
              ) : null
            )}
            <ul className={sideMenu.list}>
              {section.items.map((item) => renderMenuItem(item))}
            </ul>
          </div>
        ))}
        {/* Extension navigation items - shown in extensions mode as installed extensions */}
        {isExtensionsMode && (
          <div className="mt-block border-t border-sidebar-text/20 pt-block px-inset-x">
            <DynamicNavigationSlot collapsed={!sidebarOpen} />
          </div>
        )}
        </div>
      </nav>

      {/* Bottom menu items - only in main mode */}
      {!isSubMode && (
        <div
          className={`${sideMenu.bottom} transition-all duration-200 ease-out ${
            isTransitioning
              ? transitionDirection === 'out'
                ? 'opacity-0 translate-x-[-10px]'
                : 'opacity-100 translate-x-0'
              : 'opacity-100 translate-x-0'
          }`}
        >
          <div className={sideMenu.section}>
            <ul className={sideMenu.list}>
              {translatedBottomMenuItems.map((item) => renderMenuItem(item, 'bottom-menu'))}
            </ul>
          </div>
        </div>
      )}

      {/* Version info */}
      <div className={`${sideMenu.footerText} ${sideMenu.footer}`}>
        <div className="flex items-center justify-between">
          <a
            id="app-version-link"
            href="https://github.com/Nine-Minds/alga-psa/releases"
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-sidebar-text/60 hover:text-sidebar-text transition-colors flex items-center gap-toolbar"
            title={sidebarOpen ? undefined : t('sidebar.version', { defaultValue: 'Version {{version}}', version: appVersion })}
          >
            {sidebarOpen ? (
              <>
                <span>v{appVersion}</span>
                <ExternalLink className="w-3 h-3" />
              </>
            ) : (
              <span className="text-[10px]">v{appVersion.split('.')[0]}.{appVersion.split('.')[1]}</span>
            )}
          </a>
          {sidebarOpen && <GitHubStarButton />}
        </div>
        {isWhiteLabeled && (
          <a
            id="powered-by-alga-link"
            href="https://github.com/Nine-Minds/alga-psa/releases"
            target="_blank"
            rel="noopener noreferrer"
            title={t('sidebar.poweredByVersion', { defaultValue: 'Powered by AlgaPSA v{{version}}', version: appVersion })}
            className={`mt-fact flex items-center gap-toolbar text-[11px] text-sidebar-text/60 hover:text-sidebar-text transition-colors ${
              sidebarOpen ? '' : 'justify-center'
            }`}
          >
            <Image
              src="/images/avatar-purple-background.png"
              alt=""
              width={32}
              height={32}
              aria-hidden="true"
              className={`rounded-full object-cover ${sidebarOpen ? 'w-3.5 h-3.5' : 'w-4 h-4'}`}
            />
            {/* "AlgaPSA" is a product name, so only the lead-in is translated.
                The version sits in the link above; the tooltip repeats it here. */}
            {sidebarOpen && (
              <span className="truncate">
                {t('sidebar.poweredBy', { defaultValue: 'Powered by' })} AlgaPSA
              </span>
            )}
          </a>
        )}
      </div>

      <CollapseToggleButton
        id="sidebar-toggle-button"
        isCollapsed={!sidebarOpen}
        collapsedLabel={t('sidebar.expandSidebar', { defaultValue: 'Expand sidebar' })}
        expandedLabel={t('sidebar.collapseSidebar', { defaultValue: 'Collapse sidebar' })}
        onClick={() => setSidebarOpen(!sidebarOpen)}
        className={sideMenu.collapseToggle}
      />
    </aside>
  );
};

export default Sidebar;
