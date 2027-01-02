'use client'

import React, { useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { CustomTabs } from '@alga-psa/ui/components/CustomTabs';
import { useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Coins, FileText, Receipt } from 'lucide-react';
import type { IService } from '@alga-psa/types';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import GenerateTab, { type InvoiceType } from './invoicing/GenerateTab';
import DraftsTab from './invoicing/DraftsTab';
import FinalizedTab from './invoicing/FinalizedTab';
import ProjectBillingReviewTab from './invoicing/ProjectBillingReviewTab';
import { getReadyEntryCount } from '@alga-psa/billing/actions/projectBillingScheduleActions';
import { useTranslation } from 'react-i18next';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { ListPage } from '@alga-psa/ui/components/ListToolbar';
import { Badge } from '@alga-psa/ui/components/Badge';

interface InvoicingHubProps {
  initialServices: IService[];
}

type InvoicingSubTab = 'generate' | 'drafts' | 'finalized' | 'project-billing';

const INVOICING_SUBTABS: readonly InvoicingSubTab[] = ['generate', 'drafts', 'finalized', 'project-billing'];

const InvoicingHub: React.FC<InvoicingHubProps> = ({ initialServices }) => {
  const { t } = useTranslation('msp/invoicing');
  const router = useRouter();
  const searchParams = useSearchParams();
  const { enabled: billingEnabled } = useFeatureFlag('billing-enabled');

  // Get active sub-tab from URL or default to 'generate'
  const requestedSubtab = searchParams?.get('subtab');
  const activeSubTab = requestedSubtab && INVOICING_SUBTABS.includes(requestedSubtab as InvoicingSubTab)
    ? (requestedSubtab as InvoicingSubTab)
    : 'generate';
  const sourceSalesOrderId = searchParams?.get('salesOrderId') ?? searchParams?.get('soId');

  // Trigger for refreshing data across tabs
  const [refreshTrigger, setRefreshTrigger] = useState(0);

  // Count of ready project-billing entries awaiting review, shown as a pill on the tab.
  const [readyProjectBillingCount, setReadyProjectBillingCount] = useState(0);

  // Invoice type lives here (not in GenerateTab) so the selector can ride inline
  // on the tab-bar row — data-first chrome, matching the invoicing mockup.
  const [invoiceType, setInvoiceType] = useState<InvoiceType>(sourceSalesOrderId ? 'manual' : 'automatic');

  useEffect(() => {
    if (activeSubTab === 'generate' && sourceSalesOrderId) {
      setInvoiceType('manual');
    }
  }, [activeSubTab, sourceSalesOrderId]);

  // Keep the ready-count pill fresh: on mount and whenever a tab action bumps the
  // refresh trigger (e.g. approving/holding an entry in the Project Billing tab).
  useEffect(() => {
    let active = true;
    getReadyEntryCount()
      .then((count) => {
        if (!active) return;
        setReadyProjectBillingCount(
          isActionMessageError(count) || isActionPermissionError(count) ? 0 : count,
        );
      })
      .catch((err) => { console.error('Failed to load ready project billing count:', err); });
    return () => { active = false; };
  }, [refreshTrigger]);

  const invoiceTypeOptions = useMemo(() => {
    const options = [
      {
        value: 'automatic',
        textValue: t('generateTab.types.automatic', { defaultValue: 'Automatic invoices' }),
        label: (
          <div className="flex items-center gap-toolbar">
            <Receipt className="h-4 w-4" />
            <span>{t('generateTab.types.automatic', { defaultValue: 'Automatic invoices' })}</span>
          </div>
        ),
      },
      {
        value: 'manual',
        textValue: t('generateTab.types.manual', { defaultValue: 'Manual invoice' }),
        label: (
          <div className="flex items-center gap-toolbar">
            <FileText className="h-4 w-4" />
            <span>{t('generateTab.types.manual', { defaultValue: 'Manual invoice' })}</span>
          </div>
        ),
      },
      {
        value: 'prepayment',
        textValue: t('generateTab.types.prepayment', { defaultValue: 'Prepayment' }),
        label: (
          <div className="flex items-center gap-toolbar">
            <Coins className="h-4 w-4" />
            <span>{t('generateTab.types.prepayment', { defaultValue: 'Prepayment' })}</span>
          </div>
        ),
      },
    ];
    return billingEnabled ? options : options.filter((option) => option.value !== 'prepayment');
  }, [billingEnabled, t]);

  const handleTabChange = (tabId: string) => {
    if (tabId === activeSubTab) {
      return;
    }

    const params = new URLSearchParams(searchParams?.toString() ?? '');
    params.set('tab', 'invoicing');
    params.set('subtab', tabId);
    router.push(`/msp/billing?${params.toString()}`);
  };

  const handleRefreshData = () => {
    setRefreshTrigger(prev => prev + 1);
  };

  // Only the Generate sub-tab is type-scoped, so the selector rides the tab bar
  // there and disappears on Drafts/Finalized.
  const typeSelector = activeSubTab === 'generate' ? (
    <div className="ml-auto self-center pb-label">
      <CustomSelect
        value={invoiceType}
        onValueChange={(value: string) => setInvoiceType(value as InvoiceType)}
        options={invoiceTypeOptions}
        className="w-auto min-w-[200px]"
      />
    </div>
  ) : null;

  // Plain text for the top bar: the Project Billing tab also carries a count pill.
  const tabLabels: Record<InvoicingSubTab, string> = {
    generate: t('hub.tabs.generate', { defaultValue: 'Generate' }),
    drafts: t('hub.tabs.drafts', { defaultValue: 'Drafts' }),
    finalized: t('hub.tabs.finalized', { defaultValue: 'Finalized' }),
    'project-billing': t('hub.tabs.projectBilling', { defaultValue: 'Project billing' }),
  };
  useTabCrumb(tabLabels[activeSubTab]);

  return (
    <ListPage edge="shell">
      <CustomTabs
        tabs={[
          {
            id: 'generate',
            label: tabLabels.generate,
            content: (
              <GenerateTab
                initialServices={initialServices}
                invoiceType={invoiceType}
                onGenerateSuccess={handleRefreshData}
                refreshTrigger={refreshTrigger}
                sourceSalesOrderId={sourceSalesOrderId}
              />
            )
          },
          {
            id: 'drafts',
            label: tabLabels.drafts,
            content: (
              <DraftsTab
                onRefreshNeeded={handleRefreshData}
                refreshTrigger={refreshTrigger}
              />
            )
          },
          {
            id: 'finalized',
            label: tabLabels.finalized,
            content: (
              <FinalizedTab
                onRefreshNeeded={handleRefreshData}
                refreshTrigger={refreshTrigger}
              />
            )
          },
          {
            id: 'project-billing',
            label: (
              <span className="flex items-center gap-toolbar">
                {tabLabels['project-billing']}
                {readyProjectBillingCount > 0 && (
                  <Badge className="bg-primary-100 text-primary-700 border-transparent">
                    {readyProjectBillingCount}
                  </Badge>
                )}
              </span>
            ),
            content: (
              <ProjectBillingReviewTab
                onRefreshNeeded={handleRefreshData}
                refreshTrigger={refreshTrigger}
              />
            )
          }
        ]}
        defaultTab={activeSubTab}
        onTabChange={handleTabChange}
        extraContent={typeSelector}
      />
    </ListPage>
  );
};

export default InvoicingHub;
