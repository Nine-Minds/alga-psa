// server/src/config/menuConfig.ts

import type { ElementType } from 'react';
import { TIER_FEATURES, type PublicUserWithRoles } from '@alga-psa/types';
import { MSP_SUBMIT_PERMISSION_KEYS } from '../lib/service-requests/mspSubmitPermissions';
import {
  Activity,
  ArrowRightLeft,
  AtSign,
  Bell,
  BookOpen,
  Building2,
  Calendar,
  CalendarClock,
  CheckCircle,
  ClipboardCheck,
  ClipboardList,
  Clock,
  Coins,
  CreditCard,
  Download,
  FileBarChart,
  FileOutput,
  FileSignature,
  FileText,
  FlaskConical,
  FolderTree,
  Globe,
  Gauge,
  Ghost,
  Handshake,
  HardDrive,
  HelpCircle,
  Home,
  KeyRound,
  FileKey,
  Layers3,
  LayoutTemplate,
  MessageSquareText,
  ListTodo,
  ListChecks,
  ListTree,
  Mail,
  MapPin,
  Megaphone,
  Package,
  Palette,
  Percent,
  Plug,
  Puzzle,
  Receipt,
  ReceiptText,
  Rocket,
  Server,
  Settings,
  Share2,
  Shield,
  SlidersHorizontal,
  SquareActivity,
  SquareDashedKanban,
  Timer,
  User,
  UserCog,
  Users,
  Target,
  Repeat,
  Ticket,
  Tags,
  BadgeCheck,
  Wrench,
  PackageOpen,
  AlertTriangle
} from 'lucide-react';

// Navigation modes for the unified sidebar
export type NavMode = 'main' | 'settings' | 'billing' | 'extensions' | 'inventory';
export type MenuEdition = 'community' | 'enterprise';

const ENTERPRISE_ONLY_EDITIONS: readonly MenuEdition[] = ['enterprise'];

// Mirrors the session check for MCP provisioning. The API enforces access on every request.
export function isInternalAdmin(user: PublicUserWithRoles | null): boolean {
  return user?.user_type === 'internal' && user.roles?.some((role) => role.role_name?.toLowerCase() === 'admin') === true;
}

export interface MenuItem {
  name: string;
  icon: ElementType;
  translationKey?: string;
  href?: string;
  /**
   * Route prefixes that belong to this item although they live outside `href`
   * (detail pages such as a workflow run). Used to label the header breadcrumb
   * and to keep the parent row highlighted across the whole subtree.
   */
  relatedPaths?: readonly string[];
  /** A leaf row that also highlights on its `relatedPaths` (pages reached from it with no row of their own). */
  highlightOnRelatedPaths?: boolean;
  subItems?: MenuItem[];
  requiredFeature?: TIER_FEATURES;
  availableEditions?: readonly MenuEdition[];
  underConstruction?: boolean;
  requiresSelfHost?: boolean;
  requiresAdmin?: boolean;
  /** One `resource:action`, or several that must all be held. */
  requiredPermission?: string | readonly string[];
  /** Several `resource:action` keys where holding any one grants visibility. */
  requiredAnyPermission?: readonly string[];
}

export interface NavigationSection {
  /** Stable React key for sections that have no title (the main group and slot-contributed groups). */
  id?: string;
  title: string;
  translationKey?: string;
  items: MenuItem[];
}

