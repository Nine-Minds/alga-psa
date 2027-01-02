// BillingDashboard.tsx
'use client'
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { useRouter, useSearchParams } from 'next/navigation';
import { IClient, IService } from '@alga-psa/types';
import { IDocument } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';

// Import all the components
import ContractLinesOverview from './contract-lines/ContractLinesOverview';
import InvoiceTemplates from './InvoiceTemplates';
import InvoiceTemplateEditor from './InvoiceTemplateEditor';
import BillingCycles from './BillingCycles';
import RecurringServicePeriodsTab from './RecurringServicePeriodsTab';
import UsageTracking from './UsageTracking';
import TemplatesTab from './contracts/TemplatesTab';
import ClientContractsTab from './contracts/ClientContractsTab';
import { ContractCadenceFrequencyAuditPanel } from './contracts/ContractCadenceFrequencyAuditPanel';
import ContractDetailSwitcher from './contracts/ContractDetailSwitcher';
import { ContractLinePresetTypeRouter } from './contract-lines/ContractLinePresetTypeRouter';
import BackNav from '@alga-psa/ui/components/BackNav';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { PageHeaderActionsOutlet, PageHeaderActionsScope } from '@alga-psa/ui/components/PageHeaderActions';
import ContractReports from './reports/ContractReports';
import { isBillingRecordOpen } from './openBillingRecord';
import { billingTabDefinitions, BillingTabValue, isTabOutsideBillingAreas } from './billingTabsConfig';
import InvoicingHub from './InvoicingHub';
import ServiceCatalogManager from '../settings/billing/ServiceCatalogManager';
import ProductsManager from '../settings/billing/ProductsManager';
import ServiceTypeSettings from '../settings/billing/ServiceTypeSettings';
import ServiceCategoriesSettings from '../settings/billing/ServiceCategoriesSettings';
import { TaxSourceSettings } from '../settings/tax/TaxSourceSettings';
import { DefaultTaxRateSettings } from '../settings/tax/DefaultTaxRateSettings';
import { CatalogTaxRateBackfill } from '../settings/tax/CatalogTaxRateBackfill';
import { TaxRegionsAndRates } from '../settings/tax/TaxRegionsAndRates';
import TaxDelegationBanner from '../tax/TaxDelegationBanner';
import AccountingExportsTab, { AccountingExportsAccessDenied } from './accounting/AccountingExportsTab';
import AlgaPayPaymentsTab, { AlgaPayAccessDenied } from './payments/AlgaPayPaymentsTab';
import { useAlgaPayPermission } from './payments/useAlgaPayPermission';
import { useMarketplaceBillingPermission } from './useMarketplaceBillingPermission';
import { useBillingAreaAccess } from './useBillingAreaAccess';
import { isEnterprise } from '@alga-psa/core';
import QuotesTab from './quotes/QuotesTab';
import QuoteDocumentTemplatesPage from './quotes/QuoteDocumentTemplatesPage';
import QuoteTemplatesList from './quotes/QuoteTemplatesList';
import { SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useAccountingCapabilities } from '@alga-psa/auth/hooks/useAccountingCapabilities';
import { canonicalizeRecurringServicePeriodScheduleKey } from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';

const BILLING_TAB_AREAS = [
  ...new Set(billingTabDefinitions.flatMap((tab) => (tab.billingArea ? [tab.billingArea] : []))),
];

interface BillingDashboardProps {
  initialServices: IService[];
  /** Documents fetched server-side when viewing contract documents tab */
  contractDocuments?: IDocument[] | null;
  /** Current user ID fetched server-side */
  currentUserId?: string | null;
  /** Snapshot of query params used for the initial server render (prevents hydration mismatch). */
  initialQuery?: Record<string, string | undefined>;
  /** Optional injected UI for client quick view. */
  renderClientDetails?: (args: { id: string; client: IClient }) => React.ReactNode;
  /** Optional injected EE UI for the Marketplace Billing Issue Queue tab. */
  marketplaceIssuesSlot?: React.ReactNode;
}

