'use client';

import React, { useEffect, useState } from 'react';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Label } from '@alga-psa/ui/components/Label';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { currencyFractionDigits } from '@alga-psa/core/formatters';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getPrepaidBalanceAlertSettingsAsync,
  updatePrepaidBalanceAlertSettingsAsync,
  getPrepaidReplenishmentContractOverridesAsync,
  updatePrepaidReplenishmentContractOverrideAsync,
  type PrepaidBalanceAlertSettingsInput,
} from '../../lib/billingHelpers';
import { consumeInitial } from '../../lib/consumeInitial';

interface ClientPrepaidBalanceAlertSettingsProps {
  clientId: string;
  defaultCurrencyCode?: string | null;
  initialSettings?: Awaited<ReturnType<typeof getPrepaidBalanceAlertSettingsAsync>>;
  initialContractOverrides?: Awaited<ReturnType<typeof getPrepaidReplenishmentContractOverridesAsync>>;
}

type SettingsLoadState = 'not-loaded' | 'loading' | 'loaded' | 'failed';
type ReplenishmentTier = 'notify' | 'draft' | 'auto_issue';
type ContractOverride = {
  clientContractId: string;
  contractName: string;
  prepaidReplenishmentTier: ReplenishmentTier | null;
  prepaidCreditReplenishmentAmount: number | null;
  prepaidBucketReplenishmentMinutes: number | null;
  prepaidReplenishmentHorizonDays: number | null;
};

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const isUsableSettingsResult = (value: unknown): value is {
  prepaidCreditAlertThreshold: number | null;
  prepaidCreditAlertCurrencyCode: string | null;
  bucketUsageAlertPercent: number | null;
  notifyClientOnPrepaidAlert: boolean;
  prepaidReplenishmentTier?: ReplenishmentTier;
  prepaidCreditReplenishmentAmount?: number | null;
  prepaidBucketReplenishmentMinutes?: number | null;
  prepaidReplenishmentHorizonDays?: number;
  defaultCurrencyCode?: string;
} => {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  const threshold = result.prepaidCreditAlertThreshold;
  const currency = result.prepaidCreditAlertCurrencyCode;
  const bucketPercent = result.bucketUsageAlertPercent;
  const defaultCurrency = result.defaultCurrencyCode;

  const validThreshold =
    threshold === null || (typeof threshold === 'number' && Number.isInteger(threshold) && threshold > 0);
  const validCurrency = currency === null || (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency));
  const validBucketPercent =
    bucketPercent === null ||
    (typeof bucketPercent === 'number' && Number.isInteger(bucketPercent) && bucketPercent >= 1 && bucketPercent <= 100);
  const validDefaultCurrency =
    defaultCurrency === undefined || (typeof defaultCurrency === 'string' && /^[A-Z]{3}$/.test(defaultCurrency));
  const validReplenishmentTier =
    result.prepaidReplenishmentTier === undefined ||
    result.prepaidReplenishmentTier === 'notify' ||
    result.prepaidReplenishmentTier === 'draft' ||
    result.prepaidReplenishmentTier === 'auto_issue';
  const validReplenishmentAmount =
    result.prepaidCreditReplenishmentAmount === undefined ||
    result.prepaidCreditReplenishmentAmount === null ||
    (typeof result.prepaidCreditReplenishmentAmount === 'number' &&
      Number.isInteger(result.prepaidCreditReplenishmentAmount) &&
      result.prepaidCreditReplenishmentAmount > 0);
  const validBucketReplenishmentMinutes =
    result.prepaidBucketReplenishmentMinutes === undefined ||
    result.prepaidBucketReplenishmentMinutes === null ||
    (typeof result.prepaidBucketReplenishmentMinutes === 'number' &&
      Number.isInteger(result.prepaidBucketReplenishmentMinutes) &&
      result.prepaidBucketReplenishmentMinutes > 0);
  const validReplenishmentHorizon =
    result.prepaidReplenishmentHorizonDays === undefined ||
    (typeof result.prepaidReplenishmentHorizonDays === 'number' &&
      Number.isInteger(result.prepaidReplenishmentHorizonDays) &&
      result.prepaidReplenishmentHorizonDays >= 0 &&
      result.prepaidReplenishmentHorizonDays <= 3650);

  return (
    validThreshold &&
    validCurrency &&
    (threshold === null) === (currency === null) &&
    validBucketPercent &&
    typeof result.notifyClientOnPrepaidAlert === 'boolean' &&
    validReplenishmentTier &&
    validReplenishmentAmount &&
    validBucketReplenishmentMinutes &&
    validReplenishmentHorizon &&
    validDefaultCurrency
  );
};

