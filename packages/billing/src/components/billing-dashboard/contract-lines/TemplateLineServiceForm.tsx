'use client';

import React, { useState } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Label } from '@alga-psa/ui/components/Label';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { AlertCircle } from 'lucide-react';
import type {
  FixedPricingBasis,
  IContractLineService,
  IContractLineServiceFixedConfig,
  IService,
} from '@alga-psa/types';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import {
  getTemplateServicePriceCurrencies,
  updateContractLineService,
} from '@alga-psa/billing/actions/contractLineServiceActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { FixedServiceConfigPanel } from '../service-configurations/FixedServiceConfigPanel';
import { getFixedServiceBasisIssue } from '../../../lib/fixedServiceBasis';

interface TemplateLineServiceFormProps {
  planService: IContractLineService;
  /** The template's own fixed row; absent on templates that never stored one (bundle). */
  typeConfig?: Partial<IContractLineServiceFixedConfig> | null;
  service?: IService;
  currencyCode: string;
  onClose: () => void;
  onServiceUpdated: () => void;
}

type ServiceUpdates = Parameters<typeof updateContractLineService>[2];

// Proration belongs to the line's "Edit rate" dialog, so it is hidden here.
const NO_LINE_CONFIG = {};

/**
 * Edit a fixed service on a contract TEMPLATE line. Kept separate from
 * ContractLineServiceForm on purpose: a template saved from a contract can share
 * line and configuration ids with it, so this dialog works only from the data it
 * is given and the template-aware update action.
 */
