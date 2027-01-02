// server/src/components/billing-dashboard/contract-lines/ServiceTierEditor.tsx
'use client';

import React from 'react';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Trash2, AlertCircle } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

// Define TierConfig locally or import if available globally
export interface TierConfig {
  id: string; // Use a unique ID for React keys, could be generated or from DB
  fromAmount: number;
  toAmount: number | null; // null represents infinity
  rate: number;
}

interface ServiceTierEditorProps {
  serviceId: string;
  tiers: TierConfig[];
  unitOfMeasure: string;
  baseRate?: number; // Used for defaulting new tier rate
  validationError?: string; // Specific error message for tiers of this service
  disabled?: boolean;
  onTiersChange: (serviceId: string, tiers: TierConfig[]) => void;
}

export function ServiceTierEditor({
  serviceId,
  tiers,
  unitOfMeasure,
  baseRate,
  validationError,
  disabled = false,
  onTiersChange,
}: ServiceTierEditorProps) {
  const { t } = useTranslation('msp/contract-lines');

  const handleAddTier = () => {
    const sortedTiers = [...tiers].sort((a, b) => a.fromAmount - b.fromAmount);
    const lastTier = sortedTiers.length > 0 ? sortedTiers[sortedTiers.length - 1] : null;
    const newFromAmount = lastTier ? (lastTier.toAmount !== null ? lastTier.toAmount + 1 : (lastTier.fromAmount + 1)) : 0;

    const newTier: TierConfig = {
      id: `new-${Date.now()}`,
      fromAmount: newFromAmount,
      toAmount: null, // New tier is always the last one initially
      rate: baseRate || 0, // Default to base rate or 0
    };

    // Update the previous last tier's toAmount if it was null
    const updatedPreviousTiers = sortedTiers.map((tier, index) => {
      if (index === sortedTiers.length - 1 && tier.toAmount === null) {
        // Set 'to' amount to one less than the new tier's 'from', ensuring it's not negative
        return { ...tier, toAmount: Math.max(0, newFromAmount - 1) };
      }
      return tier;
    });

    onTiersChange(serviceId, [...updatedPreviousTiers, newTier]);
  };

  const handleRemoveTier = (idToRemove: string) => {
    const filteredTiers = tiers.filter(tier => tier.id !== idToRemove);
    // Ensure the new last tier has toAmount = null if it exists
    if (filteredTiers.length > 0) {
      const lastIndex = filteredTiers.length - 1;
      // Make sure tiers remain sorted before adjusting the last one
      const sortedFilteredTiers = filteredTiers.sort((a, b) => a.fromAmount - b.fromAmount);
      sortedFilteredTiers[lastIndex] = { ...sortedFilteredTiers[lastIndex], toAmount: null };
      onTiersChange(serviceId, sortedFilteredTiers);
    } else {
      onTiersChange(serviceId, []); // Return empty array if all tiers were removed
    }
  };

  const handleTierFieldChange = (tierId: string, field: keyof TierConfig, value: number | null) => {
    const updatedTiers = tiers.map(tier => {
      if (tier.id === tierId) {
        let processedValue = value;

        // Ensure 'fromAmount' of the first tier remains 0
        const isFirstTier = tiers.sort((a, b) => a.fromAmount - b.fromAmount)[0]?.id === tierId;
        if (field === 'fromAmount' && isFirstTier) {
          processedValue = 0;
        }

        return { ...tier, [field]: processedValue };
      }
      return tier;
    });
    onTiersChange(serviceId, updatedTiers);
  };

  const sortedTiers = [...tiers].sort((a, b) => a.fromAmount - b.fromAmount);

  return (
    <Card className="bg-muted/40">
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle className="text-base">
          {t('forms.tierEditor.cardTitle', { defaultValue: 'Pricing tiers' })}
        </CardTitle>
        <CreateButton
          id={`add-tier-button-${serviceId}`}
          type="button"
          size="sm"
          variant="outline"
          onClick={handleAddTier}
          disabled={disabled}
          label={t('forms.tierEditor.actions.addTier', { defaultValue: 'Add tier' })}
        />
      </CardHeader>
      <CardContent className="space-y-block">
        {validationError && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>{validationError}</AlertDescription>
          </Alert>
        )}
        {tiers.length === 0 && !validationError ? (
          <p className="text-sm text-muted-foreground">
            {t('forms.tierEditor.emptyState', { defaultValue: 'No tiers defined. Click "Add tier".' })}
          </p>
        ) : null}
        {tiers.length > 0 && (
          <div className="space-y-head">
            {/* Header Row */}
            <div className="grid grid-cols-11 gap-toolbar items-center font-medium text-xs text-muted-foreground px-inset-x">
              <div className="col-span-3">
                {t('forms.tierEditor.columns.from', {
                  defaultValue: 'From ({{unit}})',
                  unit: unitOfMeasure || t('forms.tierEditor.units.defaultPlural', { defaultValue: 'Units' }),
                })}
              </div>
              <div className="col-span-3">
                {t('forms.tierEditor.columns.to', {
                  defaultValue: 'To ({{unit}})',
                  unit: unitOfMeasure || t('forms.tierEditor.units.defaultPlural', { defaultValue: 'Units' }),
                })}
              </div>
              <div className="col-span-4">
                {t('forms.tierEditor.columns.ratePerUnit', {
                  defaultValue: 'Rate per {{unit}}',
                  unit: unitOfMeasure || t('forms.tierEditor.units.defaultSingular', { defaultValue: 'Unit' }),
                })}
              </div>
              <div className="col-span-1"></div> {/* Spacer for delete button */}
            </div>
            {/* Tier Rows */}
            {sortedTiers.map((tier, index) => (
              <div key={tier.id} className="grid grid-cols-11 gap-toolbar items-center border p-inset rounded bg-background">
                <div className="col-span-3">
                  <NumericInput
                    id={`tier-${serviceId}-${tier.id}-from`}
                    disabled={disabled || index === 0} // First tier 'from' is always 0
                    aria-label={t('forms.tierEditor.aria.fromAmount', {
                      defaultValue: 'Tier {{tier}} from amount',
                      tier: index + 1,
                    })}
                    maxDecimals={0}
                    min={0}
                    value={tier.fromAmount}
                    onChange={(amount) => handleTierFieldChange(tier.id, 'fromAmount', amount ?? 0)}
                  />
                </div>
                <div className="col-span-3">
                  <NumericInput
                    id={`tier-${serviceId}-${tier.id}-to`}
                    placeholder={index === sortedTiers.length - 1
                      ? t('forms.tierEditor.unlimitedPlaceholder', { defaultValue: 'Unlimited' })
                      : ''}
                    // Allow editing 'To' amount for intermediate tiers to fix gaps/overlaps
                    disabled={disabled}
                    aria-label={t('forms.tierEditor.aria.toAmount', {
                      defaultValue: 'Tier {{tier}} to amount',
                      tier: index + 1,
                    })}
                    maxDecimals={0}
                    min={tier.fromAmount}
                    value={tier.toAmount}
                    onChange={(amount) => handleTierFieldChange(tier.id, 'toAmount', amount ?? null)}
                  />
                </div>
                <div className="col-span-4">
                  <NumericInput
                    id={`tier-${serviceId}-${tier.id}-rate`}
                    disabled={disabled}
                    aria-label={t('forms.tierEditor.aria.rate', {
                      defaultValue: 'Tier {{tier}} rate',
                      tier: index + 1,
                    })}
                    min={0}
                    value={tier.rate}
                    onChange={(rate) => handleTierFieldChange(tier.id, 'rate', rate ?? 0)}
                  />
                </div>
                <div className="col-span-1 flex justify-end">
                  <Button
                    id={`remove-tier-${serviceId}-${tier.id}-button`}
                    type="button"
                    variant="ghost"
                    size="icon"
                    onClick={() => handleRemoveTier(tier.id)}
                    disabled={disabled || tiers.length <= 1} // Cannot remove if only one tier exists
                    className="text-destructive hover:bg-destructive/10"
                    aria-label={t('forms.tierEditor.aria.removeTier', {
                      defaultValue: 'Remove tier {{tier}}',
                      tier: index + 1,
                    })}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        <p className="text-xs text-muted-foreground pt-head">
          {t('forms.tierEditor.helperText', {
            defaultValue:
              "Define usage ranges and their corresponding rates. Leave 'To' blank for the last tier to represent unlimited usage. The first tier must start from 0. Tiers must be contiguous.",
          })}
        </p>
      </CardContent>
    </Card>
  );
}