/**
 * Per-client prepaid balance alert policy. Saving only persists the policy;
 * the daily 09:00 UTC scan evaluates it.
 */
const ClientPrepaidBalanceAlertSettings: React.FC<ClientPrepaidBalanceAlertSettingsProps> = ({
  clientId,
  defaultCurrencyCode,
  initialSettings,
  initialContractOverrides,
}) => {
  const { t } = useTranslation('msp/clients');
  const initialSettingsRef = React.useRef(initialSettings);
  const initialOverridesRef = React.useRef(initialContractOverrides);

  const [settingsLoadState, setSettingsLoadState] = useState<SettingsLoadState>('not-loaded');
  const [loadedClientId, setLoadedClientId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [creditEnabled, setCreditEnabled] = useState(false);
  const [creditAmount, setCreditAmount] = useState('');
  const [creditCurrency, setCreditCurrency] = useState(defaultCurrencyCode || 'USD');
  const [bucketEnabled, setBucketEnabled] = useState(false);
  const [bucketPercent, setBucketPercent] = useState('');
  const [notifyClient, setNotifyClient] = useState(false);
  const [replenishmentTier, setReplenishmentTier] = useState<ReplenishmentTier>('draft');
  const [creditReplenishmentAmount, setCreditReplenishmentAmount] = useState('');
  const [bucketReplenishmentMinutes, setBucketReplenishmentMinutes] = useState('');
  const [replenishmentHorizonDays, setReplenishmentHorizonDays] = useState('30');
  const [fieldErrors, setFieldErrors] = useState<{ credit?: string; bucket?: string }>({});
  const [contractOverrides, setContractOverrides] = useState<ContractOverride[]>([]);
  const [selectedContractId, setSelectedContractId] = useState('');
  const [contractTier, setContractTier] = useState<ReplenishmentTier | 'inherit'>('inherit');
  const [contractBucketMinutes, setContractBucketMinutes] = useState('');
  const [contractHorizonDays, setContractHorizonDays] = useState('30');
  const [savingContract, setSavingContract] = useState(false);

  useEffect(() => {
    if (!clientId) {
      setLoadedClientId(null);
      setSettingsLoadState('failed');
      return;
    }
    let cancelled = false;
    setLoadedClientId(null);
    setSettingsLoadState('loading');
    (async () => {
      try {
        const [result, contractResult] = await Promise.all([
          consumeInitial(initialSettingsRef, () => getPrepaidBalanceAlertSettingsAsync(clientId)),
          consumeInitial(initialOverridesRef, () => getPrepaidReplenishmentContractOverridesAsync(clientId)),
        ]);
        if (cancelled) return;
        if (isReturnedActionError(result)) {
          handleError(result, t('clientPrepaidBalanceAlertSettings.loadError', { defaultValue: 'Failed to load prepaid balance alert settings' }));
          setLoadedClientId(null);
          setSettingsLoadState('failed');
          return;
        }
        if (!isUsableSettingsResult(result)) {
          handleError(
            new Error('Prepaid balance alert settings returned an unusable result'),
            t('clientPrepaidBalanceAlertSettings.loadError', { defaultValue: 'Failed to load prepaid balance alert settings' })
          );
          setLoadedClientId(null);
          setSettingsLoadState('failed');
          return;
        }
        const hasPolicy =
          result.prepaidCreditAlertThreshold != null || result.bucketUsageAlertPercent != null;
        // Minor-unit conversion must use the saved alert currency (which may
        // have a different fraction digit count than the client default, e.g.
        // JPY 0 vs USD 2); otherwise the displayed value corrupts on re-save.
        const alertCurrency =
          result.prepaidCreditAlertCurrencyCode || result.defaultCurrencyCode || defaultCurrencyCode || 'USD';
        const fractionDigits = currencyFractionDigits(alertCurrency);
        setCreditEnabled(result.prepaidCreditAlertThreshold != null);
        setCreditAmount(
          result.prepaidCreditAlertThreshold != null
            ? (result.prepaidCreditAlertThreshold / 10 ** fractionDigits).toFixed(fractionDigits)
            : ''
        );
        setCreditCurrency(alertCurrency);
        setBucketEnabled(result.bucketUsageAlertPercent != null);
        setBucketPercent(result.bucketUsageAlertPercent != null ? String(result.bucketUsageAlertPercent) : '');
        setNotifyClient(result.notifyClientOnPrepaidAlert && hasPolicy);
        setReplenishmentTier(result.prepaidReplenishmentTier ?? 'draft');
        setCreditReplenishmentAmount(
          result.prepaidCreditReplenishmentAmount != null
            ? (result.prepaidCreditReplenishmentAmount / 10 ** fractionDigits).toFixed(fractionDigits)
            : ''
        );
        setBucketReplenishmentMinutes(
          result.prepaidBucketReplenishmentMinutes != null ? String(result.prepaidBucketReplenishmentMinutes) : ''
        );
        setReplenishmentHorizonDays(String(result.prepaidReplenishmentHorizonDays ?? 30));
        const overrides = Array.isArray(contractResult) ? contractResult as ContractOverride[] : [];
        setContractOverrides(overrides);
        if (overrides.length > 0) {
          const first = overrides[0];
          setSelectedContractId(first.clientContractId);
          setContractTier(first.prepaidReplenishmentTier ?? 'inherit');
          setContractBucketMinutes(first.prepaidBucketReplenishmentMinutes == null ? '' : String(first.prepaidBucketReplenishmentMinutes));
          setContractHorizonDays(String(first.prepaidReplenishmentHorizonDays ?? 30));
        }
        setLoadedClientId(clientId);
        setSettingsLoadState('loaded');
      } catch (error) {
        if (!cancelled) {
          handleError(error, t('clientPrepaidBalanceAlertSettings.loadError', { defaultValue: 'Failed to load prepaid balance alert settings' }));
          setLoadedClientId(null);
          setSettingsLoadState('failed');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId]);

  const parseCreditMinorUnits = (): number | null => {
    if (!creditEnabled) return null;
    const value = parseFloat(creditAmount);
    if (!Number.isFinite(value) || value <= 0) return null;
    const fractionDigits = currencyFractionDigits(creditCurrency);
    const minorUnits = Math.round(value * 10 ** fractionDigits);
    return minorUnits > 0 ? minorUnits : null;
  };

  const parseCreditReplenishmentMinorUnits = (): number | null => {
    if (!creditEnabled) return null;
    const value = Number(creditReplenishmentAmount);
    const fractionDigits = currencyFractionDigits(creditCurrency);
    const factor = 10 ** fractionDigits;
    if (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(Math.round(value * factor))) return null;
    // Reject precision that the selected currency cannot represent instead of
    // silently rounding an operator's invoice amount.
    if (Math.abs(value * factor - Math.round(value * factor)) > 1e-8) return null;
    return Math.round(value * factor);
  };

  const validate = (): boolean => {
    const errors: { credit?: string; bucket?: string } = {};
    if (creditEnabled) {
      const minorUnits = parseCreditMinorUnits();
      if (minorUnits == null) {
        errors.credit = t('clientPrepaidBalanceAlertSettings.creditAmountError', {
          defaultValue: 'Enter a positive credit threshold',
        });
      }
    }
    if (bucketEnabled) {
      const value = bucketPercent.trim();
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) {
        errors.bucket = t('clientPrepaidBalanceAlertSettings.percentRangeError', {
          defaultValue: 'Enter a whole number from 1 to 100',
        });
      }
    }
    if (replenishmentTier !== 'notify') {
      if (creditEnabled && parseCreditReplenishmentMinorUnits() == null) {
        errors.credit = t('clientPrepaidBalanceAlertSettings.replenishmentAmountError', {
          defaultValue: 'Enter a positive credit top-up amount in the selected currency',
        });
      }
      if (bucketEnabled && (!/^\d+$/.test(bucketReplenishmentMinutes.trim()) || Number(bucketReplenishmentMinutes) <= 0)) {
        errors.bucket = t('clientPrepaidBalanceAlertSettings.replenishmentMinutesError', {
          defaultValue: 'Enter a positive whole number of minutes',
        });
      }
      if (!/^\d+$/.test(replenishmentHorizonDays.trim()) || Number(replenishmentHorizonDays) > 3650) {
        errors.bucket = t('clientPrepaidBalanceAlertSettings.replenishmentHorizonError', {
          defaultValue: 'Enter a number of days from 0 to 3650',
        });
      }
    }
    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const isBucketPercentValid =
    !bucketEnabled ||
    (/^\d+$/.test(bucketPercent.trim()) && Number(bucketPercent) >= 1 && Number(bucketPercent) <= 100);
  const replenishmentAmountIsValid =
    replenishmentTier === 'notify' ||
    (!creditEnabled || parseCreditReplenishmentMinorUnits() != null);
  const bucketReplenishmentMinutesIsValid =
    replenishmentTier === 'notify' ||
    (!bucketEnabled || (/^\d+$/.test(bucketReplenishmentMinutes.trim()) && Number(bucketReplenishmentMinutes) > 0));
  const replenishmentHorizonIsValid =
    /^\d+$/.test(replenishmentHorizonDays.trim()) && Number(replenishmentHorizonDays) <= 3650;
  const formIsValid =
    (!creditEnabled || parseCreditMinorUnits() != null) &&
    isBucketPercentValid &&
    replenishmentAmountIsValid &&
    bucketReplenishmentMinutesIsValid &&
    replenishmentHorizonIsValid;
  const showCreditError = creditEnabled && creditAmount.trim() !== '' && parseCreditMinorUnits() == null;
  const showBucketError = bucketEnabled && bucketPercent.trim() !== '' && !isBucketPercentValid;
  const settingsLoadedForClient = settingsLoadState === 'loaded' && loadedClientId === clientId;

  const handleSave = async () => {
    if (!settingsLoadedForClient || saving || !formIsValid || !validate()) return;
    setSaving(true);
    try {
      const input: PrepaidBalanceAlertSettingsInput = {
        clientId,
        prepaidCreditAlertThreshold: parseCreditMinorUnits(),
        prepaidCreditAlertCurrencyCode: creditEnabled ? creditCurrency : null,
        bucketUsageAlertPercent: bucketEnabled ? parseInt(bucketPercent, 10) : null,
        prepaidReplenishmentTier: anyAlertEnabled ? replenishmentTier : 'notify',
        prepaidCreditReplenishmentAmount:
          anyAlertEnabled && replenishmentTier !== 'notify' && creditEnabled ? parseCreditReplenishmentMinorUnits() : null,
        prepaidBucketReplenishmentMinutes:
          anyAlertEnabled && replenishmentTier !== 'notify' && bucketEnabled ? Number(bucketReplenishmentMinutes) : null,
        prepaidReplenishmentHorizonDays: Number(replenishmentHorizonDays),
        // Client opt-in only makes sense while at least one alert type is
        // enabled; the server also forces this off when both are disabled.
        notifyClientOnPrepaidAlert: anyAlertEnabled && notifyClient,
      };
      const result = await updatePrepaidBalanceAlertSettingsAsync(input);
      if (isReturnedActionError(result)) {
        throw result;
      }
      toast.success(t('clientPrepaidBalanceAlertSettings.saveSuccess', { defaultValue: 'Prepaid balance alert settings saved' }));
    } catch (error) {
      const message =
        getErrorMessage(error) ||
        t('clientPrepaidBalanceAlertSettings.saveError', { defaultValue: 'Failed to save prepaid balance alert settings' });
      handleError(error, message);
    } finally {
      setSaving(false);
    }
  };

  const selectContractOverride = (clientContractId: string) => {
    const override = contractOverrides.find((item) => item.clientContractId === clientContractId);
    if (!override) return;
    setSelectedContractId(clientContractId);
    setContractTier(override.prepaidReplenishmentTier ?? 'inherit');
    setContractBucketMinutes(override.prepaidBucketReplenishmentMinutes == null ? '' : String(override.prepaidBucketReplenishmentMinutes));
    setContractHorizonDays(String(override.prepaidReplenishmentHorizonDays ?? 30));
  };

  const handleContractOverrideSave = async () => {
    if (!selectedContractId || savingContract) return;
    setSavingContract(true);
    try {
      const result = await updatePrepaidReplenishmentContractOverrideAsync({
        clientId,
        clientContractId: selectedContractId,
        prepaidReplenishmentTier: contractTier === 'inherit' ? null : contractTier,
        // Credit alerts observe one client-wide ledger and therefore always
        // use the client policy. Contract overrides apply to bucket subjects.
        prepaidCreditReplenishmentAmount: null,
        prepaidBucketReplenishmentMinutes: contractTier === 'inherit' ? null : (contractBucketMinutes.trim() === '' ? null : Number(contractBucketMinutes)),
        prepaidReplenishmentHorizonDays: contractTier === 'inherit' ? null : Number(contractHorizonDays),
      });
      if (isReturnedActionError(result)) throw result;
      toast.success(t('clientPrepaidBalanceAlertSettings.contractSaveSuccess', { defaultValue: 'Contract replenishment policy saved' }));
    } catch (error) {
      handleError(error, t('clientPrepaidBalanceAlertSettings.contractSaveError', { defaultValue: 'Failed to save contract replenishment policy' }));
    } finally {
      setSavingContract(false);
    }
  };

  const anyAlertEnabled = creditEnabled || bucketEnabled;

  if (!settingsLoadedForClient) {
    return (
      <div className="mt-block">
        <div>
          <div className="text-base mb-block font-medium text-[rgb(var(--color-text-900))]">
            {t('clientPrepaidBalanceAlertSettings.title', { defaultValue: 'Prepaid balance alerts' })}
          </div>
          <div className="space-y-field">
            <p className="text-sm text-muted-foreground">
              {t('clientPrepaidBalanceAlertSettings.scheduleHelp', {
                defaultValue: 'Checks run daily at 09:00 UTC. Saving does not send anything immediately.',
              })}
            </p>
            {settingsLoadState === 'failed' && (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                {t('clientPrepaidBalanceAlertSettings.loadError', {
                  defaultValue: 'Failed to load prepaid balance alert settings',
                })}
              </p>
            )}
            <FormActions
              id="prepaid-balance-alert-settings"
              saveId="save-prepaid-balance-alert-settings"
              mode="edit"
              saveDisabled
              className="justify-start"
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mt-field">
      <div>
        <div className="text-base mb-block font-medium text-[rgb(var(--color-text-900))]">
          {t('clientPrepaidBalanceAlertSettings.title', { defaultValue: 'Prepaid balance alerts' })}
        </div>
        <div className="space-y-field">
          <p className="text-sm text-muted-foreground">
            {t('clientPrepaidBalanceAlertSettings.scheduleHelp', {
              defaultValue: 'Checks run daily at 09:00 UTC. Saving does not send anything immediately.',
            })}
          </p>

          {/* Credit alert controls */}
          <div className="flex items-center space-x-toolbar">
            <Switch
              id="enable-prepaid-credit-alert"
              checked={creditEnabled}
              onCheckedChange={(checked) => {
                setCreditEnabled(checked);
                setFieldErrors((prev) => ({ ...prev, credit: undefined }));
              }}
            />
            <div className="space-y-label">
              <Label htmlFor="enable-prepaid-credit-alert">
                {t('clientPrepaidBalanceAlertSettings.creditSwitch', { defaultValue: 'Prepaid credit alerts' })}
              </Label>
              <p className="text-sm text-muted-foreground">
                {t('clientPrepaidBalanceAlertSettings.creditSwitchHelp', {
                  defaultValue: 'Alert when available prepaid credit drops below the configured threshold',
                })}
              </p>
            </div>
          </div>

          {creditEnabled && (
            <div className="ml-indent space-y-field">
              <div className="space-y-label">
                <Label htmlFor="prepaid-credit-threshold">
                  {t('clientPrepaidBalanceAlertSettings.creditThreshold', { defaultValue: 'Credit threshold' })}
                </Label>
                <CurrencyInput
                  id="prepaid-credit-threshold"
                  className="max-w-xs"
                  currencyCode={creditCurrency}
                  min={0}
                  value={textToNumber(creditAmount)}
                  onChange={(value) => {
                    setCreditAmount(numberToText(value));
                    setFieldErrors((prev) => ({ ...prev, credit: undefined }));
                  }}
                />
                <p className="text-sm text-muted-foreground">
                  {t('clientPrepaidBalanceAlertSettings.creditThresholdHelp', {
                    defaultValue: 'Remaining prepaid credit that triggers an alert',
                  })}
                </p>
                {(fieldErrors.credit || showCreditError) && (
                  <p className="text-sm text-red-600">
                    {fieldErrors.credit || t('clientPrepaidBalanceAlertSettings.creditAmountError', {
                      defaultValue: 'Enter a positive credit threshold',
                    })}
                  </p>
                )}
              </div>
              <div className="space-y-field">
                <CurrencyPicker
                  id="prepaid-credit-currency"
                  label={t('clientPrepaidBalanceAlertSettings.creditCurrency', { defaultValue: 'Currency' })}
                  value={creditCurrency}
                  onValueChange={setCreditCurrency}
                />
              </div>
            </div>
          )}

          {/* Bucket alert controls */}
          <div className="flex items-center space-x-toolbar">
            <Switch
              id="enable-prepaid-bucket-alert"
              checked={bucketEnabled}
              onCheckedChange={(checked) => {
                setBucketEnabled(checked);
                setFieldErrors((prev) => ({ ...prev, bucket: undefined }));
              }}
            />
            <div className="space-y-label">
              <Label htmlFor="enable-prepaid-bucket-alert">
                {t('clientPrepaidBalanceAlertSettings.bucketSwitch', { defaultValue: 'Bucket usage alerts' })}
              </Label>
              <p className="text-sm text-muted-foreground">
                {t('clientPrepaidBalanceAlertSettings.bucketSwitchHelp', {
                  defaultValue: 'Alert when a prepaid hour bucket reaches the configured consumption',
                })}
              </p>
            </div>
          </div>

          {bucketEnabled && (
            <div className="ml-indent space-y-label">
              <Label htmlFor="prepaid-bucket-percent">
                {t('clientPrepaidBalanceAlertSettings.bucketPercent', { defaultValue: 'Consumption threshold (%)' })}
              </Label>
              <NumericInput
                id="prepaid-bucket-percent"
                className="max-w-xs"
                maxDecimals={0}
                min={1}
                max={100}
                value={textToNumber(bucketPercent)}
                onChange={(value) => {
                  setBucketPercent(numberToText(value));
                  setFieldErrors((prev) => ({ ...prev, bucket: undefined }));
                }}
              />
              <p className="text-sm text-muted-foreground">
                {t('clientPrepaidBalanceAlertSettings.bucketPercentHelp', {
                  defaultValue: 'Percentage of bucket capacity that triggers an alert',
                })}
              </p>
              {(fieldErrors.bucket || showBucketError) && (
                <p className="text-sm text-red-600">
                  {fieldErrors.bucket || t('clientPrepaidBalanceAlertSettings.percentRangeError', {
                    defaultValue: 'Enter a whole number from 1 to 100',
                  })}
                </p>
              )}
            </div>
          )}

          {/* Replenishment action controls share the alert episode and scan. */}
          {anyAlertEnabled && (
            <div className="ml-indent space-y-field rounded-md border p-tile">
              <CustomSelect
                id="prepaid-replenishment-tier"
                label={t('clientPrepaidBalanceAlertSettings.replenishmentTier', { defaultValue: 'When an alert fires' })}
                value={replenishmentTier}
                onValueChange={(value) => setReplenishmentTier(value as ReplenishmentTier)}
                options={[
                  { value: 'notify', label: t('clientPrepaidBalanceAlertSettings.replenishmentNotifyOnly', { defaultValue: 'Notify only' }) },
                  { value: 'draft', label: t('clientPrepaidBalanceAlertSettings.replenishmentDraft', { defaultValue: 'Draft a top-up invoice and notify' }) },
                  { value: 'auto_issue', label: t('clientPrepaidBalanceAlertSettings.replenishmentAutoIssue', { defaultValue: 'Draft and issue a top-up invoice' }) },
                ]}
              />
              {replenishmentTier !== 'notify' && (
                <>
                  {creditEnabled && (
                    <div className="space-y-label">
                    <Label htmlFor="prepaid-replenishment-amount">
                      {t('clientPrepaidBalanceAlertSettings.replenishmentAmount', { defaultValue: 'Credit top-up amount' })}
                    </Label>
                    <CurrencyInput
                      id="prepaid-replenishment-amount"
                      className="max-w-xs"
                      currencyCode={creditCurrency}
                      min={0}
                      value={textToNumber(creditReplenishmentAmount)}
                      onChange={(value) => setCreditReplenishmentAmount(numberToText(value))}
                    />
                    <p className="text-sm text-muted-foreground">
                      {t('clientPrepaidBalanceAlertSettings.replenishmentAmountHelp', {
                        defaultValue: 'Amount in the selected currency. Bucket alerts use the minutes below.',
                      })}
                    </p>
                    </div>
                  )}
                  {bucketEnabled && (
                    <div className="space-y-label">
                      <Label htmlFor="prepaid-bucket-replenishment-minutes">
                        {t('clientPrepaidBalanceAlertSettings.replenishmentMinutes', { defaultValue: 'Bucket top-up minutes' })}
                      </Label>
                      <NumericInput
                        id="prepaid-bucket-replenishment-minutes"
                        className="max-w-xs"
                        maxDecimals={0}
                        min={1}
                        value={textToNumber(bucketReplenishmentMinutes)}
                        onChange={(value) => setBucketReplenishmentMinutes(numberToText(value))}
                      />
                    </div>
                  )}
                  <div className="space-y-label">
                    <Label htmlFor="prepaid-replenishment-horizon">
                      {t('clientPrepaidBalanceAlertSettings.replenishmentHorizon', { defaultValue: 'Skip top-ups within this many days of contract end' })}
                    </Label>
                    <NumericInput
                      id="prepaid-replenishment-horizon"
                      className="max-w-xs"
                      maxDecimals={0}
                      min={0}
                      max={3650}
                      value={textToNumber(replenishmentHorizonDays)}
                      onChange={(value) => setReplenishmentHorizonDays(numberToText(value))}
                    />
                  </div>
                </>
              )}
            </div>
          )}

          {bucketEnabled && contractOverrides.length > 0 && (
            <div className="ml-indent space-y-field rounded-md border p-tile">
              <div className="text-sm font-medium">
                {t('clientPrepaidBalanceAlertSettings.contractOverrideTitle', { defaultValue: 'Contract replenishment override' })}
              </div>
              <CustomSelect
                id="prepaid-replenishment-contract"
                label={t('clientPrepaidBalanceAlertSettings.contractOverrideContract', { defaultValue: 'Contract' })}
                value={selectedContractId}
                onValueChange={selectContractOverride}
                options={contractOverrides.map((item) => ({ value: item.clientContractId, label: item.contractName }))}
              />
              <CustomSelect
                id="prepaid-contract-replenishment-tier"
                label={t('clientPrepaidBalanceAlertSettings.replenishmentTier', { defaultValue: 'When an alert fires' })}
                value={contractTier}
                onValueChange={(value) => setContractTier(value as ReplenishmentTier | 'inherit')}
                options={[
                  { value: 'inherit', label: t('clientPrepaidBalanceAlertSettings.contractOverrideInherit', { defaultValue: 'Use client default' }) },
                  { value: 'notify', label: t('clientPrepaidBalanceAlertSettings.replenishmentNotifyOnly', { defaultValue: 'Notify only' }) },
                  { value: 'draft', label: t('clientPrepaidBalanceAlertSettings.replenishmentDraft', { defaultValue: 'Draft a top-up invoice and notify' }) },
                  { value: 'auto_issue', label: t('clientPrepaidBalanceAlertSettings.replenishmentAutoIssue', { defaultValue: 'Draft and issue a top-up invoice' }) },
                ]}
              />
              {contractTier !== 'inherit' && contractTier !== 'notify' && (
                <>
                  <NumericInput
                    aria-label={t('clientPrepaidBalanceAlertSettings.replenishmentMinutes', { defaultValue: 'Bucket top-up minutes' })}
                    placeholder={t('clientPrepaidBalanceAlertSettings.replenishmentMinutes', { defaultValue: 'Bucket top-up minutes' })}
                    maxDecimals={0}
                    min={0}
                    value={textToNumber(contractBucketMinutes)}
                    onChange={(value) => setContractBucketMinutes(numberToText(value))}
                  />
                  <NumericInput
                    aria-label={t('clientPrepaidBalanceAlertSettings.replenishmentHorizon', { defaultValue: 'Skip top-ups within this many days of contract end' })}
                    maxDecimals={0}
                    min={0}
                    value={textToNumber(contractHorizonDays)}
                    onChange={(value) => setContractHorizonDays(numberToText(value))}
                  />
                </>
              )}
              <Button id="save-prepaid-contract-replenishment" onClick={handleContractOverrideSave} disabled={savingContract}>
                {savingContract ? t('common:actions.saving') : t('clientPrepaidBalanceAlertSettings.saveContractOverride', { defaultValue: 'Save contract override' })}
              </Button>
            </div>
          )}

          {/* Client routing opt-in */}
          <div className={anyAlertEnabled ? 'flex items-center space-x-toolbar' : 'flex items-center space-x-toolbar opacity-50 pointer-events-none'}>
            <Switch
              id="prepaid-alert-notify-client"
              checked={notifyClient && anyAlertEnabled}
              onCheckedChange={setNotifyClient}
              disabled={!anyAlertEnabled}
            />
            <div className="space-y-label">
              <Label htmlFor="prepaid-alert-notify-client">
                {t('clientPrepaidBalanceAlertSettings.notifyClient', { defaultValue: 'Also email the client billing recipient' })}
              </Label>
              <p className="text-sm text-muted-foreground">
                {t('clientPrepaidBalanceAlertSettings.notifyClientHelp', {
                  defaultValue: 'Sends the alert to the client\u2019s canonical invoice billing recipient',
                })}
              </p>
            </div>
          </div>

          <FormActions
            id="prepaid-balance-alert-settings"
            saveId="save-prepaid-balance-alert-settings"
            mode="edit"
            isSaving={saving}
            saveDisabled={!settingsLoadedForClient || !formIsValid}
            onSave={handleSave}
            className="justify-start"
          />
        </div>
      </div>
    </div>
  );
};

export default ClientPrepaidBalanceAlertSettings;
