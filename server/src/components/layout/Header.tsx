'use client';

import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { signOut } from 'next-auth/react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  Activity,
  BookOpen,
  Check,
  Copy,
  ExternalLink,
  HelpCircle,
  Home,
  LifeBuoy,
  PlusCircle,
  Send,
  Settings,
  Sparkles,
  User,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@alga-psa/ui/components/DropdownMenu';
import { Breadcrumbs, type BreadcrumbItem } from '@alga-psa/ui/components/Breadcrumbs';
import { usePageCrumb, type PageCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { Button } from '@alga-psa/ui/components/Button';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import ContactAvatar from '@alga-psa/ui/components/ContactAvatar';
import { NotificationBell } from '@alga-psa/notifications/components/NotificationBell';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { copyTextToClipboard } from '@alga-psa/ui/lib/clipboard';
import { isLicensedUserType } from '@alga-psa/types';
import {
  billingNavigationSections,
  bottomMenuItems,
  extensionsNavigationSections,
  inventoryNavigationSections,
  menuItems,
  settingsNavigationSections,
  type MenuItem,
  type NavigationSection,
} from '@/config/menuConfig';
import { filterMenuItemsByEdition } from './SidebarWithFeatureFlags';
import { CO_MANAGED_BREADCRUMB_ONLY_ITEMS, CO_MANAGED_MENU_GROUP } from '@/config/coManagedMenu';
import { getCurrentUser } from '@alga-psa/user-composition/actions/userQueryActions';
import { useUserAvatar, useContactAvatar } from '@alga-psa/user-composition/hooks';
import { MSP_SUBMIT_PERMISSION_KEYS } from '../../lib/service-requests/mspSubmitPermissions';
import { resolveCurrentUserGrants } from '../../lib/auth/currentUserGrants';
import { checkAccountManagementPermission } from '@alga-psa/auth/actions/permission-actions';
import { isSelfHostLicensingAction } from '@alga-psa/licensing/actions/license-actions';
import { NINEMINDS_PORTAL_URL } from '@/lib/ninemindsPortal';
import type { JobMetrics } from '@alga-psa/jobs/actions/job-actions';
import { getQueueMetricsAction } from '@alga-psa/jobs/actions/job-actions';
import { analytics } from '@alga-psa/analytics/client';
import { QuickCreateDialog, QuickCreateType } from './QuickCreateDialog';
import { useProduct } from '@/context/ProductContext';
import { filterMenuSectionsByProduct } from '@/lib/productSurfaceRegistry';
import { CO_MANAGED_SEAT_SURFACE } from '@shared/services/productSurfaceKinds';
import { ThemeToggle } from '@alga-psa/ui/components/ThemeToggle';
import { TrialBanner } from './TrialBanner';
import { PaymentFailedBanner } from './PaymentFailedBanner';
import { useQuickAsk } from './QuickAskContext';
import { useCatalogShortcut, useShortcutScope } from '@alga-psa/ui/keyboard-shortcuts';
import { useActionPolling } from '@alga-psa/ui/hooks';
import StopwatchHeaderIndicator from './StopwatchHeaderIndicator';

import type { DirectoryShellSeed } from '@/lib/loadDirectoryShell';
import type { PublicUser } from '@alga-psa/types';

type HeaderIdentity = Pick<PublicUser, 'user_id' | 'user_type' | 'tenant' | 'contact_id' | 'email' | 'first_name' | 'last_name'>;

// The support form loads the first time someone opens it, not with every page; it stays mounted afterwards.
const VendorSupportDialog = lazy(() =>
  import('./VendorSupportDialog').then((module) => ({ default: module.VendorSupportDialog })));

export const QUICK_CREATE_OPEN_EVENT = 'alga:quick-create:open';

interface HeaderProps {
  directoryShell?: DirectoryShellSeed;
  selfHostLicensing?: boolean;
  sidebarOpen: boolean;
  setSidebarOpen: React.Dispatch<React.SetStateAction<boolean>>;
  rightSidebarOpen: boolean;
  setRightSidebarOpen: React.Dispatch<React.SetStateAction<boolean>>;
}

interface QuickCreateOption {
  id: string;
  labelKey: string;
  labelDefault: string;
  descriptionKey: string;
  descriptionDefault: string;
  label: string;
  description: string;
  type: QuickCreateType;
}

const quickCreateOptions: QuickCreateOption[] = [
  {
    id: 'create-ticket',
    labelKey: 'header.quickCreate.options.ticket.label',
    labelDefault: 'Ticket',
    descriptionKey: 'header.quickCreate.options.ticket.description',
    descriptionDefault: 'Create a new support ticket',
    label: 'Ticket',
    description: 'Create a new support ticket',
    type: 'ticket'
  },
  {
    id: 'create-client',
    labelKey: 'header.quickCreate.options.client.label',
    labelDefault: 'Client',
    descriptionKey: 'header.quickCreate.options.client.description',
    descriptionDefault: 'Add a new client to your system',
    label: 'Client',
    description: 'Add a new client to your system',
    type: 'client'
  },
  {
    id: 'create-contact',
    labelKey: 'header.quickCreate.options.contact.label',
    labelDefault: 'Contact',
    descriptionKey: 'header.quickCreate.options.contact.description',
    descriptionDefault: 'Add a new contact person',
    label: 'Contact',
    description: 'Add a new contact person',
    type: 'contact'
  },
  {
    id: 'create-project',
    labelKey: 'header.quickCreate.options.project.label',
    labelDefault: 'Project',
    descriptionKey: 'header.quickCreate.options.project.description',
    descriptionDefault: 'Start a new project',
    label: 'Project',
    description: 'Start a new project',
    type: 'project'
  },
  {
    id: 'create-opportunity',
    labelKey: 'header.quickCreate.options.opportunity.label',
    labelDefault: 'Opportunity',
    descriptionKey: 'header.quickCreate.options.opportunity.description',
    descriptionDefault: 'Log a deal before you forget it',
    label: 'Opportunity',
    description: 'Log a deal before you forget it',
    type: 'opportunity'
  },
  {
    id: 'create-asset',
    labelKey: 'header.quickCreate.options.asset.label',
    labelDefault: 'Asset',
    descriptionKey: 'header.quickCreate.options.asset.description',
    descriptionDefault: 'Add a new device to your workspace',
    label: 'Asset',
    description: 'Add a new device to your workspace',
    type: 'asset'
  },
  {
    id: 'create-service',
    labelKey: 'header.quickCreate.options.service.label',
    labelDefault: 'Service',
    descriptionKey: 'header.quickCreate.options.service.description',
    descriptionDefault: 'Add a new billable service',
    label: 'Service',
    description: 'Add a new billable service',
    type: 'service'
  },
  {
    id: 'create-product',
    labelKey: 'header.quickCreate.options.product.label',
    labelDefault: 'Product',
    descriptionKey: 'header.quickCreate.options.product.description',
    descriptionDefault: 'Add a new product to your catalog',
    label: 'Product',
    description: 'Add a new product to your catalog',
    type: 'product'
  },
  {
    id: 'create-service-request',
    labelKey: 'header.quickCreate.options.serviceRequest.label',
    labelDefault: 'Service request',
    descriptionKey: 'header.quickCreate.options.serviceRequest.description',
    descriptionDefault: 'Submit a service request for a client contact',
    label: 'Service request',
    description: 'Submit a service request for a client contact',
    type: 'serviceRequest'
  }
];

/** Quick Create options that need a permission the user may not hold (resource:action). */
const QUICK_CREATE_REQUIRED_PERMISSIONS: Partial<Record<Exclude<QuickCreateType, null>, readonly string[]>> = {
  serviceRequest: MSP_SUBMIT_PERMISSION_KEYS,
};

type HeaderTranslator = (key: string, options?: Record<string, unknown>) => string;

export interface BreadcrumbTrailItem {
  name: string;
  /** The number of the open record, before its name. */
  number?: string;
  /**
   * Absent on the current page, on a page the user's product does not include, and on a crumb whose
   * page a later crumb names too.
   */
  href?: string;
}

/** The tab these pages open when their address names none. Each of their tabs is a menu entry of its own. */
export const DEFAULT_TAB_BY_PATH: Readonly<Record<string, string>> = {
  '/msp/billing': 'quotes',
  '/msp/settings': 'general',
};

/** The areas whose pages the sidebar lists in a mode of their own, by the area's translation key. */
const AREA_SECTIONS: Readonly<Record<string, readonly NavigationSection[]>> = {
  'nav.billing.label': billingNavigationSections,
  'nav.inventory.label': inventoryNavigationSections,
  'nav.extensions': extensionsNavigationSections,
  'sidebar.settings': settingsNavigationSections,
};

interface TrailNode {
  item: MenuItem;
  children: TrailNode[];
  /** Paths that belong to the item beside its own `href`. */
  relatedPaths: readonly string[];
}

const pathOf = (href: string): string => href.split('?')[0];

/** Section titles ("QUOTES") have no page, so a section's items go directly under the area. */
const toTrailNode = (item: MenuItem, sections: readonly NavigationSection[] = []): TrailNode => ({
  item,
  children: [...(item.subItems ?? []), ...sections.flatMap((section) => section.items)].map((child) => toTrailNode(child)),
  // An area holds every page below its path, also one that no menu entry names.
  relatedPaths: [...(item.relatedPaths ?? []), ...(sections.length > 0 && item.href ? [pathOf(item.href)] : [])],
});

const TRAIL_TREE: readonly TrailNode[] = [
  ...[...menuItems, ...bottomMenuItems].map((item) => toTrailNode(item, AREA_SECTIONS[item.translationKey ?? ''])),
  // Contributed through the UI slot rather than menuConfig, but still a titled route.
  ...[...CO_MANAGED_MENU_GROUP.items, ...CO_MANAGED_BREADCRUMB_ONLY_ITEMS].map((item) => toTrailNode(item)),
];

interface PageAddress {
  path: string;
  query: URLSearchParams;
}

const toAddress = (href: string): PageAddress => {
  const path = pathOf(href);
  const query = new URLSearchParams(href.slice(path.length));
  const defaultTab = DEFAULT_TAB_BY_PATH[path];
  if (defaultTab && !query.get('tab')) query.set('tab', defaultTab);
  // BillingDashboard still opens the former consolidated contracts tab, and links to it remain.
  if (path === '/msp/billing' && query.get('tab') === 'contracts') {
    query.set('tab', query.get('subtab') === 'templates' ? 'contract-templates' : 'client-contracts');
  }
  query.sort();
  return { path, query };
};

/** Two addresses that a menu entry cannot tell apart, such as a list and a record open on the list's address. */
const isSamePage = (left: PageAddress, right: PageAddress): boolean => left.path === right.path
  && (!DEFAULT_TAB_BY_PATH[left.path] || left.query.get('tab') === right.query.get('tab'));

const isSameAddress = (left: PageAddress, right: PageAddress): boolean =>
  left.path === right.path && left.query.toString() === right.query.toString();

const isWithin = (path: string, base: string): boolean => path === base || path.startsWith(`${base}/`);

interface TrailMatch {
  /** The matched entry, last, after its parents. */
  nodes: TrailNode[];
  path: string;
  queryPairs: number;
  /** False when only a related path matched, so the open page is not the entry's own. */
  byHref: boolean;
}

const findTrailMatches = (nodes: readonly TrailNode[], address: PageAddress, parents: TrailNode[] = []): TrailMatch[] =>
  nodes.flatMap((node) => {
    const branch = [...parents, node];
    const matches: TrailMatch[] = [];
    const { href } = node.item;
    if (href) {
      const target = toAddress(href);
      const pairs = [...target.query];
      // An entry chosen by its query, or one that opens its parent's page, does not own the pages below its path.
      const ownsPagesBelow = pairs.length === 0 && href !== parents.at(-1)?.item.href;
      const matchesPath = ownsPagesBelow ? isWithin(address.path, target.path) : address.path === target.path;
      if (matchesPath && pairs.every(([key, value]) => address.query.get(key) === value)) {
        matches.push({ nodes: branch, path: target.path, queryPairs: pairs.length, byHref: true });
      }
    }
    for (const path of node.relatedPaths) {
      if (isWithin(address.path, path)) matches.push({ nodes: branch, path, queryPairs: 0, byHref: false });
    }
    return [...matches, ...findTrailMatches(node.children, address, branch)];
  });

/**
 * Walks the menu tree for the open address and returns the deepest match preceded by its parent
 * sections, so a collapsed-nav user still reads where they are ("Assets > Equipment in custody"
 * rather than a bare leaf label). What the open page published (`page`) follows: its record, or
 * else its title where the menu does not name the page, and its open tab.
 *
 * `isReachable` says whether the user's product, edition and install include a page,
 * so no crumb links to one they do not have. The open page itself always counts.
 */
export const getBreadcrumbTrailByPath = (
  path: string | null | undefined,
  t: HeaderTranslator,
  isReachable: (item: MenuItem) => boolean = () => true,
  page: PageCrumb = {},
  query?: URLSearchParams | string | null,
): BreadcrumbTrailItem[] => {
  const label = (item: MenuItem): string =>
    item.translationKey ? t(item.translationKey, { defaultValue: item.name }) : item.name;
  const number = page.record && page.number ? { number: page.number } : null;
  const fallback = [{
    name: page.record || page.title || t('header.breadcrumb.dashboard', { defaultValue: 'Dashboard' }),
    ...number,
  }];

  if (!path) {
    return fallback;
  }

  const address = toAddress(`${path}?${query ?? ''}`);
  const listHref = page.record ? page.under : null;
  const [match] = findTrailMatches(TRAIL_TREE, listHref ? toAddress(listHref) : address).sort((left, right) =>
    right.path.length - left.path.length
    || right.nodes.length - left.nodes.length
    || right.queryPairs - left.queryPairs);

  if (!match) {
    return fallback;
  }

  // A nav group has no page of its own, so it leads to the first of its pages the user has.
  const targetOf = ({ item, children }: TrailNode): string | undefined =>
    [item, ...children.map((child) => child.item)]
      .find((entry) => entry.href && (isSamePage(toAddress(entry.href), address) || isReachable(entry)))?.href;
  const crumbs = match.nodes.map((node, index) => {
    const target = targetOf(node);
    const href = target && listHref && index === match.nodes.length - 1 ? listHref : target;
    return { name: label(node.item), href, target: href ? toAddress(href) : null };
  });

  // A page with its own menu entry is named already, so only a page below one adds its title.
  const titleAddsName = match.path !== address.path && page.title !== crumbs[crumbs.length - 1].name;
  const pageName = page.record || (titleAddsName ? page.title : null);
  const tab = page.record || !match.byHref ? null : page.tab;

  const trail = crumbs.map(({ name, href, target }, index): BreadcrumbTrailItem => {
    if (!target) return { name, href: undefined };
    // A tab's page is one step back, unless the address is already the page's own.
    const isOpenPage = !pageName && (tab ? isSameAddress(target, address) : isSamePage(target, address));
    const isNamedAgain = crumbs.slice(index + 1).some((later) => later.target && isSamePage(later.target, target));
    return { name, href: isOpenPage || isNamedAgain ? undefined : href };
  });
  return [...trail, ...(pageName ? [{ name: pageName, ...number }] : []), ...(tab ? [{ name: tab }] : [])];
};

export const getMenuItemNameByPath = (
  path: string | null | undefined,
  t: HeaderTranslator,
): string => {
  const trail = getBreadcrumbTrailByPath(path, t);
  return trail[trail.length - 1].name;
};

const TenantIdCopyBlock: React.FC<{ tenant: string }> = ({ tenant }) => {
  const { t } = useTranslation('msp/core');
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    // Falls back to execCommand on plain-http origins, where navigator.clipboard is absent. The fallback
    // textarea goes inside the open menu so Radix's focus trap does not pull focus away from it.
    if (!(await copyTextToClipboard(tenant, containerRef.current))) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div ref={containerRef} className="px-inset-x py-list-row">
      <p className="text-xs text-[rgb(var(--color-text-500))]">
        {t('header.tenantId.label', { defaultValue: 'Tenant ID' })}
      </p>
      <div className="mt-fact flex items-start gap-toolbar">
        <span
          className="min-w-0 flex-1 break-all font-identifier text-xs select-all text-[rgb(var(--color-text-700))]"
          title={tenant}
        >
          {tenant}
        </span>
        {/* A menu item so arrow keys reach it; preventDefault keeps the menu open for the Copied feedback. */}
        <DropdownMenuItem
          id="user-tenant-id-copy-button"
          aria-label={t('header.tenantId.copyAriaLabel', { defaultValue: 'Copy tenant ID' })}
          onSelect={(event) => {
            event.preventDefault();
            void handleCopy();
          }}
          className="shrink-0 gap-toolbar rounded border border-[rgb(var(--color-border-200))] px-fact py-title text-xs text-[rgb(var(--color-text-600))] hover:bg-[rgb(var(--color-border-100))] focus:bg-[rgb(var(--color-border-100))] focus:ring-2 focus:ring-[rgb(var(--color-primary-500))]"
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          <span aria-live="polite">
            {copied ? t('header.tenantId.copied', { defaultValue: 'Copied' }) : ''}
          </span>
        </DropdownMenuItem>
      </div>
    </div>
  );
};