export const navigationSections: NavigationSection[] = [
  {
    id: 'main',
    title: '',
    items: [
      {
        name: 'Home',
        translationKey: 'nav.home',
        icon: Home,
        href: '/msp/dashboard'
      },
      {
        name: 'User activities',
        translationKey: 'nav.userActivities',
        // Not a bar chart: that glyph family belongs to Reports, and a collapsed
        // rail reader guesses "Reports" every time it appears here.
        icon: ListChecks,
        href: '/msp/user-activities'
      },
      {
        name: 'Tickets',
        translationKey: 'nav.tickets',
        icon: Ticket,
        subItems: [
          { name: 'All tickets', translationKey: 'nav.ticketsAll', icon: Ticket, href: '/msp/tickets' },
          // Capability-gated: SidebarWithFeatureFlags removes it unless the co-managed capability is served.
          { name: 'Customer tickets', translationKey: 'nav.ticketsCustomer', icon: Ticket, href: '/msp/tickets/customer' },
          { name: 'Recurring tickets', translationKey: 'nav.ticketsRecurring', icon: Repeat, href: '/msp/tickets/recurring', requiredPermission: 'recurring_ticket:read' },
          { name: 'Ticket templates', translationKey: 'nav.ticketsTemplates', icon: LayoutTemplate, href: '/msp/tickets/templates', requiredPermission: 'ticket_template:read' },
          { name: 'Canned responses', translationKey: 'nav.ticketsCannedResponses', icon: MessageSquareText, href: '/msp/tickets/canned-responses', requiredPermission: 'canned_response:read' }
        ]
      },
      {
        name: 'Service requests',
        translationKey: 'nav.serviceRequests',
        icon: LayoutTemplate,
        subItems: [
          { name: 'Manage requests', translationKey: 'nav.serviceRequestsManage', icon: LayoutTemplate, href: '/msp/service-requests' },
          { name: 'Submit on behalf of…', translationKey: 'nav.serviceRequestsSubmit', icon: LayoutTemplate, href: '/msp/service-requests/submit', requiredPermission: MSP_SUBMIT_PERMISSION_KEYS }
        ]
      },
      {
        name: 'Surveys',
        translationKey: 'nav.surveys',
        // A star reads as "favourites", not "surveys".
        icon: ClipboardCheck,
        href: '/msp/surveys/dashboard'
      },
      {
        name: 'Projects',
        translationKey: 'nav.projects',
        icon: ListTodo,
        subItems: [
          { name: 'All projects', translationKey: 'nav.projectsAll', icon: ListTodo, href: '/msp/projects' },
          { name: 'Templates', translationKey: 'nav.projectsTemplates', icon: SquareDashedKanban, href: '/msp/projects/templates' }
        ]
      },
      {
        name: 'Clients',
        translationKey: 'nav.clients',
        icon: Building2,
        href: '/msp/clients'
      },
      {
        name: 'Opportunities',
        translationKey: 'nav.opportunities',
        icon: Target,
        href: '/msp/opportunities'
      },
      {
        name: 'Marketing',
        translationKey: 'nav.marketing.label',
        icon: Megaphone,
        subItems: [
          { name: 'Calendar', translationKey: 'nav.marketing.calendar', icon: Calendar, href: '/msp/marketing/calendar' },
          { name: 'Posts', translationKey: 'nav.marketing.posts', icon: Share2, href: '/msp/marketing/posts' },
          { name: 'Content', translationKey: 'nav.marketing.content', icon: FileText, href: '/msp/marketing/content' },
          { name: 'Campaigns', translationKey: 'nav.marketing.campaigns', icon: Target, href: '/msp/marketing/campaigns' },
          { name: 'Sequences', translationKey: 'nav.marketing.sequences', icon: Mail, href: '/msp/marketing/sequences' },
          { name: 'Forms', translationKey: 'nav.marketing.forms', icon: ClipboardList, href: '/msp/marketing/forms' },
          { name: 'Channels', translationKey: 'nav.marketing.channels', icon: AtSign, href: '/msp/marketing/channels' }
        ]
      },
      {
        name: 'Contacts',
        translationKey: 'nav.contacts',
        icon: Users,
        href: '/msp/contacts'
      },
      {
        name: 'Interactions',
        translationKey: 'nav.interactions',
        icon: Handshake,
        href: '/msp/interactions'
      },
      {
        name: 'Documents',
        translationKey: 'nav.documents',
        icon: FileText,
        subItems: [
          { name: 'All documents', translationKey: 'nav.documentsAll', icon: FileText, href: '/msp/documents' },
          { name: 'Knowledge base', translationKey: 'nav.knowledgeBase', icon: BookOpen, href: '/msp/knowledge-base' }
        ]
      },
      {
        name: 'Assets',
        translationKey: 'nav.assets',
        // A screen is the System Monitoring metaphor; assets are devices.
        icon: HardDrive,
        subItems: [
          { name: 'All assets', translationKey: 'nav.assetsAll', icon: HardDrive, href: '/msp/assets' },
          { name: 'Maintenance', translationKey: 'nav.assetsMaintenance', icon: Wrench, href: '/msp/assets/maintenance' },
          { name: 'Equipment in custody', translationKey: 'nav.assetsCustody', icon: PackageOpen, href: '/msp/assets/custody' },
          { name: 'Licenses', translationKey: 'nav.assetsLicenses', icon: FileKey, href: '/msp/assets/licenses' },
          // Hidden in SidebarWithFeatureFlags unless `asset-checkout` is on.
          { name: 'Checkouts', translationKey: 'nav.assetsCheckouts', icon: ArrowRightLeft, href: '/msp/assets/checkouts' },
          { name: 'Site audits', translationKey: 'nav.assetsAudits', icon: ClipboardCheck, href: '/msp/assets/audits' }
        ]
      },
      {
        name: 'Passwords',
        translationKey: 'nav.passwords',
        icon: KeyRound,
        href: '/msp/credentials',
        requiredFeature: TIER_FEATURES.CREDENTIALS,
        availableEditions: ENTERPRISE_ONLY_EDITIONS,
      },
      {
        name: 'Inventory',
        translationKey: 'nav.inventory.label',
        icon: Package,
        href: '/msp/inventory',
        // Document Layouts lives under the Inventory sidebar (inventoryNavigationSections) but at
        // /msp/document-templates, so the header breadcrumb needs it named here too.
        relatedPaths: ['/msp/document-templates'],
      },
      {
        name: 'Reports',
        translationKey: 'nav.billing.reports',
        icon: FileBarChart,
        href: '/msp/reports'
      },
      {
        name: 'Time management',
        translationKey: 'nav.timeManagement',
        icon: Clock,
        subItems: [
          { name: 'Time entry', translationKey: 'nav.timeEntry', icon: Clock, href: '/msp/time-entry' },
          { name: 'Approvals', translationKey: 'nav.approvals', icon: CheckCircle, href: '/msp/time-sheet-approvals' },
        ]
      },
      {
        name: 'Billing',
        translationKey: 'nav.billing.label',
        icon: CreditCard,
        href: '/msp/billing?tab=client-contracts'
      },
      {
        name: 'Schedule',
        translationKey: 'nav.schedule',
        icon: Calendar,
        href: '/msp/schedule'
      },
      {
        name: 'Technician dispatch',
        translationKey: 'nav.technicianDispatch',
        icon: MapPin,
        href: '/msp/technician-dispatch'
      },
      {
        name: 'Workflows',
        translationKey: 'nav.workflows',
        icon: Rocket,
        // Run Studio pages belong to workflows as a whole, so the sidebar highlights this row and not
        // the Control Panel. The page itself places its run under the Control Panel in the breadcrumb.
        relatedPaths: ['/msp/workflows/runs'],
        subItems: [
          {
            name: 'Control panel',
            translationKey: 'nav.controlPanel',
            icon: Gauge,
            href: '/msp/workflow-control',
            availableEditions: ENTERPRISE_ONLY_EDITIONS,
          },
          {
            name: 'Workflow editor',
            translationKey: 'nav.workflowEditor',
            icon: ListTree,
            href: '/msp/workflow-editor',
            availableEditions: ENTERPRISE_ONLY_EDITIONS,
          },
        ]
      },
      {
        name: 'System monitoring',
        translationKey: 'nav.systemMonitoring',
        // A screen with an activity trace — the monitoring metaphor, and the same
        // glyph the dashboard's System Monitoring card uses.
        icon: SquareActivity,
        subItems: [
          // Same glyph the header's job activity indicator uses for /msp/jobs.
          { name: 'Job monitoring', translationKey: 'nav.jobMonitoring', icon: Activity, href: '/msp/jobs' },
          { name: 'Email logs', translationKey: 'nav.emailLogs', icon: Mail, href: '/msp/email-logs' },
        ]
      },
      {
        name: 'Extensions',
        translationKey: 'nav.extensions',
        icon: Puzzle,
        href: '/msp/extensions',
        requiredFeature: TIER_FEATURES.EXTENSIONS,
        availableEditions: ENTERPRISE_ONLY_EDITIONS,
      }
    ]
  }
];