const BillingDashboard: React.FC<BillingDashboardProps> = ({
  initialServices,
  contractDocuments,
  currentUserId,
  initialQuery,
  renderClientDetails,
  marketplaceIssuesSlot,
}) => {
  const { t } = useTranslation('msp/billing');
  const router = useRouter();
  const liveSearchParams = useSearchParams();
  const [isHydrated, setIsHydrated] = useState(false);
  const [error] = useState<string | null>(null);
  const accountingCapabilities = useAccountingCapabilities();
  const algaPayFlag = useFeatureFlag('alga-pay', { defaultValue: false });
  const algaPayEnabled =
    typeof algaPayFlag === 'boolean' ? algaPayFlag : algaPayFlag?.enabled ?? false;
  const algaPayPermission = useAlgaPayPermission(algaPayEnabled);
  const marketplaceFlag = useFeatureFlag('marketplace-core', { defaultValue: false });
  const marketplaceCoreEnabled =
    typeof marketplaceFlag === 'boolean'
      ? marketplaceFlag
      : Boolean(marketplaceFlag && !marketplaceFlag.loading && marketplaceFlag.enabled);
  const isEnterpriseEdition =
    (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'community' ||
    (process.env.EDITION ?? '').toLowerCase() === 'community'
      ? false
      : isEnterprise ||
        (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise' ||
        (process.env.EDITION ?? '').toLowerCase() === 'enterprise' ||
        (process.env.EDITION ?? '').toLowerCase() === 'ee';
  const marketplaceIssuesEnabled = isEnterpriseEdition && marketplaceCoreEnabled;
  const marketplacePermission = useMarketplaceBillingPermission(marketplaceIssuesEnabled);
  // Policy bundles are an EE feature, so only EE can narrow billing to named areas.
  const billingAreaAccess = useBillingAreaAccess(isEnterpriseEdition, BILLING_TAB_AREAS);

  // The tax hub's sibling components each fetch their own copy of tax state.
  // This revision counter is the shared invalidation channel: a component that
  // mutates the tax source settings bumps it, and the siblings that read those
  // settings refetch when their prop changes.
  const [taxSettingsRevision, setTaxSettingsRevision] = useState(0);
  const invalidateTaxSettings = useCallback(() => {
    setTaxSettingsRevision((revision) => revision + 1);
  }, []);

  const tabDefinitions = useMemo(() => {
    return billingTabDefinitions
      .filter((tab) => {
        if (tab.value === 'payments') {
          return algaPayEnabled && algaPayPermission.canViewPayments;
        }
        if (tab.value === 'marketplace-issues') {
          return marketplaceIssuesEnabled && marketplacePermission.canView;
        }
        if (tab.requiredPermission) {
          return accountingCapabilities.exportsExecute;
        }
        return !isTabOutsideBillingAreas(tab, billingAreaAccess);
      })
      .map((tab) => ({
        ...tab,
        label: t(tab.labelKey, { defaultValue: tab.label }),
      }));
  }, [
    accountingCapabilities.exportsExecute,
    algaPayEnabled,
    algaPayPermission.canViewPayments,
    billingAreaAccess,
    marketplaceIssuesEnabled,
    marketplacePermission.canView,
    t,
  ]);

  const initialSearchParams = useMemo(() => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(initialQuery ?? {})) {
      if (typeof value === 'string' && value.length > 0) {
        params.set(key, value);
      }
    }
    return params;
  }, [initialQuery]);

  const searchParams = isHydrated ? liveSearchParams : initialSearchParams;

  useEffect(() => {
    setIsHydrated(true);
  }, []);

  const handleTabChange = (value: string) => {
    const tabValue = value as BillingTabValue;
    const params = new URLSearchParams();
    params.set('tab', tabValue);

    if (value === 'invoicing') {
      // When switching TO invoicing, use sessionStorage or default
      const savedSubtab = typeof window !== 'undefined' ? sessionStorage.getItem('invoicing-subtab') : null;
      const subtab = savedSubtab || 'generate';
      params.set('subtab', subtab);
    } else {
      // When switching AWAY from invoicing, save the current subtab to sessionStorage
      const currentTab = searchParams?.get('tab');
      const currentSubtab = searchParams?.get('subtab');
      if (currentSubtab && typeof window !== 'undefined' && currentTab === 'invoicing') {
        sessionStorage.setItem('invoicing-subtab', currentSubtab);
      }
    }

    router.push(`/msp/billing?${params.toString()}`);
  };

  // Get current tab from URL or default to overview.
  // Preserve compatibility with old consolidated contracts URLs so they do not fall through to Quotes.
  const requestedTabParam = searchParams?.get('tab');
  const requestedTab = requestedTabParam === 'contracts'
    ? (searchParams?.get('subtab') === 'templates' ? 'contract-templates' : 'client-contracts')
    : (requestedTabParam as BillingTabValue | null);
  const availableValues = tabDefinitions.map((tab) => tab.value);
  const currentTab = availableValues.includes(requestedTab as BillingTabValue)
    ? (requestedTab as BillingTabValue)
    : tabDefinitions[0]?.value ?? 'client-contracts';
  const accountingExportsBlocked = requestedTab === 'accounting-exports'
    && accountingCapabilities.loaded
    && !accountingCapabilities.exportsExecute;
  const accountingExportsCapabilityLoading = requestedTab === 'accounting-exports'
    && !accountingCapabilities.loaded;
  const paymentsPermissionLoading = requestedTab === 'payments'
    && algaPayEnabled
    && !algaPayPermission.loaded;
  const paymentsBlocked = requestedTab === 'payments'
    && algaPayEnabled
    && algaPayPermission.loaded
    && !algaPayPermission.canViewPayments;
  const marketplacePermissionLoading = requestedTab === 'marketplace-issues'
    && marketplaceIssuesEnabled
    && !marketplacePermission.loaded;
  const marketplaceIssuesBlocked = requestedTab === 'marketplace-issues'
    && marketplaceIssuesEnabled
    && marketplacePermission.loaded
    && !marketplacePermission.canView;
  const requestedTabDefinition = billingTabDefinitions.find((tab) => tab.value === requestedTab);
  const billingAreaBlocked = requestedTabDefinition !== undefined
    && isTabOutsideBillingAreas(requestedTabDefinition, billingAreaAccess);
  // The tab the reader asked for names the page, also while its access is checked or refused.
  const showsRequestedTab = accountingExportsBlocked || accountingExportsCapabilityLoading
    || paymentsBlocked || paymentsPermissionLoading
    || marketplaceIssuesBlocked || marketplacePermissionLoading
    || billingAreaBlocked;
  const headingTab = billingTabDefinitions.find((tab) => tab.value === (showsRequestedTab ? requestedTab : currentTab));

  return (
    <PageHeaderActionsScope>
      <ListPage edge="shell">
        {!isBillingRecordOpen(currentTab, searchParams) && (
          <ListPageHeading
            title={headingTab
              ? t(headingTab.labelKey, { defaultValue: headingTab.label })
              : t('dashboard.title', { defaultValue: 'Billing' })}
            actions={<PageHeaderActionsOutlet />}
          />
        )}

        {error && (
          <Alert variant="destructive" className="mb-block">
            <AlertDescription>
              <strong className="font-bold">
                {t('dashboard.errorPrefix', { defaultValue: 'Error:' })}{' '}
              </strong>
              <span className="block sm:inline">{error}</span>
            </AlertDescription>
          </Alert>
        )}
        {accountingExportsCapabilityLoading || paymentsPermissionLoading || marketplacePermissionLoading ? (
          <div className="text-sm text-muted-foreground" role="status">
            {t('accountingExports.states.checkingAccess', { defaultValue: 'Checking access...' })}
          </div>
        ) : accountingExportsBlocked ? (
          <AccountingExportsAccessDenied />
        ) : paymentsBlocked ? (
          <AlgaPayAccessDenied />
        ) : marketplaceIssuesBlocked ? (
          <Alert variant="destructive" id="marketplace-issues-access-denied">
            <AlertDescription>
              {t('marketplaceIssues.accessDeniedDescription', {
                defaultValue: 'You do not have permission to view the Marketplace billing issue queue.',
              })}
            </AlertDescription>
          </Alert>
        ) : billingAreaBlocked ? (
          <Alert variant="destructive" id="billing-area-access-denied">
            <AlertDescription>
              {t('dashboard.billingAreaAccessDenied', {
                defaultValue: 'Your billing access does not include this page.',
              })}
            </AlertDescription>
          </Alert>
        ) : (
          <Tabs.Root
            value={currentTab}
            onValueChange={handleTabChange}
            className="w-full"
          >
          <Tabs.Content value="contract-templates">
            {searchParams?.has('contractId') ? (
              <ContractDetailSwitcher renderClientDetails={renderClientDetails} />
            ) : (
              <TemplatesTab />
            )}
          </Tabs.Content>

          <Tabs.Content value="client-contracts">
            {searchParams?.has('contractId') || searchParams?.has('clientContractId') ? (
              <ContractDetailSwitcher
                contractDocuments={contractDocuments}
                currentUserId={currentUserId}
                renderClientDetails={renderClientDetails}
              />
            ) : (
              <>
                <ContractCadenceFrequencyAuditPanel />
                <ClientContractsTab />
              </>
            )}
          </Tabs.Content>

          <Tabs.Content value="accounting-exports">
            <AccountingExportsTab />
          </Tabs.Content>

          <Tabs.Content value="quotes">
            <QuotesTab />
          </Tabs.Content>

          <Tabs.Content value="quote-templates">
            <QuoteDocumentTemplatesPage />
          </Tabs.Content>

          <Tabs.Content value="quote-business-templates">
            <QuoteTemplatesList
              onEdit={(id) => router.push(`/msp/billing?tab=quotes&quoteId=${id}&mode=edit`)}
              onCreateFromTemplate={(id) => router.push(`/msp/billing?tab=quotes&quoteId=new&sourceTemplateId=${id}`)}
              onNewTemplate={() => router.push('/msp/billing?tab=quotes&quoteId=new&isTemplate=true')}
            />
          </Tabs.Content>

          <Tabs.Content value="reports">
            <ContractReports />
          </Tabs.Content>

          <Tabs.Content value="invoicing">
            <InvoicingHub initialServices={initialServices} />
          </Tabs.Content>

          <Tabs.Content value="invoice-templates">
            {searchParams?.has('templateId') ? (
              <InvoiceTemplateEditor templateId={searchParams.get('templateId') === 'new' ? null : searchParams.get('templateId')} />
            ) : (
              <InvoiceTemplates />
            )}
          </Tabs.Content>

          {algaPayEnabled && algaPayPermission.canViewPayments && (
            <Tabs.Content value="payments">
              <AlgaPayPaymentsTab
                canManageConnection={algaPayPermission.canManageConnection}
                canRefund={algaPayPermission.canRefund}
                canWithdraw={algaPayPermission.canWithdraw}
                canResolveDiscrepancy={algaPayPermission.canResolveDiscrepancy}
              />
            </Tabs.Content>
          )}

          <Tabs.Content value="tax-rates">
            <SettingsSections>
              <TaxDelegationBanner
                settingsRevision={taxSettingsRevision}
                onSettingsChanged={invalidateTaxSettings}
              />
              <TaxSourceSettings
                settingsRevision={taxSettingsRevision}
                onSettingsChanged={invalidateTaxSettings}
              />
              <DefaultTaxRateSettings
                settingsRevision={taxSettingsRevision}
                onSettingsChanged={invalidateTaxSettings}
              />
              <CatalogTaxRateBackfill />
              <TaxRegionsAndRates />
            </SettingsSections>
          </Tabs.Content>

          <Tabs.Content value="contract-lines">
            {searchParams?.get('presetId') ? (
              <ContractLinePresetTypeRouter
                presetId={searchParams.get('presetId')!}
                back={<BackNav href="/msp/billing?tab=contract-lines" backTo="contractLinePresets" />}
              />
            ) : (
              <ContractLinesOverview />
            )}
          </Tabs.Content>
          <Tabs.Content value="billing-cycles">
            <BillingCycles />
          </Tabs.Content>

          <Tabs.Content value="service-periods">
            <RecurringServicePeriodsTab
              initialScheduleKey={(() => {
                const scheduleKey = searchParams?.get('scheduleKey');
                // Bookmarked pre-alga0002072 deep links carry a 6-segment key.
                return scheduleKey ? canonicalizeRecurringServicePeriodScheduleKey(scheduleKey) : undefined;
              })()}
            />
          </Tabs.Content>

          <Tabs.Content value="usage-tracking">
            <UsageTracking
              initialServices={initialServices}
              initialClientId={searchParams?.get('clientId') ?? null}
              initialServiceId={searchParams?.get('serviceId') ?? null}
              initialContractLineId={searchParams?.get('contractLineId') ?? null}
              initialConfigId={searchParams?.get('configId') ?? null}
              returnToPreview={searchParams?.get('returnToPreview') === '1'}
              initialPeriodStart={searchParams?.get('periodStart') ?? null}
              initialPeriodEnd={searchParams?.get('periodEnd') ?? null}
            />
          </Tabs.Content>

          <Tabs.Content value="service-types">
            <ServiceTypeSettings />
          </Tabs.Content>

          <Tabs.Content value="service-categories">
            <ServiceCategoriesSettings />
          </Tabs.Content>

          <Tabs.Content value="service-catalog">
            <ServiceCatalogManager />
          </Tabs.Content>

          <Tabs.Content value="products">
            <ProductsManager />
          </Tabs.Content>

          {marketplaceIssuesEnabled && marketplacePermission.canView && marketplaceIssuesSlot && (
            <Tabs.Content value="marketplace-issues">
              {marketplaceIssuesSlot}
            </Tabs.Content>
          )}

          </Tabs.Root>
        )}
      </ListPage>
    </PageHeaderActionsScope>
  );
};

export default BillingDashboard;
