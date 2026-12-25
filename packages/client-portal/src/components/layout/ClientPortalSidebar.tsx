'use client';

import Link from 'next/link';
import Image from 'next/image';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import {
  Home,
  Ticket,
  LayoutTemplate,
  Calendar,
  Monitor,
  BookOpen,
  ListTodo,
  FileText,
  CreditCard,
  Settings,
  User,
  KeyRound,
  FileBarChart,
  ClipboardList,
  Package,
} from 'lucide-react';
import type { ProductCode } from '@alga-psa/types';
import { useBranding } from '@alga-psa/tenancy/components';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { CollapseToggleButton } from '@alga-psa/ui/components/CollapseToggleButton';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useSurfaceIsLight } from '@alga-psa/ui/hooks/useSurfaceIsLight';
import { pickLogoForSurface } from '@alga-psa/ui/lib/surfaceColor';
import {
  getPreferenceWithFallback,
  savePreference,
} from '@alga-psa/ui/lib/cookies';
import { resolveClientPortalSettingsSurfaces } from '../../lib/clientPortalSettingsSurfaces';
import { ClientPortalExtensionsNav } from './ClientPortalExtensionsNav';
import { ClientPortalSupportContact } from './ClientPortalSupportContact';

const SIDEBAR_COOKIE_KEY = 'client_portal_sidebar_collapsed';
/** Below this the 16rem panel would eat a phone screen, so the rail wins. */
const NARROW_VIEWPORT_QUERY = '(max-width: 767px)';

/** True while the viewport is phone-sized. Starts false so SSR paints the stored preference. */
function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(NARROW_VIEWPORT_QUERY);
    const sync = () => setNarrow(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  return narrow;
}

interface SidebarPermissions {
  // Inputs to resolveClientPortalSettingsSurfaces (the Client Settings link reads canOpenSettings).
  hasClientReadAccess: boolean;
  hasBillingAccess: boolean;
  hasUserManagementAccess: boolean;
  hasVisibilityGroupAccess: boolean;
  hasProjectAccess: boolean;
  hasDocumentAccess: boolean;
  hasWarrantyReportAccess: boolean;
  hasAuditReportAccess: boolean;
  /** Grant, portal switch, product and tier together. */
  hasServiceSummaryReportAccess: boolean;
  isLicenseDistributor: boolean;
  /** Effective asset scope is `client` (S40); resolved server-side by checkClientPortalPermissions. */
  hasClientAssetScope?: boolean;
}

interface SidebarProps {
  productCode?: ProductCode;
  permissions: SidebarPermissions;
  permissionsLoaded: boolean;
  appointmentsEnabled?: boolean;
  initialCollapsed?: boolean;
}

