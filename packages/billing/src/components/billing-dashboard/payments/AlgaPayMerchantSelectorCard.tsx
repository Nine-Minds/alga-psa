'use client';

import React, { useEffect, useState } from 'react';
import { Building2, CheckCircle2 } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { AlgaPayMerchantMappingView } from '../../../services/algapay/connectionService';

interface AlgaPayMerchantSelectorCardProps {
  mappings: AlgaPayMerchantMappingView[];
  busy: boolean;
  onSelectDefault: (mappingId: string) => void;
}

function getMappingBadgeVariant(mapping: AlgaPayMerchantMappingView): BadgeVariant {
  if (mapping.usable) return 'success';
  if (mapping.status === 'transferring') return 'warning';
  if (mapping.status === 'retired' || mapping.connectionStatus === 'disconnected') return 'default-muted';
  return 'error';
}

export function AlgaPayMerchantSelectorCard({
  mappings,
  busy,
  onSelectDefault,
}: AlgaPayMerchantSelectorCardProps): React.JSX.Element | null {
  const { t } = useTranslation('msp/billing');
  const currentDefault = mappings.find((m) => m.isDefault) ?? null;
  const [selectedMappingId, setSelectedMappingId] = useState<string>(currentDefault?.mappingId ?? '');

  useEffect(() => {
    setSelectedMappingId(currentDefault?.mappingId ?? '');
  }, [currentDefault?.mappingId]);

  if (mappings.length === 0) {
    return null;
  }

  const getMappingStatusLabel = (mapping: AlgaPayMerchantMappingView): string => {
    if (mapping.status === 'transferring') {
      return t('payments.merchants.status.transferring', { defaultValue: 'Transferring' });
    }
    if (mapping.status === 'retired') {
      return t('payments.merchants.status.retired', { defaultValue: 'Retired' });
    }
    if (mapping.usable) {
      return t('payments.merchants.status.active', { defaultValue: 'Active' });
    }
    switch (mapping.connectionStatus) {
      case 'offline':
        return t('payments.status.offline', { defaultValue: 'Offline' });
      case 'restricted':
        return t('payments.status.restricted', { defaultValue: 'Restricted' });
      case 'disconnected':
        return t('payments.status.disconnected', { defaultValue: 'Disconnected' });
      case 'pending_requirements':
        return t('payments.status.pendingRequirements', { defaultValue: 'Pending requirements' });
      default:
        return t('payments.merchants.status.unavailable', { defaultValue: 'Unavailable' });
    }
  };

  const hasSelectionChange = Boolean(
    selectedMappingId &&
      selectedMappingId !== currentDefault?.mappingId &&
      mappings.some((m) => m.mappingId === selectedMappingId && m.usable),
  );

  return (
    <Card id="algapay-merchant-selector-card">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-toolbar text-sm font-semibold text-[rgb(var(--color-text-800))]">
          <Building2 className="h-4 w-4 flex-shrink-0 text-[rgb(var(--color-primary-500))]" />
          <span>
            {t('payments.merchants.title', { defaultValue: 'Default merchant' })}
          </span>
        </CardTitle>
        <CardDescription className="text-xs text-[rgb(var(--color-text-500))]">
          {t('payments.merchants.futureOnlyNote', {
            defaultValue:
              'Switching the default merchant applies to future obligations only. Existing delegated invoices stay pinned to their original merchant and connection.',
          })}
        </CardDescription>
      </CardHeader>

      <CardContent className="pt-2 space-y-block">
        {mappings.length === 1 ? (
          <div className="flex flex-wrap items-center justify-between gap-toolbar rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile">
            <div className="min-w-0 space-y-fact">
              <div className="flex items-center gap-toolbar min-w-0">
                <span className="text-sm font-medium text-[rgb(var(--color-text-800))] truncate">
                  {mappings[0].merchantDisplayName ||
                    t('payments.merchants.unnamedMerchant', { defaultValue: 'Connected merchant' })}
                </span>
                {mappings[0].isDefault && (
                  <Badge variant="info" size="sm">
                    {t('payments.merchants.defaultBadge', { defaultValue: 'Default' })}
                  </Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-xs text-[rgb(var(--color-text-500))]">
                {mappings[0].merchantCountry && <span>{mappings[0].merchantCountry}</span>}
                {mappings[0].supportedCurrencies.length > 0 && (
                  <>
                    {mappings[0].merchantCountry && <span aria-hidden="true">&middot;</span>}
                    <span>{mappings[0].supportedCurrencies.join(', ')}</span>
                  </>
                )}
              </div>
            </div>
            <Badge variant={getMappingBadgeVariant(mappings[0])} size="sm" className="flex-shrink-0">
              {getMappingStatusLabel(mappings[0])}
            </Badge>
          </div>
        ) : (
          <>
            <div
              role="radiogroup"
              aria-label={t('payments.merchants.selectorAriaLabel', {
                defaultValue: 'Select default AlgaPay merchant',
              })}
              className="space-y-field"
            >
              {mappings.map((mapping, index) => {
                const optionId = `algapay-merchant-option-${index}`;
                const isSelected = selectedMappingId === mapping.mappingId;
                const disabled = busy || !mapping.usable;

                return (
                  <label
                    key={optionId}
                    htmlFor={optionId}
                    className={`flex items-start justify-between gap-toolbar rounded-md border p-tile transition-colors ${
                      disabled
                        ? 'cursor-not-allowed border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] opacity-75'
                        : isSelected
                          ? 'cursor-pointer border-[rgb(var(--color-primary-500))] bg-[rgb(var(--color-primary-500)/0.08)]'
                          : 'cursor-pointer border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] hover:border-[rgb(var(--color-border-300))]'
                    }`}
                  >
                    <div className="flex items-start gap-toolbar min-w-0">
                      <input
                        id={optionId}
                        type="radio"
                        name="algapay-default-merchant"
                        checked={isSelected}
                        disabled={disabled}
                        onChange={() => setSelectedMappingId(mapping.mappingId)}
                        className="mt-1 h-4 w-4 accent-[rgb(var(--color-primary-500))]"
                      />
                      <div className="min-w-0 space-y-fact">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="text-sm font-medium text-[rgb(var(--color-text-800))] truncate">
                            {mapping.merchantDisplayName ||
                              t('payments.merchants.unnamedMerchant', { defaultValue: 'Connected merchant' })}
                          </span>
                          {mapping.isDefault && (
                            <Badge variant="info" size="sm">
                              {t('payments.merchants.defaultBadge', { defaultValue: 'Default' })}
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-[rgb(var(--color-text-500))]">
                          {mapping.merchantCountry && <span>{mapping.merchantCountry}</span>}
                          {mapping.supportedCurrencies.length > 0 && (
                            <>
                              {mapping.merchantCountry && <span aria-hidden="true">&middot;</span>}
                              <span>{mapping.supportedCurrencies.join(', ')}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    <Badge variant={getMappingBadgeVariant(mapping)} size="sm" className="flex-shrink-0">
                      {getMappingStatusLabel(mapping)}
                    </Badge>
                  </label>
                );
              })}
            </div>

            <div className="flex justify-end">
              <Button
                id="algapay-set-default-merchant-btn"
                size="sm"
                disabled={busy || !hasSelectionChange}
                onClick={() => {
                  if (hasSelectionChange) {
                    onSelectDefault(selectedMappingId);
                  }
                }}
              >
                <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                {t('payments.merchants.saveDefault', { defaultValue: 'Set as default merchant' })}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