const ALGADESK_QUICK_CREATE_TYPES: ReadonlySet<QuickCreateType> = new Set([
  'ticket',
  'client',
  'contact',
]);

const CO_MANAGED_SEAT_QUICK_CREATE_TYPES: ReadonlySet<QuickCreateType> = new Set([
  'ticket',
  'contact',
]);

// Service request (submit on behalf, alga-2026-0003313) is deliberately absent from both co-managed
// allowlists: the allowlists are closed sets, and the /msp/service-requests route namespace is not_found
// for co_managed in productSurfaceRegistry, so the option would lead to a 404 even though it files a ticket.
// The PSA product (allowedTypes === null) offers it, gated by MSP_SUBMIT_PERMISSION_KEYS; AlgaDesk excludes it.
const CO_MANAGED_QUICK_CREATE_TYPES: ReadonlySet<QuickCreateType> = new Set([
  'ticket',
  'contact',
  'project',
  'asset',
]);

const QuickCreateMenu: React.FC<{
  t: HeaderTranslator;
  initialPermissions?: DirectoryShellSeed['permissions'];
}> = ({ t, initialPermissions }) => {
  const [activeQuickCreate, setActiveQuickCreate] = useState<QuickCreateType>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const { isAlgaDesk, productCode, surfaceKind } = useProduct();
  const [permissions, setPermissions] = useState<readonly string[]>([]);
  useEffect(() => {
    let mounted = true;
    const requiredKeys = Object.values(QUICK_CREATE_REQUIRED_PERMISSIONS).flat();
    const seedCoversKeys = initialPermissions && requiredKeys.every((key) => initialPermissions.keys.includes(key));
    const request = seedCoversKeys
      ? Promise.resolve(initialPermissions.granted)
      : resolveCurrentUserGrants(requiredKeys);
    request
      .then((granted) => mounted && setPermissions(granted))
      .catch(() => mounted && setPermissions([]));
    return () => {
      mounted = false;
    };
  }, [initialPermissions]);
  const allowedTypes = surfaceKind === CO_MANAGED_SEAT_SURFACE
    ? CO_MANAGED_SEAT_QUICK_CREATE_TYPES
    : productCode === 'co_managed'
      ? CO_MANAGED_QUICK_CREATE_TYPES
      : isAlgaDesk ? ALGADESK_QUICK_CREATE_TYPES : null;
  const productOptions = allowedTypes
    ? quickCreateOptions.filter((option) => allowedTypes.has(option.type))
    : quickCreateOptions;
  const visibleOptions = productOptions.filter((option) => {
    const required = option.type ? QUICK_CREATE_REQUIRED_PERMISSIONS[option.type] : undefined;
    return !required || required.every((key) => permissions.includes(key));
  });
  const translatedOptions = visibleOptions.map((option) => ({
    ...option,
    label: t(option.labelKey, { defaultValue: option.labelDefault }),
    description: t(option.descriptionKey, { defaultValue: option.descriptionDefault }),
  }));

  const handleQuickCreateSelect = (type: QuickCreateType) => {
    analytics.capture('ui.quick_create.select', { target: type });
    setMenuOpen(false);
    setActiveQuickCreate(type);
  };

  useEffect(() => {
    const openMenu = () => {
      setMenuOpen(true);
    };

    window.addEventListener(QUICK_CREATE_OPEN_EVENT, openMenu);
    return () => window.removeEventListener(QUICK_CREATE_OPEN_EVENT, openMenu);
  }, []);
  useShortcutScope('page');
  useCatalogShortcut('global.quickCreate', () => {
    setMenuOpen(true);
  }, { enabled: translatedOptions.length > 0 });

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            id="global-quick-create-trigger"
            variant="ghost"
            size="sm"
            className="flex items-center"
            aria-label={t('header.quickCreate.ariaLabel', { defaultValue: 'Open quick create' })}
          >
            <PlusCircle className="h-5 w-5" />
            <span className="hidden lg:inline text-sm font-medium">
              {t('header.quickCreate.title', { defaultValue: 'Quick create' })}
            </span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <div className="px-inset-x py-list-row">
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
              {t('header.quickCreate.heading', { defaultValue: 'Create' })}
            </p>
          </div>
          {translatedOptions.map((option) => (
            <DropdownMenuItem
              key={option.id}
              id={`${option.id}-menu-item`}
              onSelect={() => handleQuickCreateSelect(option.type)}
              className="flex flex-col items-start gap-title"
            >
              <span className="text-sm font-medium text-gray-900">{option.label}</span>
              <span className="text-xs text-gray-500">{option.description}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      
      {activeQuickCreate && (
        <QuickCreateDialog
          type={activeQuickCreate}
          onClose={() => setActiveQuickCreate(null)}
        />
      )}
    </>
  );
};

const RESOURCE_LINKS = [
  {
    id: 'resources-documentation',
    href: 'https://www.nineminds.com/documentation',
    icon: BookOpen,
    labelKey: 'header.resources.documentation',
    labelDefault: 'Documentation',
  },
  {
    id: 'resources-support',
    href: 'https://www.nineminds.com/support',
    icon: LifeBuoy,
    labelKey: 'header.resources.support',
    labelDefault: 'Contact support',
  },
] as const;

const ResourcesMenu: React.FC<{ t: HeaderTranslator; userEmail?: string }> = ({ t, userEmail }) => {
  const [supportDialogOpen, setSupportDialogOpen] = useState<boolean>(false);
  const hasOpenedSupportDialog = useRef(false);
  if (supportDialogOpen) hasOpenedSupportDialog.current = true;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            id="header-resources-menu-trigger"
            variant="ghost"
            size="icon"
            aria-label={t('header.resources.ariaLabel', { defaultValue: 'Resources and help' })}
          >
            <HelpCircle className="h-5 w-5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[220px]">
          <div className="px-inset-x py-list-row">
            <p className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('header.resources.title', { defaultValue: 'Resources' })}
            </p>
          </div>
          <DropdownMenuSeparator />
          {RESOURCE_LINKS.map((link) => (
            <DropdownMenuItem key={link.id} asChild>
              <a
                id={`${link.id}-menu-item`}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => analytics.capture('ui.resources_menu.select', { target: link.id })}
              >
                <link.icon className="mr-toolbar h-4 w-4" />
                {t(link.labelKey, { defaultValue: link.labelDefault })}
                <ExternalLink className="ml-toolbar h-3 w-3 opacity-60" />
              </a>
            </DropdownMenuItem>
          ))}
          <DropdownMenuItem
            id="resources-submit-ticket-menu-item"
            onSelect={() => {
              analytics.capture('ui.resources_menu.select', { target: 'resources-submit-ticket' });
              setSupportDialogOpen(true);
            }}
          >
            <Send className="mr-toolbar h-4 w-4" />
            {t('header.resources.submitTicket', { defaultValue: 'Submit a ticket to Nine Minds' })}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {hasOpenedSupportDialog.current && (
        <Suspense fallback={null}>
          <VendorSupportDialog
            isOpen={supportDialogOpen}
            onClose={() => setSupportDialogOpen(false)}
            userEmail={userEmail}
            t={t}
          />
        </Suspense>
      )}
    </>
  );
};