const TemplateLineServiceForm: React.FC<TemplateLineServiceFormProps> = ({
  planService,
  typeConfig,
  service,
  currencyCode,
  onClose,
  onServiceUpdated,
}) => {
  const { t } = useTranslation('msp/contract-lines');
  const { t: tCatalog } = useTranslation('msp/service-catalog');
  const isProduct = service?.item_kind === 'product';
  const [quantity, setQuantity] = useState(String(planService.quantity ?? 1));
  const [pricing, setPricing] = useState<{ pricing_basis: FixedPricingBasis; base_rate: number | null }>(() => ({
    pricing_basis: typeConfig?.pricing_basis === 'unit' ? 'unit' : 'bundle',
    base_rate: typeConfig?.base_rate == null ? null : Number(typeConfig.base_rate),
  }));
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [pendingRemoval, setPendingRemoval] = useState<{ currencies: string[]; updates: ServiceUpdates } | null>(null);

  const showSaveFailure = (submitError: unknown) => {
    console.error('Error updating template service:', submitError);
    setError(t('forms.serviceForm.errors.failedToUpdateService', { defaultValue: 'Failed to update service' }));
    setIsSubmitting(false);
  };

  const save = async (updates: ServiceUpdates) => {
    setIsSubmitting(true);
    try {
      const result = await updateContractLineService(planService.contract_line_id, planService.service_id, updates, undefined, 'template');
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        setIsSubmitting(false);
        return;
      }
      onServiceUpdated();
    } catch (submitError) {
      showSaveFailure(submitError);
    }
  };

  /** Problems the server would refuse, reported before any price-removal warning. */
  const unitPricingError = (parsedQuantity: number): string | null => {
    if (isProduct || pricing.pricing_basis !== 'unit') return null;
    const name = { service: service?.service_name ?? planService.service_id };
    if (pricing.base_rate === 0) {
      return t('errors.service.unitRateZero', {
        defaultValue: 'Enter a price above zero for "{{service}}", or leave it blank to use the catalog price.',
        ...name,
      });
    }
    const issue = getFixedServiceBasisIssue(
      { pricing_basis: 'unit', quantity: parsedQuantity, unit_rate: pricing.base_rate },
      { requireUnitRate: false },
    );
    if (issue === 'unit_quantity_not_whole') {
      return t('errors.service.unitQuantityNotWhole', {
        defaultValue: 'Recurring quantity for "{{service}}" must be a whole number.',
        ...name,
      });
    }
    return issue
      ? t('errors.service.unitRateInvalid', { defaultValue: 'Enter a valid unit rate for "{{service}}".', ...name })
      : null;
  };

  const handleSubmit = async () => {
    const parsedQuantity = quantity.trim() === '' ? NaN : Number(quantity);
    if (!Number.isFinite(parsedQuantity) || parsedQuantity < 0) {
      setError(t('forms.templateServiceForm.quantityInvalid', { defaultValue: 'Enter a quantity of zero or greater.' }));
      return;
    }
    const pricingError = unitPricingError(parsedQuantity);
    if (pricingError) {
      setError(pricingError);
      return;
    }
    const updates: ServiceUpdates = {
      quantity: parsedQuantity,
      // A product has no basis choice, so its stored pricing is left alone.
      ...(isProduct ? {} : {
        typeConfig: pricing.pricing_basis === 'unit' ? pricing : { pricing_basis: 'bundle' as const },
      }),
    };
    setIsSubmitting(true);
    setError(null);

    // A basis change deletes this service's other-currency prices. The server
    // always stores a product as bundle.
    const storedBasis = typeConfig?.pricing_basis === 'unit' ? 'unit' : 'bundle';
    if ((isProduct ? 'bundle' : pricing.pricing_basis) !== storedBasis) {
      try {
        const currencies = await getTemplateServicePriceCurrencies(planService.contract_line_id, planService.service_id);
        if (isActionMessageError(currencies) || isActionPermissionError(currencies)) {
          setError(getErrorMessage(currencies));
          setIsSubmitting(false);
          return;
        }
        if (currencies.length > 0) {
          setPendingRemoval({ currencies, updates });
          setIsSubmitting(false);
          return;
        }
      } catch (lookupError) {
        showSaveFailure(lookupError);
        return;
      }
    }
    await save(updates);
  };

  const footer = (
    <div className="flex justify-end space-x-toolbar">
      <Button id="cancel-template-service-button" type="button" variant="outline" onClick={onClose} disabled={isSubmitting}>
        {tCatalog('serviceConfig.actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button id="save-template-service-button" type="button" onClick={handleSubmit} disabled={isSubmitting}>
        {isSubmitting
          ? t('common:actions.saving')
          : tCatalog('serviceConfig.actions.save', { defaultValue: 'Save configuration' })}
      </Button>
    </div>
  );

  return (
    <>
    <Dialog
      isOpen={true}
      onClose={onClose}
      title={t('forms.serviceForm.title', { defaultValue: 'Edit service configuration' })}
      className="max-w-2xl"
      footer={footer}
    >
      <DialogContent>
        <div className="space-y-field">
          {error && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {service && <p className="font-medium">{service.service_name}</p>}
          <div>
            <Label htmlFor="template-service-quantity">
              {tCatalog('serviceConfig.fields.quantity.label', { defaultValue: 'Quantity' })}
            </Label>
            <NumericInput
              id="template-service-quantity"
              min={0}
              value={textToNumber(quantity)}
              onChange={(next) => setQuantity(numberToText(next))}
              disabled={isSubmitting}
            />
          </div>
          {!isProduct && (
            <>
              <FixedServiceConfigPanel
                idPrefix="template-"
                configuration={pricing}
                planFixedConfig={NO_LINE_CONFIG}
                quantity={Number(quantity) || 0}
                currencyCode={currencyCode}
                onConfigurationChange={(updates) => setPricing((current) => ({ ...current, ...updates } as typeof current))}
                onPlanFixedConfigChange={() => {}}
                disabled={isSubmitting}
                hideProration
              />
              {pricing.pricing_basis === 'unit' && (
                <p className="text-sm text-muted-foreground">
                  {t('forms.templateServiceForm.blankUnitRate', {
                    defaultValue: "Leave the unit rate blank to use the catalog price in the client's currency.",
                  })}
                </p>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
    <ConfirmationDialog
      id="template-service-price-removal"
      isOpen={pendingRemoval !== null}
      onClose={() => setPendingRemoval(null)}
      onConfirm={async () => {
        if (!pendingRemoval) return;
        setPendingRemoval(null);
        await save(pendingRemoval.updates);
      }}
      title={t('forms.templateServiceForm.priceRemovalTitle', { defaultValue: 'Delete prices in other currencies?' })}
      message={t('forms.templateServiceForm.priceRemovalMessage', {
        defaultValue: 'Changing how this service prices deletes its saved prices in: {{currencies}}.',
        currencies: pendingRemoval?.currencies.join(', ') ?? '',
      })}
      confirmLabel={t('forms.templateServiceForm.priceRemovalConfirm', { defaultValue: 'Delete prices and save' })}
    />
    </>
  );
};

export default TemplateLineServiceForm;
