import React from 'react';
import { SettingsField, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import CustomSelect from "@alga-psa/ui/components/CustomSelect";
import toast from 'react-hot-toast';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { updateDefaultBillingSettings } from "../../../actions/billingSettingsActions";
import type { BillingSettings } from "../../../actions/billingSettingsActions";
import { useDefaultBillingSettings } from "./DefaultBillingSettingsProvider";

const ZeroDollarInvoiceSettings = (): React.JSX.Element => {
  const { t } = useTranslation('msp/billing-settings');
  // One read for the whole General tab; on its own, this card still loads for itself.
  const { load: loadBillingSettings, applySaved } = useDefaultBillingSettings();
  const [settings, setSettings] = React.useState<BillingSettings>({
    zeroDollarInvoiceHandling: 'normal',
    suppressZeroDollarInvoices: false
  });

  React.useEffect(() => {
    const loadSettings = async () => {
      try {
        const currentSettings = await loadBillingSettings();
        setSettings(currentSettings);
      } catch (error) {
        handleError(error, t('general.zeroDollar.errors.load', { defaultValue: 'Failed to load settings' }));
      }
    };

    loadSettings();
  }, [loadBillingSettings]);

  const handleHandlingChange = async (value: string) => {
    try {
      const newSettings = {
        ...settings,
        zeroDollarInvoiceHandling: value as 'normal' | 'finalized',
      };
      const result = await updateDefaultBillingSettings({
        zeroDollarInvoiceHandling: newSettings.zeroDollarInvoiceHandling,
      });
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
        return;
      }
      if (result.success) {
        setSettings(newSettings);
        applySaved({ zeroDollarInvoiceHandling: newSettings.zeroDollarInvoiceHandling });
        toast.success(t('general.zeroDollar.toast.updated', {
          defaultValue: 'Zero-dollar invoice settings have been updated.'
        }));
      }
    } catch (error) {
      handleError(error, t('general.zeroDollar.errors.save', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handleSuppressionChange = async (checked: boolean) => {
    try {
      const newSettings = {
        ...settings,
        suppressZeroDollarInvoices: checked,
      };
      const result = await updateDefaultBillingSettings({ suppressZeroDollarInvoices: checked });
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
        return;
      }
      if (result.success) {
        setSettings(newSettings);
        applySaved({ suppressZeroDollarInvoices: checked });
        toast.success(t('general.zeroDollar.toast.updated', {
          defaultValue: 'Zero-dollar invoice settings have been updated.'
        }));
      }
    } catch (error) {
      handleError(error, t('general.zeroDollar.errors.save', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handlingOptions = [
    {
      value: 'normal',
      label: t('general.zeroDollar.options.draft', { defaultValue: 'Create as draft' })
    },
    {
      value: 'finalized',
      label: t('general.zeroDollar.options.finalized', { defaultValue: 'Create and finalize' })
    }
  ];

  return (
    <div className="space-y-field">
      <SettingsField
        help={t('general.zeroDollar.fields.handling.help', {
          defaultValue: 'Choose how zero-dollar invoices should be handled when generated'
        })}
      >
        <CustomSelect
          id="zero-dollar-invoice-handling"
          options={handlingOptions}
          value={settings.zeroDollarInvoiceHandling}
          onValueChange={handleHandlingChange}
          placeholder={t('general.zeroDollar.fields.handling.placeholder', {
            defaultValue: 'Select handling option'
          })}
          label={t('general.zeroDollar.fields.handling.label', {
            defaultValue: 'Invoice handling'
          })}
          className="!w-fit"
          containerClassName="mb-0"
        />
      </SettingsField>

      <SettingsSwitchField
        id="suppress"
        checked={settings.suppressZeroDollarInvoices}
        onCheckedChange={handleSuppressionChange}
        label={t('general.zeroDollar.fields.suppress.label', { defaultValue: 'Suppress empty invoices' })}
        help={t('general.zeroDollar.fields.suppress.help', {
          defaultValue: 'Skip creation of invoices with no line items'
        })}
      />
    </div>
  );
};

export default ZeroDollarInvoiceSettings;