export const menuItems: MenuItem[] = navigationSections.flatMap((section) => section.items);

export const bottomMenuItems: MenuItem[] = [
  {
    name: 'Settings',
    translationKey: 'sidebar.settings',
    icon: Settings,
    // The quick links below only cover three of the settings pages; without these
    // prefixes the main nav has nothing highlighted anywhere else under settings.
    relatedPaths: ['/msp/settings', '/msp/licenses'],
    subItems: [
      { name: 'General', translationKey: 'settings.tabs.general', icon: SlidersHorizontal, href: '/msp/settings' },
      { name: 'Profile', translationKey: 'settings.tabs.profile', icon: User, href: '/msp/profile' },
      {
        name: 'Security',
        translationKey: 'settings.tabs.security',
        href: '/msp/security-settings',
        icon: Shield,
      },
    ]
  },
  { name: 'Support', translationKey: 'sidebar.support', icon: HelpCircle, href: 'https://www.nineminds.com/support' },
];

// Settings navigation sections - used when sidebar is in 'settings' mode
// These correspond to the settings tabs in SettingsPage
// LEVERAGE: pattern settings-tabs-twice — the settings tab set is defined twice (here, and in SettingsPage.tsx's allTabs builder); the two lists drift. Both lists should derive from one gated registry (cf. providerRegistry.ts requiresEnterprise).
export const settingsNavigationSections: NavigationSection[] = [
  {
    title: 'Organization & access',
    translationKey: 'settings.sections.organizationAccess',
    items: [
      { name: 'General', translationKey: 'settings.tabs.general', icon: Settings, href: '/msp/settings?tab=general' },
      { name: 'Users', translationKey: 'settings.tabs.users', icon: UserCog, href: '/msp/settings/users' },
      { name: 'Teams', translationKey: 'settings.tabs.teams', icon: Users, href: '/msp/settings?tab=teams' },
      { name: 'Language', translationKey: 'settings.tabs.language', icon: Globe, href: '/msp/settings/language' },
      {
        name: 'Appearance',
        translationKey: 'settings.tabs.appearance',
        icon: Palette,
        href: '/msp/settings/appearance',
        availableEditions: ENTERPRISE_ONLY_EDITIONS,
      },
      { name: 'Client portal', translationKey: 'settings.tabs.clientPortal', icon: AtSign, href: '/msp/settings/client-portal' },
      { name: 'License', translationKey: 'settings.tabs.license', icon: BadgeCheck, href: '/msp/licenses', requiresSelfHost: true },
    ]
  },
  {
    title: 'Work management',
    translationKey: 'settings.sections.workManagement',
    items: [
      { name: 'Ticketing', translationKey: 'settings.tabs.ticketing', icon: Ticket, href: '/msp/settings?tab=ticketing' },
      { name: 'Tags', translationKey: 'settings.tabs.tags', icon: Tags, href: '/msp/settings/tags' },
      { name: 'SLA', translationKey: 'settings.tabs.sla', icon: Timer, href: '/msp/settings/sla' },
      { name: 'Projects', translationKey: 'settings.tabs.projects', icon: ListTodo, href: '/msp/settings/projects' },
      { name: 'Assets', translationKey: 'settings.tabs.assets', icon: HardDrive, href: '/msp/settings/assets' },
      { name: 'Interactions', translationKey: 'settings.tabs.interactions', icon: Handshake, href: '/msp/settings/interactions' },
      { name: 'Opportunities', translationKey: 'settings.tabs.opportunities', icon: Target, href: '/msp/settings/opportunities' },
    ]
  },
  {
    title: 'Time & billing',
    translationKey: 'settings.sections.timeBilling',
    items: [
      { name: 'Time entry', translationKey: 'settings.tabs.timeEntry', icon: Clock, href: '/msp/settings/time-entry' },
      { name: 'Billing', translationKey: 'settings.tabs.billing', icon: CreditCard, href: '/msp/settings/billing' },
    ]
  },
  {
    title: 'Communication',
    translationKey: 'settings.sections.communication',
    items: [
      { name: 'Notifications', translationKey: 'settings.tabs.notifications', icon: Bell, href: '/msp/settings?tab=notifications' },
      { name: 'Email', translationKey: 'settings.tabs.email', icon: Mail, href: '/msp/settings/email' },
    ]
  },
  {
    title: 'Data & integration',
    translationKey: 'settings.sections.dataIntegration',
    items: [
      { name: 'Secrets', translationKey: 'settings.tabs.secrets', icon: KeyRound, href: '/msp/settings/secrets' },
      { name: 'Imports & exports', translationKey: 'settings.tabs.importExport', icon: Download, href: '/msp/settings/import-export' },
      { name: 'Integrations', translationKey: 'settings.tabs.integrations', icon: Plug, href: '/msp/settings/integrations' },
      {
        name: 'MCP server',
        translationKey: 'settings.tabs.mcpServer',
        icon: Server,
        href: '/msp/settings/mcp-server',
        requiresAdmin: true,
        availableEditions: ENTERPRISE_ONLY_EDITIONS,
      },
      {
        name: 'Extensions',
        translationKey: 'settings.tabs.extensions',
        icon: Puzzle,
        href: '/msp/settings?tab=extensions',
        availableEditions: ENTERPRISE_ONLY_EDITIONS,
      },
    ]
  },
  {
    title: 'Experimental',
    translationKey: 'settings.sections.experimental',
    items: [
      { name: 'Experimental features', translationKey: 'settings.tabs.experimentalFeatures', icon: FlaskConical, href: '/msp/settings?tab=experimental-features' },
    ]
  },
];

