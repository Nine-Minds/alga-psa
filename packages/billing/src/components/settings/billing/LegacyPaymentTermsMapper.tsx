'use client';

import React, { useState } from 'react';
import toast from 'react-hot-toast';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { paymentTermsOptions } from '@alga-psa/shared/billingClients/paymentPreferenceOptions';
import type { PaymentTerm } from '@alga-psa/shared/billingClients/paymentTermRules';
import type { UnrecognizedPaymentTermSummary } from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { mapUnrecognizedPaymentTerm } from '../../../actions/billingSettingsActions';

const CLEAR_TARGET = '__clear__';

export function LegacyPaymentTermsMapper({
  catalog,
  unrecognized,
  onChange,
}: {
  catalog: PaymentTerm[];
  unrecognized: UnrecognizedPaymentTermSummary[];
  onChange: (items: UnrecognizedPaymentTermSummary[]) => void;
}) {
  const { t } = useTranslation('features/billing');
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [busyValue, setBusyValue] = useState<string | null>(null);
  const [error, setError] = useState('');

  if (unrecognized.length === 0) return null;

  const targetOptions = [
    ...paymentTermsOptions(t, catalog),
    {
      value: CLEAR_TARGET,
      label: t('namedTerms.legacyClearOption', { defaultValue: 'Clear (inherit default)' }),
    },
  ];

  const handleMap = async (legacyValue: string) => {
    const chosen = targets[legacyValue];
    if (!chosen) return;
    setBusyValue(legacyValue);
    setError('');
    try {
      const result = await mapUnrecognizedPaymentTerm({
        legacyValue,
        targetTermId: chosen === CLEAR_TARGET ? null : chosen,
      });
      if (isActionPermissionError(result) || isActionMessageError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      onChange(result.unrecognized);
      setTargets(prev => {
        const next = { ...prev };
        delete next[legacyValue];
        return next;
      });
      toast.success(t('namedTerms.legacyMapSuccess', {
        defaultValue: 'Legacy payment term mapped for future invoices.',
      }));
    } catch {
      setError(t('namedTerms.legacyMapFailed', { defaultValue: 'Could not map the legacy payment term.' }));
    } finally {
      setBusyValue(null);
    }
  };

  return (
    <div className="space-y-3 border-t border-border pt-4">
      <div className="space-y-1">
        <h3 className="font-semibold">
          {t('namedTerms.legacyTitle', { defaultValue: 'Unrecognized legacy payment terms' })}
        </h3>
        <p className="text-sm text-muted-foreground">
          {t('namedTerms.legacyHelp', {
            defaultValue:
              'These values currently fall back to your default payment terms. Map them to an active term or clear them to inherit the default. Issued invoices are not changed.',
          })}
        </p>
      </div>
      <div className="space-y-2">
        {unrecognized.map((item, index) => {
          const selected = targets[item.value] ?? '';
          const isBusy = busyValue !== null;
          return (
            <div
              key={item.value}
              className="flex flex-col gap-2 rounded-md border border-border bg-[rgb(var(--color-card))] p-3 sm:flex-row sm:items-end"
            >
              <div className="flex-1 space-y-1">
                <div className="font-medium break-words">{item.value}</div>
                <div className="text-xs text-muted-foreground">
                  {t('namedTerms.legacyCounts', {
                    clients: item.clientCount,
                    profiles: item.billingProfileCount,
                    defaultValue: '{{clients}} clients, {{profiles}} billing profiles',
                  })}
                </div>
              </div>
              <div className="flex flex-1 items-end gap-2">
                <div className="flex-1">
                  <CustomSelect
                    id={`legacy-term-target-${index}`}
                    label={t('namedTerms.legacyTargetLabel', { defaultValue: 'Map to' })}
                    placeholder={t('namedTerms.legacyTargetPlaceholder', { defaultValue: 'Choose payment term...' })}
                    options={targetOptions}
                    value={selected}
                    onValueChange={value => setTargets(prev => ({ ...prev, [item.value]: value }))}
                    disabled={isBusy}
                  />
                </div>
                <Button
                  id={`legacy-term-map-${index}`}
                  type="button"
                  variant="outline"
                  disabled={isBusy || !selected}
                  onClick={() => handleMap(item.value)}
                >
                  {t('namedTerms.legacyMapButton', { defaultValue: 'Map' })}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
