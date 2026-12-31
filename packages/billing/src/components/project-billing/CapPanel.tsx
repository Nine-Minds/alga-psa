'use client';

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Card } from '@alga-psa/ui/components/Card';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { toast } from 'react-hot-toast';
import { toMinorUnits } from '@alga-psa/core';
import type { IProjectBillingConfig } from '@alga-psa/types';
import { updateProjectBillingConfig } from '../../actions/projectBillingConfigActions';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useCurrencyFormat } from '@alga-psa/ui/lib';

interface CapPanelProps {
  config: IProjectBillingConfig;
  canManage: boolean;
  /** Currency this project's invoices bill in; a cap in any other currency is never applied. */
  invoiceCurrency: string | null;
  onChanged: () => void;
}

function centsToMajor(cents: number | null, digits: number): string {
  if (cents == null) return '';
  return (cents / Math.pow(10, digits)).toString();
}

/**
 * F122 — T&M hard budget cap: cap amount and notification thresholds. Config
 * edits go through updateProjectBillingConfig, whose
 * server-side validation (F127) surfaces here as an error toast.
 */
export default function CapPanel({ config, canManage, invoiceCurrency, onChanged }: CapPanelProps) {
  const { t, i18n } = useTranslation(['features/projects', 'common']);
  const { currencyCode, fractionDigits } = useCurrencyFormat();
  const currency = config.currency;
  // A cap only bites when it is counted in the currency the invoice bills in,
  // so once the two have parted — the client changed currency, or an active
  // contract bills this client in another one — the biller enters the cap in
  // the invoice's currency and saving re-pins the project to it.
  const staleCurrency = currency && invoiceCurrency
    && currency.toUpperCase() !== invoiceCurrency.toUpperCase()
    ? invoiceCurrency.toUpperCase()
    : null;
  const resolvedCurrency = staleCurrency ?? currency ?? currencyCode;
  const [capText, setCapText] = useState(
    staleCurrency ? '' : centsToMajor(config.cap_amount, fractionDigits(currency ?? undefined)),
  );
  const [thresholdsText, setThresholdsText] = useState((config.cap_notify_thresholds ?? []).join(', '));
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    const hasCap = capText.trim() !== '';
    // The amount field starts blank on a stale-currency project, so leaving it
    // blank means "I only came for the thresholds" -- not "remove the cap".
    // Keep the dormant figure and its currency: re-pinning the currency without
    // a new amount would make the old number start biting as the new one.
    const keepStaleCap = Boolean(staleCurrency) && !hasCap;
    let capAmount: number | null = null;
    if (hasCap) {
      const major = Number(capText);
      if (!Number.isFinite(major) || major <= 0) {
        toast.error(t('billing.cap.errorAmount', 'Enter a cap greater than zero'));
        return;
      }
      capAmount = toMinorUnits(major, i18n.language, resolvedCurrency);
    }
    const thresholds = thresholdsText
      .split(',')
      .map((token) => Number(token.trim()))
      .filter((value) => Number.isFinite(value) && value > 0 && value <= 100)
      .sort((a, b) => a - b);

    setSaving(true);
    try {
      const result = await updateProjectBillingConfig(config.config_id, {
        ...(keepStaleCap ? {} : { cap_amount: capAmount }),
        cap_behavior: hasCap ? 'hard_cap' : undefined,
        cap_notify_thresholds: thresholds,
        ...(staleCurrency && !keepStaleCap ? { currency: staleCurrency } : {}),
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('billing.cap.saved', 'Budget cap updated'));
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card id="project-billing-cap-panel" className="p-card">
      <h3 className="text-sm font-bold text-[rgb(var(--color-text-900))]">{t('billing.cap.title', 'Budget cap')}</h3>
      <p className="mt-title text-xs text-[rgb(var(--color-text-500))]">
        {t('billing.cap.hint', 'Time & materials bills at rates up to an optional not-to-exceed cap.')}
      </p>
      {staleCurrency && (
        <p id="project-billing-cap-currency-stale" className="mt-fact text-xs text-amber-700 dark:text-amber-300">
          {t(
            'billing.cap.currencyStale',
            'The saved cap is in {{projectCurrency}}, which this project\'s invoices do not bill in. Enter the cap in {{invoiceCurrency}} to move this project to {{invoiceCurrency}}; until then no cap is applied. The new cap counts from zero: amounts already billed are not carried over.',
            { projectCurrency: (currency ?? '').toUpperCase(), invoiceCurrency: staleCurrency },
          )}
        </p>
      )}

      <div className="mt-field grid grid-cols-2 gap-field">
        <div>
          <Label htmlFor="billing-cap-amount">
            {t('billing.cap.amount', 'Cap amount ({{currency}})', { currency: resolvedCurrency })}
          </Label>
          <CurrencyInput
            id="billing-cap-amount"
            placeholder={t('billing.cap.noCap', 'No cap')}
            disabled={!canManage}
            currencyCode={resolvedCurrency}
            min={0}
            value={textToNumber(capText)}
            onChange={(cap) => setCapText(numberToText(cap))}
          />
        </div>
        <div className="rounded-md border border-[rgb(var(--color-border-200))] px-3 py-2">
          <p className="text-xs font-semibold text-[rgb(var(--color-text-700))]">
            {t('billing.cap.hard', 'Hard cap (write down)')}
          </p>
          <p className="mt-title text-[11px] text-[rgb(var(--color-text-500))]">
            {t('billing.cap.hardHint', 'Labor and materials beyond the cap are written down automatically.')}
          </p>
        </div>
      </div>

      <div className="mt-field">
        <Label htmlFor="billing-cap-thresholds">{t('billing.cap.thresholds', 'Notify at (%)')}</Label>
        <Input
          id="billing-cap-thresholds"
          value={thresholdsText}
          onChange={(e) => setThresholdsText(e.target.value)}
          placeholder="75, 90, 100"
          disabled={!canManage || capText.trim() === ''}
        />
        <p className="mt-help text-[11px] text-[rgb(var(--color-text-400))]">
          {t('billing.cap.thresholdsHint', 'Comma-separated percentages of the cap.')}
        </p>
      </div>

      {canManage && (
        <FormActions
          id="billing-cap"
          mode="edit"
          isSaving={saving}
          onSave={handleSave}
          size="sm"
          className="mt-block"
        />
      )}
    </Card>
  );
}