// Inventory navigation sections - used when sidebar is in 'inventory' mode
export const inventoryNavigationSections: NavigationSection[] = [
  {
    title: 'Overview',
    translationKey: 'nav.inventory.sections.overview',
    items: [
      { name: 'Dashboard', translationKey: 'nav.inventoryDashboard', icon: Gauge, href: '/msp/inventory' },
    ]
  },
  {
    title: 'Stock',
    translationKey: 'nav.inventory.sections.stock',
    items: [
      { name: 'Stock', translationKey: 'nav.inventoryStock', icon: Package, href: '/msp/inventory/stock' },
      { name: 'Stock locations', translationKey: 'nav.inventoryLocations', icon: MapPin, href: '/msp/inventory/locations' },
      { name: 'Stock units', translationKey: 'nav.inventoryUnits', icon: Layers3, href: '/msp/inventory/units' },
      { name: 'Transfers', translationKey: 'nav.inventoryTransfers', icon: FileOutput, href: '/msp/inventory/transfers' },
      { name: 'Cycle counts', translationKey: 'nav.inventoryCounts', icon: ListChecks, href: '/msp/inventory/counts' },
      { name: 'Write-offs', translationKey: 'nav.inventoryWriteOffs', icon: FileOutput, href: '/msp/inventory/write-offs' },
    ]
  },
  {
    title: 'Purchasing',
    translationKey: 'nav.inventory.sections.purchasing',
    items: [
      { name: 'Vendors', translationKey: 'nav.inventoryVendors', icon: Handshake, href: '/msp/inventory/vendors' },
      { name: 'Purchase orders', translationKey: 'nav.inventoryPurchaseOrders', icon: Receipt, href: '/msp/inventory/purchase-orders' },
      { name: 'Vendor bills', translationKey: 'nav.inventoryVendorBills', icon: Receipt, href: '/msp/inventory/vendor-bills' },
    ]
  },
  {
    title: 'Sales & fulfillment',
    translationKey: 'nav.inventory.sections.salesFulfillment',
    items: [
      { name: 'Sales orders', translationKey: 'nav.inventorySalesOrders', icon: ReceiptText, href: '/msp/inventory/sales-orders' },
      { name: 'Document layouts', translationKey: 'nav.inventoryDocumentLayouts', icon: LayoutTemplate, href: '/msp/document-templates/sales-order' },
      { name: 'RMA', translationKey: 'nav.inventoryRma', icon: ListTree, href: '/msp/inventory/rma' },
      { name: 'Loaners', translationKey: 'nav.inventoryLoaners', icon: Timer, href: '/msp/inventory/loaners' },
      { name: 'Kits', translationKey: 'nav.inventoryKits', icon: Package, href: '/msp/inventory/kits' },
    ]
  },
  {
    title: 'Analytics',
    translationKey: 'nav.inventory.sections.analytics',
    items: [
      { name: 'Margin', translationKey: 'nav.inventoryMargin', icon: Percent, href: '/msp/inventory/margin' },
      { name: 'Ghost usage', translationKey: 'nav.inventoryGhostUsage', icon: Ghost, href: '/msp/inventory/ghost-usage' },
      { name: 'Inventory value', translationKey: 'nav.inventoryValue', icon: Coins, href: '/msp/inventory/value' },
    ]
  },
];

