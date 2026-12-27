'use client';

import React from 'react';
import { SettingsField } from '@alga-psa/ui/components/SettingsSection';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import toast from 'react-hot-toast';
import { getErrorMessage, handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { DEFAULT_PAYMENT_TERMS } from '@alga-psa/shared/billingClients/paymentPreferences';
import { builtInTerms } from '@alga-psa/shared/billingClients/paymentTermRules';
import { PaymentTermEditor } from './PaymentTermEditor';
import { LegacyPaymentTermsMapper } from './LegacyPaymentTermsMapper';
import {
  getBillingPaymentTerms,
  getUnrecognizedPaymentTerms,
  updateDefaultBillingSettings,
} from '../../../actions/billingSettingsActions';
import { paymentTermsOptions } from '@alga-psa/shared/billingClients/paymentPreferenceOptions';
import type { UnrecognizedPaymentTermSummary } from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { useDefaultBillingSettings } from './DefaultBillingSettingsProvider';

/**
 * Tenant default payment terms: used for new invoices when neither the client
 * nor its billing profile holds a recognised term. Not set resolves to Net 30,
 * so the select shows `defaultPaymentTerms ?? 'net_30'`.
 *
 * Saves only its own key (partial-update contract). Changing the default never
 * rewrites existing clients, profiles or issued invoices.
 */
const DefaultPaymentTermsSettings = (): React.JSX.Element => {
  const { t } = useTranslation('msp/billing-settings');
  const { t: tBilling } = useTranslation('features/billing');
  // One read for the whole General tab; on its own, this card still loads for itself.
  const { load: loadBillingSettings, applySaved } = useDefaultBillingSettings();
  const [terms, setTerms] = React.useState<string>(DEFAULT_PAYMENT_TERMS);
  const [catalog, setCatalog] = React.useState(builtInTerms);
  const [unrecognized, setUnrecognized] = React.useState<UnrecognizedPaymentTermSummary[]>([]);
  const [loadError, setLoadError] = React.useState(false);

  React.useEffect(() => {
    // The load can settle after the section unmounts (tab switch, navigation); drop it then.
    let cancelled = false;
    const loadSettings = async () => {
      try {
        const [settings, options, legacy] = await Promise.all([
          loadBillingSettings(),
          getBillingPaymentTerms(),
          getUnrecognizedPaymentTerms(),
        ]);
        if (cancelled) return;
        if (isActionPermissionError(settings) || isActionMessageError(settings)) {
          handleError(new Error(getErrorMessage(settings)), t('general.paymentTerms.errors.load', { defaultValue: 'Failed to load settings' }));
          setLoadError(true);
          return;
        }
        if (!Array.isArray(options)) throw new Error(getErrorMessage(options));
        setCatalog(options);
        setTerms(settings.defaultPaymentTerms ?? DEFAULT_PAYMENT_TERMS);
        if (Array.isArray(legacy)) {
          setUnrecognized(legacy);
        } else if (legacy && (isActionPermissionError(legacy) || isActionMessageError(legacy))) {
          handleError(new Error(getErrorMessage(legacy)), t('general.paymentTerms.errors.load', { defaultValue: 'Failed to load settings' }));
        }
      } catch (error) {
        if (cancelled) return;
        setLoadError(true);
        handleError(error, t('general.paymentTerms.errors.load', { defaultValue: 'Failed to load settings' }));
      }
    };
    void loadSettings();
    return () => {
      cancelled = true;
    };
    // Load once: `t` identity may change per render and must not re-trigger the
    // load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadBillingSettings]);

  const save = async () => {
    try {
      const result = await updateDefaultBillingSettings({ defaultPaymentTerms: terms || null });
      if (isActionPermissionError(result) || isActionMessageError(result)) {
        handleError(new Error(getErrorMessage(result)), t('general.paymentTerms.errors.save', { defaultValue: 'Failed to save settings' }));
        return;
      }
      if ('actionError' in result) {
        handleError(result.actionError, t('general.paymentTerms.errors.invalid', { defaultValue: 'Choose a valid payment term.' }));
        return;
      }
      if (result.success) {
        applySaved({ defaultPaymentTerms: terms || null });
        toast.success(t('general.paymentTerms.toast.updated', { defaultValue: 'Default payment terms have been updated.' }));
      }
    } catch (error) {
      handleError(error, t('general.paymentTerms.errors.save', { defaultValue: 'Failed to save settings' }));
    }
  };

  return (
    <div className="space-y-field">
      <SettingsField
        help={t('general.paymentTerms.fields.terms.help', {
          defaultValue: 'Applies to new invoices only. Existing invoices and clients that already have their own terms keep them.',
        })}
      >
        <CustomSelect
          id="default-payment-terms-select"
          data-automation-id="default-payment-terms-select"
          label={t('general.paymentTerms.fields.terms.label', { defaultValue: 'Payment terms' })}
          options={[...paymentTermsOptions(tBilling, catalog, terms), { value: '', label: tBilling('namedTerms.system') }]}
          value={terms}
          onValueChange={setTerms}
          disabled={loadError}
          containerClassName="mb-0"
        />
      </SettingsField>
      <FormActions
        id="default-payment-terms"
        saveId="save-default-payment-terms"
        mode="edit"
        saveDisabled={loadError}
        onSave={save}
        className="justify-start"
      />
      {!loadError && <PaymentTermEditor catalog={catalog} onChange={setCatalog} />}
      {!loadError && (
        <LegacyPaymentTermsMapper
          catalog={catalog}
          unrecognized={unrecognized}
          onChange={setUnrecognized}
        />
      )}
    </div>
  );
};

export default DefaultPaymentTermsSettings;
