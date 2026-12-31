import {
  FileText,
  FilePlus,
  FileMinus,
  FileOutput,
  CreditCard,
  Percent,
  Layers3,
  FolderTree,
  Calendar,
  Gauge,
  BarChart3,
  Package,
  AlertTriangle
} from 'lucide-react';
import type { BillingArea } from '@alga-psa/authorization/bundles/catalog';

export interface BillingTabDefinition {
  value: BillingTabValue;
  label: string;
  labelKey: string;
  href: string;
  icon: React.ElementType;
  requiredPermission?: string;
  requiredAnyPermission?: readonly string[];
  /** The billing area whose `billing_areas` bundle rule admits this tab to a narrowed user. */
  billingArea?: BillingArea;
}

/**
 * Whether a narrowed user's billing areas leave `tab` out. Tabs with their own access gate (payments, the
 * Marketplace issue queue, accounting exports) are not governed by billing areas.
 */
export function isTabOutsideBillingAreas(
  tab: BillingTabDefinition,
  access: { narrowed: boolean; permittedAreas: readonly BillingArea[] }
): boolean {
  if (!access.narrowed) return false;
  if (tab.value === 'payments' || tab.value === 'marketplace-issues' || tab.requiredPermission) return false;
  return !tab.billingArea || !access.permittedAreas.includes(tab.billingArea);
}

export type BillingTabValue =
  | 'contract-templates'
  | 'client-contracts'
  | 'quotes'
  | 'quote-templates'
  | 'quote-business-templates'
  | 'accounting-exports'
  | 'contract-lines'
  | 'invoicing'
  | 'invoice-templates'
  | 'payments'
  | 'billing-cycles'
  | 'service-periods'
  | 'products'
  | 'service-types'
  | 'service-categories'
  | 'service-catalog'
  | 'tax-rates'
  | 'usage-tracking'
  | 'reports'
  | 'marketplace-issues';

export const billingTabDefinitions: BillingTabDefinition[] = [
  {
    value: 'quotes',
    label: 'Quotes',
    labelKey: 'dashboard.tabs.quotes',
    href: '/msp/billing?tab=quotes',
    icon: FileText
  },
  {
    value: 'quote-templates',
    label: 'Quote layouts',
    labelKey: 'dashboard.tabs.quoteLayouts',
    href: '/msp/billing?tab=quote-templates',
    icon: FileMinus
  },
  {
    value: 'quote-business-templates',
    label: 'Quote templates',
    labelKey: 'dashboard.tabs.quoteTemplates',
    href: '/msp/billing?tab=quote-business-templates',
    icon: FileText
  },
  {
    value: 'client-contracts',
    label: 'Client contracts',
    labelKey: 'dashboard.tabs.clientContracts',
    href: '/msp/billing?tab=client-contracts',
    icon: FileText,
    billingArea: 'contracts'
  },
  {
    value: 'accounting-exports',
    label: 'Accounting exports',
    labelKey: 'dashboard.tabs.accountingExports',
    href: '/msp/billing?tab=accounting-exports',
    icon: FileOutput,
    requiredPermission: 'accounting_integrations:exports_execute'
  },
  {
    value: 'contract-templates',
    label: 'Contract templates',
    labelKey: 'dashboard.tabs.contractTemplates',
    href: '/msp/billing?tab=contract-templates',
    icon: FileText,
    billingArea: 'contracts'
  },
  {
    value: 'invoicing',
    label: 'Invoicing',
    labelKey: 'dashboard.tabs.invoicing',
    href: '/msp/billing?tab=invoicing',
    icon: FilePlus
  },
  {
    value: 'invoice-templates',
    label: 'Invoice layouts',
    labelKey: 'dashboard.tabs.invoiceLayouts',
    href: '/msp/billing?tab=invoice-templates',
    icon: FileMinus
  },
  {
    value: 'payments',
    label: 'Payments',
    labelKey: 'dashboard.tabs.payments',
    href: '/msp/billing?tab=payments',
    icon: CreditCard,
    requiredAnyPermission: [
      'algapay:manage_connection',
      'algapay:refund',
      'algapay:withdraw',
      'invoice:read',
      'billing:read',
    ]
  },
  {
    value: 'tax-rates',
    label: 'Tax',
    labelKey: 'dashboard.tabs.taxRates',
    href: '/msp/billing?tab=tax-rates',
    icon: Percent
  },
  {
    value: 'contract-lines',
    label: 'Contract line presets',
    labelKey: 'dashboard.tabs.contractLinePresets',
    href: '/msp/billing?tab=contract-lines',
    icon: Layers3,
    billingArea: 'contracts'
  },
  {
    value: 'billing-cycles',
    label: 'Billing cycles',
    labelKey: 'dashboard.tabs.billingCycles',
    href: '/msp/billing?tab=billing-cycles',
    icon: Calendar
  },
  {
    value: 'service-periods',
    label: 'Service periods',
    labelKey: 'dashboard.tabs.servicePeriods',
    href: '/msp/billing?tab=service-periods',
    icon: Calendar
  },
  {
    value: 'usage-tracking',
    label: 'Usage tracking',
    labelKey: 'dashboard.tabs.usageTracking',
    href: '/msp/billing?tab=usage-tracking',
    icon: Gauge
  },
  {
    value: 'reports',
    label: 'Reports',
    labelKey: 'dashboard.tabs.reports',
    href: '/msp/billing?tab=reports',
    icon: BarChart3
  },
  {
    value: 'service-types',
    label: 'Service types',
    labelKey: 'dashboard.tabs.serviceTypes',
    href: '/msp/billing?tab=service-types',
    icon: Layers3,
    billingArea: 'pricing'
  },
  {
    value: 'service-categories',
    label: 'Service categories',
    labelKey: 'dashboard.tabs.serviceCategories',
    href: '/msp/billing?tab=service-categories',
    icon: FolderTree,
    billingArea: 'pricing'
  },
  {
    value: 'service-catalog',
    label: 'Services',
    labelKey: 'dashboard.tabs.serviceCatalog',
    href: '/msp/billing?tab=service-catalog',
    icon: Package,
    billingArea: 'pricing'
  },
  {
    value: 'products',
    label: 'Products',
    labelKey: 'dashboard.tabs.products',
    href: '/msp/billing?tab=products',
    icon: Package,
    billingArea: 'pricing'
  },
  {
    value: 'marketplace-issues',
    label: 'Issue queue',
    labelKey: 'dashboard.tabs.marketplaceIssues',
    href: '/msp/billing?tab=marketplace-issues',
    icon: AlertTriangle,
    requiredAnyPermission: ['billing:read', 'invoice:read']
  }
];
