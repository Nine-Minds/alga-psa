'use client';

import { useState } from 'react';
import { SpendByBillingProfileReport as BillingSpendReport } from '@alga-psa/billing/components/billing-dashboard/reports/SpendByBillingProfileReport';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { Label } from '@alga-psa/ui/components/Label';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useHostedWindow } from './hostedModule';
import type { ReportModuleProps } from '../reportModules';

/**
 * Spend by billing profile in the hub's detail pane.
 *
 * This is the one report that means nothing until a client is named — it compares the sites and
 * entities *within* one client — so the pane carries the picker, which is the report's own filter and
 * not a window. Elsewhere it lives on a client's billing view, where the client is already chosen.
 * The report itself renders nothing for a client with a single profile, so the hint stays visible.
 */
export default function SpendByBillingProfileReport({ range }: ReportModuleProps) {
  const { t } = useTranslation('msp/reports');
  const hostedRange = useHostedWindow(range);
  const [clientId, setClientId] = useState<string | null>(null);

  return (
    <div className="space-y-4">
      <div className="max-w-sm">
        <Label htmlFor="reports-spend-client">
          {t('reportsPage.spendByBillingProfile.client', { defaultValue: 'Client' })}
        </Label>
        <ClientPicker
          id="reports-spend-client"
          selectedClientId={clientId}
          onSelect={setClientId}
          placeholder={t('reportsPage.spendByBillingProfile.pickClient', { defaultValue: 'Choose a client' })}
        />
      </div>
      {clientId ? (
        <BillingSpendReport clientId={clientId} hostedRange={hostedRange} />
      ) : (
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('reportsPage.spendByBillingProfile.chooseClientHint', {
            defaultValue: 'Choose a client to compare spend across its billing profiles.',
          })}
        </p>
      )}
    </div>
  );
}
