'use client';

import React, { useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { fromMinorUnits, toMinorUnits } from '@alga-psa/core';
import type { TicketMaterialBillingMode } from '@alga-psa/types';
import TicketMaterialBillingFields, { isZeroRateMaterialMode, useMaterialContractSelection, type LoadMaterialContracts } from './TicketMaterialBillingFields';
import { getErrorMessage, handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/** Pricing state of an unbilled ticket material; its presence turns on the billing controls. */
export interface TicketChargeEditPricing {
  billingMode: TicketMaterialBillingMode;
  contractId?: string | null;
  contractName?: string | null;
  /** Minor units; PostgreSQL bigint values may arrive as strings. */
  rate: number | string;
  currency: string;
  /** The material's persisted client, which is also used by updateTicketMaterial. */
  clientId?: string | null;
  loadContracts?: LoadMaterialContracts;
}

export default function TicketChargeEditDialog({
  id, quantity, description, quantityLocked = false, pricing, onClose, onSave,
}: {
  id: string;
  quantity: number;
  description: string | null | undefined;
  quantityLocked?: boolean;
  /** Materials only. Fixed-fee services omit it and save `{ quantity, description }` exactly as before. */
  pricing?: TicketChargeEditPricing;
  onClose: () => void;
  onSave: (input: {
    quantity: number; description: string;
    rate?: number; billing_mode?: TicketMaterialBillingMode; contract_id?: string | null;
  }) => Promise<unknown>;
}) {
  const { t } = useTranslation('features/tickets');
  // Normalize the persisted snapshot once so display and change detection use
  // the same numeric representation, including PostgreSQL bigint strings.
  const [originalPricing] = useState(() => pricing ? { ...pricing, rate: Number(pricing.rate) } : undefined);
  const [value, setValue] = useState(String(quantity));
  const [text, setText] = useState(description ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [billingMode, setBillingMode] = useState<TicketMaterialBillingMode>(pricing?.billingMode ?? 'billable');
  const contractSelection = useMaterialContractSelection(billingMode, pricing?.loadContracts,
    originalPricing?.billingMode === 'contract_covered'
      ? originalPricing.contractId ? { contract_id: originalPricing.contractId, contract_name: originalPricing.contractName } : null
      : undefined,
    pricing?.clientId);
  const [billableRate, setBillableRate] = useState<number | undefined>(
    originalPricing ? fromMinorUnits(originalPricing.billingMode === 'billable' ? originalPricing.rate : 0, undefined, originalPricing.currency) : undefined);
  const zeroRate = isZeroRateMaterialMode(billingMode);
  const rateValid = !pricing || zeroRate || (billableRate !== undefined && Number.isFinite(billableRate) && billableRate >= 0);
  const valid = rateValid && Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 2147483647;
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!valid || !contractSelection.canSubmit || saving) return;
    setSaving(true);
    setError(null);
    try {
      // Only fields deliberately changed from this editor's snapshot may replace
      // billing values. The action resolves omitted fields from its locked row.
      const billing: { rate?: number; billing_mode?: TicketMaterialBillingMode; contract_id?: string | null } = {};
      if (pricing && originalPricing) {
        const rate = zeroRate ? 0 : toMinorUnits(billableRate ?? 0, undefined, pricing.currency);
        const contractId = contractSelection.contractId || null;
        if (billingMode !== originalPricing.billingMode) {
          // A mode transition is one billing decision: send its coupled values together.
          Object.assign(billing, { billing_mode: billingMode, rate, contract_id: contractId });
        } else {
          if (rate !== originalPricing.rate) billing.rate = rate;
          if (billingMode === 'contract_covered' && contractId !== (originalPricing.contractId ?? null)) {
            billing.contract_id = contractId;
          }
        }
      }
      const result = await onSave({
        quantity: Number(value),
        description: text,
        ...billing,
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(contractSelection.recoverFromRejection(result) ?? getErrorMessage(result));
        return;
      }
      onClose();
    } catch (cause) {
      handleError(cause, t('chargeEdit.errors.save'));
      setError(t('chargeEdit.errors.save'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog id={id} isOpen onClose={() => { if (!saving) onClose(); }} title={t('chargeEdit.title')} className="max-w-md"
      footer={<FormActions
        id={id}
        cancelId={`${id}-cancel-button`}
        saveId={`${id}-save-button`}
        mode="edit"
        isSaving={saving}
        saveDisabled={!valid || !contractSelection.canSubmit}
        onCancel={onClose}
        onSave={() => {
          const form = document.getElementById(`${id}-form`);
          if (form instanceof HTMLFormElement) form.requestSubmit();
        }}
      />}>
      <DialogContent>
        <form id={`${id}-form`} onSubmit={(event) => void save(event)}
          onKeyDown={(event) => {
            if (!pricing && event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
          }} className="mt-2 space-y-3">
          {/* Materials support Enter; fixed-fee editing keeps its button-only submission. */}
          {pricing && (
            <Button id={`${id}-submit-button`} type="submit" hidden className="hidden"
              disabled={saving || !valid || !contractSelection.canSubmit} />
          )}
          <Label htmlFor={`${id}-quantity-input`}>{t('fixedFeeServices.quantity')}</Label>
          <div className="flex items-center gap-2">
            <Button id={`${id}-decrease-button`} type="button" variant="outline" disabled={saving || quantityLocked || !valid || Number(value) <= 1}
              aria-label={t('fixedFeeServices.decreaseQuantity')} onClick={() => setValue(String(Number(value) - 1))}><Minus className="h-4 w-4" /></Button>
            <Input id={`${id}-quantity-input`} type="number" min={1} max={2147483647} step={1} required value={value}
              disabled={saving || quantityLocked} onChange={(event) => setValue(event.target.value)} />
            <Button id={`${id}-increase-button`} type="button" variant="outline" disabled={saving || quantityLocked || !valid || Number(value) >= 2147483647}
              aria-label={t('fixedFeeServices.increaseQuantity')} onClick={() => setValue(String(Number(value) + 1))}><Plus className="h-4 w-4" /></Button>
          </div>
          {quantityLocked && <p className="text-sm text-[rgb(var(--color-text-500))]">{t('chargeEdit.errors.serialized')}</p>}
          <Label htmlFor={`${id}-description-input`}>{t('fixedFeeServices.description')}</Label>
          <Input id={`${id}-description-input`} value={text} maxLength={2000} disabled={saving} onChange={(event) => setText(event.target.value)} />
          {pricing && <>
            <TicketMaterialBillingFields id={id} billingMode={billingMode} onBillingModeChange={setBillingMode}
              contractSelection={contractSelection} disabled={saving} />
            <Label htmlFor={`${id}-rate-input`}>{t('materials.rate', 'Rate')}</Label>
            <CurrencyInput id={`${id}-rate-input`} currencyCode={pricing.currency} disabled={saving || zeroRate}
              allowNegative={false}
              value={zeroRate ? 0 : billableRate} onChange={setBillableRate} />
          </>}
          {error && <p role="alert" className="text-sm text-[rgb(var(--badge-error-text))]">{error}</p>}
        </form>
      </DialogContent>
    </Dialog>
  );
}