interface NavItem {
  key: string;
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

interface NavSection {
  id: string;
  title?: string;
  items: NavItem[];
}

export function ClientPortalSidebar({
  productCode = 'psa',
  permissions,
  permissionsLoaded,
  appointmentsEnabled = true,
  initialCollapsed = false,
}: SidebarProps) {
  const pathname = usePathname();
  const { t } = useTranslation('client-portal');
  const { branding } = useBranding();
  // S40: the checkout ledger link needs the flag and client asset scope; flag off leaves the nav untouched.
  const checkoutFlag = useFeatureFlag('asset-checkout', { defaultValue: false });
  const showCheckoutLedger = checkoutFlag.enabled === true && permissions.hasClientAssetScope === true;

  const panelRef = useRef<HTMLElement | null>(null);
  const [failedWideLogoUrl, setFailedWideLogoUrl] = useState<string | null>(null);

  // Initialize from server-provided cookie value to avoid hydration flicker.
  const [collapsed, setCollapsedState] = useState<boolean>(initialCollapsed);
  // Disable transitions on first render so the initial paint is instant.
  const [transitionsEnabled, setTransitionsEnabled] = useState(false);

  useEffect(() => {
    // Reconcile with the local-storage fallback in case the cookie is missing
    // (e.g. user upgraded from the previous build that only used localStorage).
    const stored = getPreferenceWithFallback(
      SIDEBAR_COOKIE_KEY,
      String(initialCollapsed),
    );
    const value = stored === 'true';
    if (value !== collapsed) setCollapsedState(value);
    const raf = requestAnimationFrame(() => setTransitionsEnabled(true));
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setCollapsed = (next: boolean | ((prev: boolean) => boolean)) => {
    setCollapsedState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next;
      savePreference(SIDEBAR_COOKIE_KEY, String(value));
      return value;
    });
  };

  // A phone has no room for the 16rem panel: it would leave a form field a couple of
  // characters wide. There the rail is the only shape, and the stored preference is
  // left untouched so a wider screen still opens the way the user left it.
  const narrowViewport = useNarrowViewport();
  const sidebarOpen = !collapsed && !narrowViewport;
  const isAlgaDeskPortal = productCode === 'algadesk';
  // S39: My equipment exists only while `asset-checkout` is on; off, the nav is exactly as before.
  const equipmentEnabled = useFeatureFlag('asset-checkout', { defaultValue: false }).enabled;

  const workspaceItems: NavItem[] = isAlgaDeskPortal
    ? [
        { key: 'dashboard', href: '/client-portal/dashboard', label: t('nav.dashboard', 'Dashboard'), icon: Home },
        { key: 'tickets', href: '/client-portal/tickets', label: t('nav.tickets', 'Tickets'), icon: Ticket },
      ]
    : [
        { key: 'dashboard', href: '/client-portal/dashboard', label: t('nav.dashboard', 'Dashboard'), icon: Home },
        { key: 'tickets', href: '/client-portal/tickets', label: t('nav.tickets', 'Tickets'), icon: Ticket },
        { key: 'request-services', href: '/client-portal/request-services', label: t('nav.requestServices', 'Service requests'), icon: LayoutTemplate },
        // Projects and Documents are role-gated; the routes enforce the same
        // permissions server-side, so the links only appear once granted.
        ...(permissions.hasProjectAccess
          ? [{ key: 'projects', href: '/client-portal/projects', label: t('nav.projects', 'Projects'), icon: ListTodo }]
          : []),
        ...(appointmentsEnabled
          ? [{ key: 'appointments', href: '/client-portal/appointments', label: t('nav.appointments', 'Appointments'), icon: Calendar }]
          : []),
        { key: 'devices', href: '/client-portal/devices', label: t('nav.myDevices', 'My devices'), icon: Monitor },
        ...(showCheckoutLedger
          ? [{ key: 'checkouts', href: '/client-portal/checkouts', label: t('nav.checkouts', 'Checkouts'), icon: ClipboardList }]
          : []),
        ...(equipmentEnabled
          ? [{ key: 'equipment', href: '/client-portal/equipment', label: t('nav.myEquipment', 'My equipment'), icon: Package }]
          : []),
      ];

  const resourcesItems: NavItem[] = isAlgaDeskPortal
    ? [
        {
          key: 'knowledge-base',
          href: '/client-portal/knowledge-base',
          label: t('nav.knowledgeBase', 'Knowledge base'),
          icon: BookOpen,
        },
      ]
    : [
        ...(permissions.hasDocumentAccess
          ? [{ key: 'documents', href: '/client-portal/documents', label: t('nav.documents', 'Documents'), icon: FileText }]
          : []),
        {
          key: 'knowledge-base',
          href: '/client-portal/knowledge-base',
          label: t('nav.knowledgeBase', 'Knowledge base'),
          icon: BookOpen,
        },
        // Reports are off until the MSP grants a portal role one of them; the
        // routes enforce the same permissions server-side.
        ...(permissions.hasWarrantyReportAccess || permissions.hasAuditReportAccess || permissions.hasServiceSummaryReportAccess
          ? [{ key: 'reports', href: '/client-portal/reports', label: t('nav.reports', 'Reports'), icon: FileBarChart }]
          : []),
      ];

  const moreItems: NavItem[] = permissionsLoaded
    ? [
        {
          key: 'profile',
          href: '/client-portal/profile',
          label: t('nav.profile', 'Profile'),
          icon: User,
        },
        ...(isAlgaDeskPortal
          ? []
          : [
              ...(permissions.hasBillingAccess
                ? [{
                    key: 'billing',
                    href: '/client-portal/billing',
                    label: t('nav.billing'),
                    icon: CreditCard,
                  }]
                : []),
              // Appliance-license purchase/management is only for the Nine Minds
              // distribution tenant; hidden in every other tenant's portal.
              ...(permissions.isLicenseDistributor
                ? [{
                    key: 'licenses',
                    href: '/client-portal/licenses',
                    label: t('nav.licenses', 'Licenses'),
                    icon: KeyRound,
                  }]
                : []),
            ]),
        ...(resolveClientPortalSettingsSurfaces(permissions).canOpenSettings
          ? [{
              key: 'client-settings',
              href: '/client-portal/client-settings',
              label: t('nav.clientSettings'),
              icon: Settings,
            }]
          : []),
      ]
    : [];

  const sections: NavSection[] = [
    { id: 'workspace', title: t('nav.sections.workspace', 'Workspace'), items: workspaceItems },
    { id: 'resources', title: t('nav.sections.resources', 'Resources'), items: resourcesItems },
  ];
  // Only show More section once permissions resolve and at least one item exists,
  // OR show a skeleton placeholder while permissions are loading.
  const showMoreSection =
    !permissionsLoaded || moreItems.length > 0;

  const isActive = (href: string) => {
    if (href === '/client-portal/dashboard') {
      return pathname === href || pathname === '/client-portal';
    }
    return pathname === href || pathname.startsWith(`${href}/`);
  };

  const renderItem = (item: NavItem) => {
    const Icon = item.icon;
    const active = isActive(item.href);

    const link = (
      <Link
        prefetch={false}
        href={item.href}
        className={[
          'flex items-center px-2 py-2 mx-2 rounded hover:bg-sidebar-hover',
          active ? 'bg-[rgb(var(--color-primary-500)/0.2)]' : '',
        ].join(' ')}
        data-automation-id={`client-sidebar-menu-${item.key}`}
        aria-current={active ? 'page' : undefined}
        // The rail shows the icon alone, so the name has to be spoken some other way.
        aria-label={sidebarOpen ? undefined : item.label}
      >
        <Icon className="h-5 w-5 mr-2 flex-shrink-0" />
        {sidebarOpen && <span className="truncate">{item.label}</span>}
      </Link>
    );

    if (sidebarOpen) {
      return <li key={item.key}>{link}</li>;
    }

    return (
      <Tooltip.Root key={item.key}>
        <Tooltip.Trigger asChild>
          <li>{link}</li>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            className="bg-subMenu-bg text-subMenu-text px-2 py-1 rounded-md text-sm z-50"
            side="right"
            sideOffset={5}
          >
            {item.label}
            <Tooltip.Arrow style={{ fill: 'rgb(var(--color-submenu-bg))' }} />
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    );
  };

  const renderSectionHeader = (section: { title?: string }, idx: number) => {
    if (sidebarOpen && section.title) {
      return (
        <p
          className={`text-xs uppercase tracking-wide text-sidebar-text/60 px-2 mb-2 ${
            idx === 0 ? 'mt-0' : 'mt-6'
          }`}
          aria-label={section.title}
        >
          {section.title}
        </p>
      );
    }
    if (section.title) {
      return (
        <div
          className={`h-px bg-sidebar-text/20 ${idx === 0 ? 'mt-0 mb-3' : 'my-3'}`}
          aria-hidden
        />
      );
    }
    return null;
  };

  const renderMoreSkeleton = () => {
    if (!sidebarOpen) {
      return (
        <ul className="space-y-1">
          {[0, 1].map((i) => (
            <li key={i} className="px-2 mx-2">
              <Skeleton className="h-9 w-9" />
            </li>
          ))}
        </ul>
      );
    }
    return (
      <ul className="space-y-1">
        {[0, 1].map((i) => (
          <li key={i} className="px-2 py-2 mx-2 flex items-center gap-2">
            <Skeleton className="h-5 w-5 flex-shrink-0" />
            <Skeleton className="h-4 w-24" />
          </li>
        ))}
      </ul>
    );
  };

  const visibleSections = sections.filter((s) => s.items.length > 0);
  const brandLabel = branding?.clientName || (isAlgaDeskPortal ? 'AlgaDesk' : 'AlgaPSA');
  // Portal admins can hand-pick the side panel colour, so the artwork drawn on
  // it has to follow the colour that was actually painted.
  const panelIsLight = useSurfaceIsLight(panelRef, '--color-sidebar-bg');
  const sidebarLogoUrl = pickLogoForSurface(branding?.logoUrl, branding?.logoDarkUrl, panelIsLight);
  // The wordmark carries the company name itself, so wherever it renders the
  // panel drops its own name — the brand row and the organization row both.
  const wideLogoUrl = pickLogoForSurface(branding?.logoWideUrl, branding?.logoWideDarkUrl, panelIsLight);
  const showWideLogo = sidebarOpen && !!wideLogoUrl && failedWideLogoUrl !== wideLogoUrl;
  const transitionClass = transitionsEnabled
    ? 'transition-all duration-300 ease-in-out'
    : '';

  return (
    <Tooltip.Provider delayDuration={300}>
      <aside
        ref={panelRef}
        data-automation-id="client-portal-sidebar"
        data-collapsed={sidebarOpen ? 'false' : 'true'}
        className={`bg-sidebar-bg text-sidebar-text h-screen flex flex-col relative ${transitionClass} ${
          sidebarOpen ? 'w-64' : 'w-16'
        } sticky top-0 flex-shrink-0`}
      >
        {/* Brand */}
        <Link
          prefetch={false}
          href="/client-portal/dashboard"
          className="px-4 pt-4 pb-3 flex items-center space-x-2 hover:bg-sidebar-hover cursor-pointer"
          aria-label={t('sidebar.goToDashboard', 'Go to dashboard')}
          id="client-portal-logo-home-link"
        >
          {/* Logo URLs are arbitrary tenant input; <img> avoids the next/image domain allowlist. */}
          {showWideLogo && wideLogoUrl ? (
            <img
              src={wideLogoUrl}
              alt={brandLabel}
              className="h-14 w-auto max-w-full object-contain object-left"
              onError={() => setFailedWideLogoUrl(wideLogoUrl)}
            />
          ) : (
            <>
              {sidebarLogoUrl ? (
                <div className="w-8 h-8 rounded-full bg-sidebar-text/5 flex items-center justify-center overflow-hidden flex-shrink-0">
                  <img
                    src={sidebarLogoUrl}
                    alt={branding?.clientName || t('clientSettings.fields.clientLogo', {
                      defaultValue: 'Client logo',
                    })}
                    className="w-full h-full object-contain"
                  />
                </div>
              ) : (
                <div className="w-8 h-8 bg-[rgb(var(--color-primary-600))] rounded-full flex items-center justify-center overflow-hidden flex-shrink-0">
                  <Image
                    src="/images/avatar-purple-background.png"
                    alt={t('sidebar.logoAlt', 'Client portal logo')}
                    width={200}
                    height={200}
                    className="w-full h-full object-cover"
                  />
                </div>
              )}
              <span className={`text-xl font-semibold truncate ${sidebarOpen ? '' : 'hidden'}`}>
                {brandLabel}
              </span>
            </>
          )}
        </Link>

        {/* Organization label — redundant once the wordmark spells the name out. */}
        {sidebarOpen && !showWideLogo && branding?.clientName && (
          <div className="px-4 pb-3">
            <div className="text-[10px] uppercase tracking-wider text-sidebar-text/60">
              {t('nav.organization', 'Organization')}
            </div>
            <div className="mt-0.5 text-sm font-medium truncate">{branding.clientName}</div>
          </div>
        )}

        {/* Nav sections — the brand link above already pads its bottom. */}
        <nav
          className="flex-grow min-h-0 overflow-y-auto overscroll-contain sidebar-nav"
          aria-label={t('nav.clientPortalLabel', 'Client portal')}
        >
          {visibleSections.map((section, idx) => (
            <div key={section.id} className="px-2">
              {renderSectionHeader(section, idx)}
              <ul className="space-y-1">{section.items.map(renderItem)}</ul>
            </div>
          ))}

          {showMoreSection && (
            <div className="px-2">
              {renderSectionHeader(
                { title: t('nav.sections.more', 'More') },
                visibleSections.length,
              )}
              {permissionsLoaded
                ? <ul className="space-y-1">{moreItems.map(renderItem)}</ul>
                : renderMoreSkeleton()}
            </div>
          )}

          {!isAlgaDeskPortal && <ClientPortalExtensionsNav sidebarOpen={sidebarOpen} />}
        </nav>

        {/* How to reach the MSP — renders nothing when no contact is configured. */}
        <ClientPortalSupportContact sidebarOpen={sidebarOpen} />

        {/* Collapse toggle — withheld on a phone, where only the rail fits anyway. */}
        {narrowViewport ? null : (
          <CollapseToggleButton
            id="client-sidebar-toggle-button"
            isCollapsed={collapsed}
            collapsedLabel={t('sidebar.expandSidebar', 'Expand sidebar')}
            expandedLabel={t('sidebar.collapseSidebar', 'Collapse sidebar')}
            onClick={() => setCollapsed((v) => !v)}
            className="absolute -right-3 top-12 z-10"
          />
        )}
      </aside>
    </Tooltip.Provider>
  );
}

export default ClientPortalSidebar;