// Extensions navigation sections - used when sidebar is in 'extensions' mode
export const extensionsNavigationSections: NavigationSection[] = [
  {
    title: '',
    items: [
      {
        name: 'Settings',
        translationKey: 'sidebar.settings',
        icon: Settings,
        href: '/msp/extensions',
        availableEditions: ENTERPRISE_ONLY_EDITIONS,
      },
    ]
  }
];

// Billing navigation sections - used when sidebar is in 'billing' mode
export const billingNavigationSections: NavigationSection[] = [
  {
    title: 'Contracts',
    translationKey: 'nav.billing.sections.contracts',
    items: [
      { name: 'Contract templates', translationKey: 'nav.billing.contractTemplates', icon: LayoutTemplate, href: '/msp/billing?tab=contract-templates' },
      { name: 'Client contracts', translationKey: 'nav.billing.clientContracts', icon: FileSignature, href: '/msp/billing?tab=client-contracts' },
      { name: 'Contract line presets', translationKey: 'nav.billing.contractLinePresets', icon: ListTree, href: '/msp/billing?tab=contract-lines' },
    ]
  },
  {
    title: 'Invoicing',
    translationKey: 'nav.billing.sections.invoicing',
    items: [
      { name: 'Invoicing', translationKey: 'nav.billing.invoicing', icon: Receipt, href: '/msp/billing?tab=invoicing' },
      { name: 'Invoice layouts', translationKey: 'nav.billing.invoiceLayouts', icon: ReceiptText, href: '/msp/billing?tab=invoice-templates' },
      { name: 'Billing cycles', translationKey: 'nav.billing.billingCycles', icon: CalendarClock, href: '/msp/billing?tab=billing-cycles' },
      { name: 'Service periods', translationKey: 'nav.billing.servicePeriods', icon: CalendarClock, href: '/msp/billing?tab=service-periods' },
      { name: 'Credits', translationKey: 'nav.billing.credits', icon: Coins, href: '/msp/billing/credits' },
      {
        name: 'Payments',
        translationKey: 'nav.billing.payments',
        icon: CreditCard,
        href: '/msp/billing?tab=payments',
        requiredAnyPermission: [
          'algapay:manage_connection',
          'algapay:refund',
          'algapay:withdraw',
          'invoice:read',
          'billing:read',
        ],
      },
    ]
  },
  {
    title: 'Quotes',
    translationKey: 'nav.billing.sections.quotes',
    items: [
      { name: 'Quotes', translationKey: 'nav.billing.quotes', icon: FileText, href: '/msp/billing?tab=quotes' },
      { name: 'Quote templates', translationKey: 'nav.billing.quoteBusinessTemplates', icon: FileText, href: '/msp/billing?tab=quote-business-templates' },
      { name: 'Quote layouts', translationKey: 'nav.billing.quoteLayouts', icon: LayoutTemplate, href: '/msp/billing?tab=quote-templates' },
    ]
  },
  {
    title: 'Pricing',
    translationKey: 'nav.billing.sections.pricing',
    items: [
      { name: 'Service types', translationKey: 'nav.billing.serviceTypes', icon: Layers3, href: '/msp/billing?tab=service-types' },
      { name: 'Service categories', translationKey: 'nav.billing.serviceCategories', icon: FolderTree, href: '/msp/billing?tab=service-categories' },
      { name: 'Services', translationKey: 'nav.billing.serviceCatalog', icon: Package, href: '/msp/billing?tab=service-catalog' },
      { name: 'Products', translationKey: 'nav.billing.products', icon: Package, href: '/msp/billing?tab=products' },
      { name: 'Tax', translationKey: 'nav.billing.taxRates', icon: Percent, href: '/msp/billing?tab=tax-rates' },
    ]
  },
  {
    title: 'Tracking & reports',
    translationKey: 'nav.billing.sections.trackingReports',
    items: [
      { name: 'Usage tracking', translationKey: 'nav.billing.usageTracking', icon: Gauge, href: '/msp/billing?tab=usage-tracking' },
      { name: 'Reports', translationKey: 'nav.billing.reports', icon: FileBarChart, href: '/msp/billing?tab=reports' },
      {
        name: 'Accounting exports',
        translationKey: 'nav.billing.accountingExports',
        icon: FileOutput,
        href: '/msp/billing?tab=accounting-exports',
        requiredPermission: 'accounting_integrations:exports_execute',
      },
      {
        name: 'Issue queue',
        translationKey: 'nav.billing.marketplaceIssues',
        icon: AlertTriangle,
        href: '/msp/billing?tab=marketplace-issues',
        availableEditions: ['enterprise'],
        requiredAnyPermission: ['billing:read', 'invoice:read'],
      },
    ]
  }
];

/** Every `requiredPermission` and `requiredAnyPermission` key in the menu tree (plus `extra`), de-duplicated and sorted. */
export function collectRequiredPermissionKeys(
  sections: readonly NavigationSection[],
  extra: readonly string[] = [],
): string[] {
  const keys = new Set<string>(extra);
  const visit = (items: readonly MenuItem[]) => items.forEach((item) => {
    if (item.requiredPermission !== undefined) [item.requiredPermission].flat().forEach((key) => keys.add(key));
    if (item.requiredAnyPermission !== undefined) item.requiredAnyPermission.forEach((key) => keys.add(key));
    if (item.subItems) visit(item.subItems);
  });
  sections.forEach((section) => visit(section.items));
  return [...keys].sort();
}
