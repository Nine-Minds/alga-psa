'use client'

import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import dynamic from 'next/dynamic';
import { useCollapsiblePreference, useFeatureFlag } from '@alga-psa/ui/hooks';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import Spinner from '@alga-psa/ui/components/Spinner';
import CustomTabs, { TabContent } from '@alga-psa/ui/components/CustomTabs';
import { useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import NumberingSettings from '@alga-psa/reference-data/components/settings/NumberingSettings';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import DefaultCurrencySettings from './DefaultCurrencySettings';
import DefaultTimeEntryServiceSettings from './DefaultTimeEntryServiceSettings';
import ZeroDollarInvoiceSettings from './ZeroDollarInvoiceSettings';
import CreditExpirationSettings from './CreditExpirationSettings';
import CreditDrawdownSettings from './CreditDrawdownSettings';
import RenewalAutomationSettings from './RenewalAutomationSettings';
import CostRatesSettings from './CostRatesSettings';
import QuoteSettings from './QuoteSettings';
import DefaultPaymentTermsSettings from './DefaultPaymentTermsSettings';
import { PRICE_BOOK_FEATURE_FLAG } from '../../../lib/catalog/priceBookFlag';
import { MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG } from '../../../lib/catalog/marketplaceFlag';
import { DefaultBillingSettingsProvider } from './DefaultBillingSettingsProvider';

const MarketplacePricingPoliciesPanel = dynamic(
  () =>
    import('@product/billing/entry').then(
      (mod) =>
        (mod as unknown as { MarketplacePricingPoliciesPanel: React.ComponentType })
          .MarketplacePricingPoliciesPanel
    ),
  { ssr: false }
);

// Payment Settings Skeleton Component
const PaymentSettingsSkeleton: React.FC = () => {
  const { t } = useTranslation('msp/billing-settings');

  return (
    <div className="space-y-field">
      {/* Form Fields Skeleton */}
      <div className="flex items-center justify-between">
        <div className="space-y-2">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-4 w-64" />
        </div>
        <Skeleton className="h-6 w-12" />
      </div>
      <div className="flex items-center justify-between">
        <div className="space-y-2">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-4 w-64" />
        </div>
        <Skeleton className="h-6 w-12" />
      </div>
      <div className="space-y-2">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-control w-48" />
      </div>

      {/* Loading Indicator */}
      <div className="flex flex-col items-center justify-center py-4">
        <Spinner size="md" />
        <p className="mt-2 text-muted-foreground">
          {t('payments.loading', { defaultValue: 'Loading payment settings...' })}
        </p>
      </div>
    </div>
  );
};

// Dynamic import for PaymentSettingsConfig using the packages pattern
// The webpack alias @product/billing/entry will resolve to either EE or OSS version
// Note: @product/billing/entry is a webpack alias resolved at build time, not a real package
const PaymentSettingsConfig = dynamic(
  () => (import('@product/billing/entry') as Promise<any>).then((mod) => {
    const PaymentSettingsConfigExport = mod.PaymentSettingsConfig;
    const result = PaymentSettingsConfigExport();

    // EE version: result is a Promise that resolves to the module
    // OSS version: result is JSX directly
    if (result instanceof Promise || (result && typeof result === 'object' && 'then' in result && typeof (result as any).then === 'function')) {
      // EE: unwrap the promise and get the component
      return (result as unknown as Promise<any>).then(componentModule => ({
        default: componentModule.default || componentModule.PaymentSettingsConfig || componentModule
      }));
    } else {
      // OSS: result is JSX, wrap it in a component function
      return Promise.resolve({ default: () => result });
    }
  }),
  {
    loading: () => <PaymentSettingsSkeleton />,
    ssr: false,
  }
);

const DEFAULT_BILLING_SECTION = 'general';
const BASE_BILLING_SECTION_IDS: readonly string[] = ['general', 'cost-rates', 'numbering', 'payments'];

// Numbering cards start collapsed (and remember the user's choice) so the
// Numbering tab reads as a compact list of document types.
const CollapsibleNumberingCard: React.FC<{
  id: string;
  preferenceKey: string;
  title: string;
  description: string;
  children: React.ReactNode;
}> = ({ id, preferenceKey, title, description, children }) => {
  const { isCollapsed, setIsCollapsed } = useCollapsiblePreference(preferenceKey, true);
  return (
    <SettingsSection
      title={title}
      description={description}
      collapse={{ id, collapsed: isCollapsed, onToggle: () => setIsCollapsed((prev) => !prev) }}
    >
      {children}
    </SettingsSection>
  );
};

interface BillingSettingsProps {
  /**
   * The Price books tab content. The tab lives in the app (it drives the AMP
   * import machinery, which a package cannot import); it is shown only when the
   * `catalog-price-books` flag is on.
   */
  priceBooksTab?: React.ReactNode;
}

const BillingSettings: React.FC<BillingSettingsProps> = ({ priceBooksTab }) => {
  const { t } = useTranslation('msp/billing-settings');
  const priceBooksFlag = useFeatureFlag(PRICE_BOOK_FEATURE_FLAG);
  const marketplaceSubscriptionsFlag = useFeatureFlag(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { defaultValue: false });
  const marketplaceSubscriptionsEnabled =
    typeof marketplaceSubscriptionsFlag === 'boolean'
      ? marketplaceSubscriptionsFlag
      : !marketplaceSubscriptionsFlag?.loading && !marketplaceSubscriptionsFlag?.error && Boolean(marketplaceSubscriptionsFlag?.enabled);
  const priceBooksEnabled =
    Boolean(priceBooksTab) &&
    ((typeof priceBooksFlag === 'boolean' ? priceBooksFlag : Boolean(priceBooksFlag?.enabled)) ||
      marketplaceSubscriptionsEnabled);
  const searchParams = useSearchParams();
  const sectionParam = searchParams?.get('section');

  const enabledSectionIds = React.useMemo(
    () => [
      ...BASE_BILLING_SECTION_IDS,
      ...(priceBooksEnabled ? ['price-books'] : []),
      ...(marketplaceSubscriptionsEnabled ? ['pricing-policies'] : []),
    ],
    [priceBooksEnabled, marketplaceSubscriptionsEnabled]
  );

  // Determine initial active tab based on URL parameter and currently enabled flags
  const [activeTab, setActiveTab] = useState<string>(() => {
    const requestedTab = sectionParam?.toLowerCase();
    return requestedTab && enabledSectionIds.includes(requestedTab)
      ? requestedTab
      : DEFAULT_BILLING_SECTION;
  });

  // Follow the URL when it changes (back/forward, deep links) or when flag state
  // enables/disables a section. A click sets the tab first and the router reports
  // the new URL later, so this must not run on tab changes.
  useEffect(() => {
    const requestedTab = sectionParam?.toLowerCase();
    const targetTab = requestedTab && enabledSectionIds.includes(requestedTab)
      ? requestedTab
      : DEFAULT_BILLING_SECTION;
    setActiveTab((currentTab) => (currentTab === targetTab ? currentTab : targetTab));
  }, [sectionParam, enabledSectionIds]);

  const updateURL = (tabId: string) => {
    // Build new URL with tab and section parameters
    const currentSearchParams = new URLSearchParams(window.location.search);

    if (tabId !== DEFAULT_BILLING_SECTION) {
      currentSearchParams.set('section', tabId);
    } else {
      currentSearchParams.delete('section');
    }

    // Keep existing tab parameter
    const query = currentSearchParams.toString();
    const newUrl = query
      ? `${window.location.pathname}?${query}`
      : window.location.pathname;

    window.history.pushState({}, '', newUrl);
  };

  const tabContent: TabContent[] = [
    {
      id: 'general',
      label: t('tabs.general', { defaultValue: 'General' }),
      content: (
        // Every card below reads the same tenant billing settings row; the
        // provider reads it once for the tab instead of eight times over.
        <DefaultBillingSettingsProvider>
        <SettingsSections>
          <SettingsSection
            title={t('general.currency.title', { defaultValue: 'Default currency' })}
            description={t('general.currency.description', { defaultValue: 'Set the default currency for new products, services, contracts, and quotes. This can be overridden per client in their billing configuration.' })}
          >
            <DefaultCurrencySettings />
          </SettingsSection>

          <SettingsSection
            title={t('general.paymentTerms.title', { defaultValue: 'Default payment terms' })}
            description={t('general.paymentTerms.description', { defaultValue: 'Set the payment terms new invoices use when neither the client nor its billing profile sets any.' })}
          >
            {/* LEVERAGE: pattern tenant-settings-card — self-loading, independently-saving settings section (QuoteSettings, DefaultPaymentTermsSettings); a shared card/section hook would remove the load/save/toast boilerplate. */}
            <DefaultPaymentTermsSettings />
          </SettingsSection>

          <SettingsSection
            title={t('general.timeEntryService.title', { defaultValue: 'Default time-entry service' })}
            description={t('general.timeEntryService.description', { defaultValue: 'Fallback service used for new ticket time entries. Per-client defaults take precedence.' })}
          >
            <DefaultTimeEntryServiceSettings />
          </SettingsSection>

          <SettingsSection
            title={t('general.quotes.title', { defaultValue: 'Quotes' })}
            description={t('general.quotes.description', { defaultValue: 'Set the default validity period for new quotes.' })}
          >
            <QuoteSettings />
          </SettingsSection>

          <SettingsSection
            title={t('general.zeroDollar.title', { defaultValue: 'Zero-dollar invoices' })}
            description={t('general.zeroDollar.description', { defaultValue: 'Control how invoices with no charges are handled.' })}
          >
            <ZeroDollarInvoiceSettings />
          </SettingsSection>

          <SettingsSection
            title={t('general.creditExpiration.title', { defaultValue: 'Credit expiration' })}
            description={t('general.creditExpiration.description', { defaultValue: 'Configure when and how client credits expire.' })}
          >
            <CreditExpirationSettings />
          </SettingsSection>

          <SettingsSection
            title={t('general.creditDrawdown.title', { defaultValue: 'Credit draw-down' })}
            description={t('general.creditDrawdown.description', { defaultValue: 'Control when client credits are applied to invoices and how they are consumed.' })}
          >
            <CreditDrawdownSettings />
          </SettingsSection>

          <SettingsSection
            title={t('general.renewal.title', { defaultValue: 'Renewal automation' })}
            description={t('general.renewal.description', { defaultValue: 'Configure default behavior when contracts reach their renewal date.' })}
          >
            <RenewalAutomationSettings />
          </SettingsSection>
        </SettingsSections>
        </DefaultBillingSettingsProvider>
      ),
    },
    {
      id: 'cost-rates',
      label: t('tabs.costRates', { defaultValue: 'Cost rates' }),
      content: (
        <Card>
          <CardHeader>
            <CardTitle>{t('costRates.title', { defaultValue: 'Cost rates' })}</CardTitle>
            <CardDescription>
              {t('costRates.description', {
                defaultValue: 'Manage fully burdened internal labor cost rates used by profitability reporting.'
              })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <CostRatesSettings />
          </CardContent>
        </Card>
      ),
    },
    {
      id: 'numbering',
      label: t('tabs.numbering', { defaultValue: 'Numbering' }),
      content: (
        <SettingsSections>
          <CollapsibleNumberingCard
            id="billing-numbering-invoice"
            preferenceKey="billing_numbering_invoice_collapsed"
            title={t('general.invoiceNumbering.title', { defaultValue: 'Invoice numbering' })}
            description={t('general.invoiceNumbering.description', { defaultValue: 'Customize how invoice numbers are generated and displayed.' })}
          >
            <NumberingSettings entityType="INVOICE" />
          </CollapsibleNumberingCard>

          <CollapsibleNumberingCard
            id="billing-numbering-credit-note"
            preferenceKey="billing_numbering_credit_note_collapsed"
            title={t('general.creditNoteNumbering.title', { defaultValue: 'Credit note numbering' })}
            description={t('general.creditNoteNumbering.description', { defaultValue: 'Customize how credit note numbers are generated and displayed.' })}
          >
            <NumberingSettings entityType="CREDIT_NOTE" />
          </CollapsibleNumberingCard>

          <CollapsibleNumberingCard
            id="billing-numbering-quote"
            preferenceKey="billing_numbering_quote_collapsed"
            title={t('quoting.quoteNumbering.title', { defaultValue: 'Quote numbering' })}
            description={t('quoting.quoteNumbering.description', { defaultValue: 'Customize how quote numbers are generated and displayed.' })}
          >
            <NumberingSettings entityType="QUOTE" />
          </CollapsibleNumberingCard>

          <CollapsibleNumberingCard
            id="billing-numbering-sales-order"
            preferenceKey="billing_numbering_sales_order_collapsed"
            title={t('quoting.salesOrderNumbering.title', { defaultValue: 'Sales order numbering' })}
            description={t('quoting.salesOrderNumbering.description', { defaultValue: 'Customize how sales order numbers are generated and displayed.' })}
          >
            <NumberingSettings entityType="SALES_ORDER" />
          </CollapsibleNumberingCard>
        </SettingsSections>
      ),
    },
    {
      id: 'payments',
      label: t('tabs.payments', { defaultValue: 'Payments' }),
      content: (
        <SettingsSection
          title={t('payments.title', { defaultValue: 'Payment settings' })}
          description={t('payments.description', { defaultValue: 'Configure how payment links work with your invoices.' })}
        >
          <PaymentSettingsConfig />
        </SettingsSection>
      ),
    },
    ...(priceBooksEnabled
      ? [{
          id: 'price-books',
          label: t('tabs.priceBooks', { defaultValue: 'Price books' }),
          content: priceBooksTab,
        }]
      : []),
    ...(marketplaceSubscriptionsEnabled
      ? [{
          id: 'pricing-policies',
          label: t('tabs.pricingPolicies', { defaultValue: 'Pricing policies' }),
          content: <MarketplacePricingPoliciesPanel />,
        }]
      : []),
  ];
  useTabCrumb(tabContent.find((tab) => tab.id === activeTab)?.label);

  return (
    <CustomTabs
      tabs={tabContent}
      defaultTab={activeTab}
      orientation="horizontal"
      onTabChange={(tabId) => {
        setActiveTab(tabId);
        updateURL(tabId);
      }}
    />
  );
};

export default BillingSettings;