// NotificationMenu component removed - replaced with NotificationBell

const JobActivityIndicator: React.FC<{
  t: HeaderTranslator;
  initialMetrics?: PromiseLike<JobMetrics | null>;
}> = ({ t, initialMetrics }) => {
  const router = useRouter();
  const pendingInitialMetrics = useRef(initialMetrics);
  const [metrics, setMetrics] = useState<JobMetrics | null>(null);
  const [loading, setLoading] = useState<boolean>(false);

  const fetchMetrics = useCallback(async () => {
    setLoading(true);
    try {
      const initial = pendingInitialMetrics.current;
      pendingInitialMetrics.current = undefined;
      const data = await (initial ?? getQueueMetricsAction());
      setMetrics(data);
    } finally {
      setLoading(false);
    }
  }, []);

  useActionPolling(fetchMetrics, { intervalMs: 15000 });

  const activeJobs = metrics?.active ?? 0;
  // The dot is labelled "Failed last 24h", so it must use the time-bounded
  // count — the all-time `failed` would keep it amber forever.
  const failedJobs = metrics?.failedLast24h ?? 0;
  const hasAttention = failedJobs > 0;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          id="job-activity-trigger"
          variant="ghost"
          size="icon"
          aria-label={t('header.jobs.ariaLabel', { defaultValue: 'View background job activity' })}
          className="relative"
        >
          <Activity className={`h-5 w-5 ${hasAttention ? 'text-amber-600' : 'text-gray-600'}`} />
          {(activeJobs > 0 || failedJobs > 0) && (
            <span className={`absolute right-1 top-1 inline-flex h-2.5 w-2.5 rounded-full ${failedJobs > 0 ? 'bg-amber-500' : 'bg-emerald-500'}`} />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <div className="px-inset-x py-list-row">
          <p className="text-sm font-semibold text-gray-900">
            {t('header.jobs.title', { defaultValue: 'Background jobs' })}
          </p>
          <p className="text-xs text-gray-500">
            {t('header.jobs.description', {
              defaultValue: 'Track imports, automation runs, and scheduled work.',
            })}
          </p>
        </div>
        <DropdownMenuSeparator />
        <div className="px-inset-x py-list-row space-y-head">
          <div className="flex items-center justify-between text-sm">
            <span className="text-gray-600">
              {t('header.jobs.active', { defaultValue: 'Active jobs' })}
            </span>
            <span className="font-medium text-gray-900">{loading ? '—' : activeJobs}</span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-gray-600">
              {t('header.jobs.queued', { defaultValue: 'Queued jobs' })}
            </span>
            <span className="font-medium text-gray-900">{loading ? '—' : metrics?.queued ?? 0}</span>
          </div>
          <div className="flex items-center justify-between text-sm">
            <span className="text-gray-600">
              {t('header.jobs.failedLast24h', { defaultValue: 'Failed last 24h' })}
            </span>
            <span className={`font-medium ${failedJobs > 0 ? 'text-amber-600' : 'text-gray-900'}`}>{loading ? '—' : failedJobs}</span>
          </div>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          id="open-job-center-menu-item"
          onSelect={() => {
            analytics.capture('ui.job_center.opened');
            router.push('/msp/jobs');
          }}
        >
          {t('header.jobs.openJobCenter', { defaultValue: 'Open job center' })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

export default function Header({
  sidebarOpen,
  setSidebarOpen,
  directoryShell,
  selfHostLicensing,
  rightSidebarOpen: _rightSidebarOpen,
  setRightSidebarOpen: _setRightSidebarOpen,
}: HeaderProps) {
  const { t } = useTranslation('msp/core');
  // The shell seed carries only these fields; the getCurrentUser() fallback returns the full public user.
  const [userData, setUserData] = useState<HeaderIdentity | null>(null);
  const [canManageAccount, setCanManageAccount] = useState<boolean>(false);
  // Self-host/on-prem installs manage billing via the Nine Minds client portal,
  // not the in-app Stripe account page.
  const [isOnPrem, setIsOnPrem] = useState<boolean>(selfHostLicensing ?? false);
  const router = useRouter();
  const { aiAssistantAvailable, openQuickAsk } = useQuickAsk();

  // Use SWR hooks for avatar - only one will be active based on user type
  const { avatarUrl: userAvatarUrl } = useUserAvatar(
    isLicensedUserType(userData?.user_type) ? userData?.user_id : undefined,
    isLicensedUserType(userData?.user_type) ? userData?.tenant : undefined,
    directoryShell?.userAvatar,
  );
  const { avatarUrl: contactAvatarUrl } = useContactAvatar(
    userData?.user_type === 'client' ? userData?.contact_id ?? undefined : undefined,
    userData?.user_type === 'client' ? userData?.tenant : undefined
  );

  // Select the appropriate avatar URL based on user type
  const avatarUrl = userData?.user_type === 'client' ? contactAvatarUrl : userAvatarUrl;

  useEffect(() => {
    let active = true;
    async function fetchUserData() {
      try {
        const user = await (directoryShell?.identity ?? getCurrentUser());
        if (!active || !user) return;
        setUserData(user);
        const [hasAccountPermission, onPrem] = await Promise.all([
          directoryShell?.canManageAccount ?? checkAccountManagementPermission(),
          selfHostLicensing ?? isSelfHostLicensingAction(),
        ]);
        if (active) {
          setCanManageAccount(hasAccountPermission);
          setIsOnPrem(onPrem);
        }
      } catch (error) {
        if (active) console.error('Failed to load header user data:', error);
      }
    }

    void fetchUserData();
    return () => { active = false; };
  }, [directoryShell, selfHostLicensing]);

  const handleSignOut = () => {
    signOut({ callbackUrl: '/auth/signin', redirect: true });
  };

  const pathname = usePathname();
  const searchParams = useSearchParams();
  const showWorkflowQuickAsk = aiAssistantAvailable && Boolean(pathname?.startsWith('/msp/workflow-editor'));
  const handleWorkflowQuickAskOpen = () => {
    analytics.capture('ui.workflow_designer.quick_ask.opened', { source: 'header' });
    openQuickAsk();
  };
  const { record, number, under, title, tab } = usePageCrumb();
  const { productCode, surfaceKind, edition } = useProduct();
  const breadcrumbItems = useMemo(() => {
    const items: BreadcrumbItem[] = [{
      label: t('header.breadcrumb.home', { defaultValue: 'Home' }),
      href: '/',
      icon: <Home className="h-5 w-5" />,
      iconOnly: true,
    }];
    if (!pathname || pathname === '/') return items;

    const isReachable = (item: MenuItem) => (!item.requiresSelfHost || isOnPrem) && filterMenuSectionsByProduct(
      { productCode, surfaceKind },
      [{ items: filterMenuItemsByEdition([item], edition) }],
    ).length > 0;
    const trail = getBreadcrumbTrailByPath(pathname, t, isReachable, { record, number, under, title, tab }, searchParams);
    return [...items, ...trail.map(({ name, number: recordNumber, href }) => ({ label: name, number: recordNumber, href }))];
  }, [pathname, searchParams, t, record, number, under, title, tab, productCode, surfaceKind, edition, isOnPrem]);

  return (
    <header className="flex flex-wrap items-center justify-between min-h-topbar gap-y-fact border-b border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-tile-x py-fact shadow-sm md:flex-nowrap">
      {/* The trail fits the width it is given, so the row and not the trail's text sets that width. */}
      <div className="min-w-0 basis-full md:grow md:basis-80">
        <Breadcrumbs items={breadcrumbItems} />
      </div>

      <div className="flex max-w-full flex-wrap items-center gap-toolbar md:flex-nowrap md:gap-block">
        <PaymentFailedBanner />
        <TrialBanner />
        {showWorkflowQuickAsk ? (
          <button
            id="workflow-designer-ask-ai"
            type="button"
            className="inline-flex items-center gap-toolbar rounded-md px-inset-x py-list-row text-sm font-medium text-[rgb(var(--color-primary-600))] transition-colors hover:bg-[rgb(var(--color-primary-50))] hover:text-[rgb(var(--color-primary-700))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] focus:ring-offset-2"
            aria-label={t('header.quickAsk.ariaLabel', { defaultValue: 'Ask AI about this workflow' })}
            title={t('header.quickAsk.shortcutHint', { defaultValue: 'Open Quick ask for workflow guidance' })}
            onClick={handleWorkflowQuickAskOpen}
          >
            <Sparkles className="h-5 w-5" />
            <span className="hidden lg:inline">{t('header.quickAsk.title', { defaultValue: 'Ask AI' })}</span>
          </button>
        ) : null}
        <QuickCreateMenu t={t} initialPermissions={directoryShell?.permissions} />
        <ResourcesMenu t={t} userEmail={userData?.email} />
        <ThemeToggle
          initialPreference={directoryShell?.themePreference}
          labels={{
            ariaLabel: t('header.themeToggle.ariaLabel', { defaultValue: 'Theme toggle' }),
            light: t('header.themeToggle.light', { defaultValue: 'Light' }),
            dark: t('header.themeToggle.dark', { defaultValue: 'Dark' }),
            system: t('header.themeToggle.system', { defaultValue: 'System' }),
            selected: t('header.themeToggle.selected', { defaultValue: 'Selected' }),
          }}
        />
        <StopwatchHeaderIndicator />
        <NotificationBell initialInbox={directoryShell?.inbox} />
        <JobActivityIndicator t={t} initialMetrics={directoryShell?.jobMetrics} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id="user-menu-trigger"
              variant="ghost"
              size="icon"
              aria-label={t('header.openUserMenu')}
              className="relative rounded-full"
            >
              {userData?.user_type === 'client' ? (
                <ContactAvatar
                  contactId={userData?.contact_id || ''}
                  contactName={`${userData?.first_name || ''} ${userData?.last_name || ''}`}
                  avatarUrl={avatarUrl}
                  size="sm"
                />
              ) : (
                <UserAvatar
                  userId={userData?.user_id || ''}
                  userName={`${userData?.first_name || ''} ${userData?.last_name || ''}`}
                  avatarUrl={avatarUrl}
                  size="sm"
                />
              )}
              <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 bg-green-500 rounded-full border-2 border-[rgb(var(--color-card))]" />
            </Button>
          </DropdownMenuTrigger>

          <DropdownMenuContent align="end" className="w-72">
            <div className="px-inset-x py-list-row">
              <p className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {userData
                  ? `${userData.first_name ?? ''} ${userData.last_name ?? ''}`.trim()
                  : t('header.userFallback', { defaultValue: 'User' })}
              </p>
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('header.quickAccess', { defaultValue: 'Quick access to profile & account.' })}
              </p>
            </div>
            {userData?.tenant && (
              <>
                <DropdownMenuSeparator />
                <TenantIdCopyBlock tenant={userData.tenant} />
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              id="user-profile-menu-item"
              onSelect={() => router.push(userData?.user_type === 'client' ? '/client/profile' : '/msp/profile')}
            >
              <User className="mr-toolbar h-4 w-4" />
              {t('header.profile', { defaultValue: 'Profile' })}
            </DropdownMenuItem>
            {canManageAccount && (
              <DropdownMenuItem
                id="user-account-menu-item"
                onSelect={() =>
                  isOnPrem
                    ? window.open(NINEMINDS_PORTAL_URL, '_blank', 'noopener,noreferrer')
                    : router.push('/msp/account')
                }
              >
                <Settings className="mr-toolbar h-4 w-4" />
                {t('header.account', { defaultValue: 'Account' })}
                {isOnPrem && <ExternalLink className="ml-toolbar h-3 w-3 opacity-60" />}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              id="user-sign-out-menu-item"
              onSelect={handleSignOut}
            >
              {t('header.signOut', { defaultValue: 'Sign out' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
