import React from 'react';
import { SettingsField, SettingsRow, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from "@alga-psa/ui/components/Input";
import { Button } from "@alga-psa/ui/components/Button";
import toast from 'react-hot-toast';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { updateDefaultBillingSettings } from "../../../actions/billingSettingsActions";
import type { BillingSettings } from "../../../actions/billingSettingsActions";
import { useDefaultBillingSettings } from "./DefaultBillingSettingsProvider";

const CreditExpirationSettings = (): React.JSX.Element => {
  const { t } = useTranslation('msp/billing-settings');
  // One read for the whole General tab; on its own, this card still loads for itself.
  const { load: loadBillingSettings, applySaved } = useDefaultBillingSettings();
  const [settings, setSettings] = React.useState<BillingSettings>({
    zeroDollarInvoiceHandling: 'normal',
    suppressZeroDollarInvoices: false,
    enableCreditExpiration: true,
    creditExpirationDays: 365,
    creditExpirationNotificationDays: [30, 7, 1]
  });

  const [notificationDays, setNotificationDays] = React.useState<string>('');

  React.useEffect(() => {
    const loadSettings = async () => {
      try {
        const currentSettings = await loadBillingSettings();
        setSettings(currentSettings);
        setNotificationDays(currentSettings.creditExpirationNotificationDays?.join(', ') || '');
      } catch (error) {
        handleError(error, t('general.creditExpiration.errors.load', { defaultValue: 'Failed to load settings' }));
      }
    };

    loadSettings();
  }, [loadBillingSettings]);

  const handleEnableChange = async (checked: boolean) => {
    try {
      const newSettings = {
        ...settings,
        enableCreditExpiration: checked,
      };
      const result = await updateDefaultBillingSettings({ enableCreditExpiration: checked });
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
        return;
      }
      if (result.success) {
        setSettings(newSettings);
        applySaved({ enableCreditExpiration: checked });
        toast.success(t('general.creditExpiration.toast.updated', {
          defaultValue: 'Credit expiration settings have been updated.'
        }));
      }
    } catch (error) {
      handleError(error, t('general.creditExpiration.errors.save', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handleExpirationDaysChange = (days: number | undefined) => {
    if (days !== undefined) {
      setSettings({
        ...settings,
        creditExpirationDays: days
      });
    }
  };

  const handleNotificationDaysChange = (value: string) => {
    setNotificationDays(value);
  };

  const saveSettings = async () => {
    try {
      // Parse notification days from comma-separated string
      const days = notificationDays
        .split(',')
        .map(day => parseInt(day.trim()))
        .filter(day => !isNaN(day) && day >= 0)
        .sort((a, b) => b - a); // Sort in descending order

      const newSettings = {
        ...settings,
        creditExpirationNotificationDays: days
      };

      const result = await updateDefaultBillingSettings({
        enableCreditExpiration: newSettings.enableCreditExpiration,
        creditExpirationDays: newSettings.creditExpirationDays,
        creditExpirationNotificationDays: days,
      });
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
        return;
      }
      if (result.success) {
        setSettings(newSettings);
        applySaved({
          enableCreditExpiration: newSettings.enableCreditExpiration,
          creditExpirationDays: newSettings.creditExpirationDays,
          creditExpirationNotificationDays: days,
        });
        toast.success(t('general.creditExpiration.toast.updated', {
          defaultValue: 'Credit expiration settings have been updated.'
        }));
      }
    } catch (error) {
      handleError(error, t('general.creditExpiration.errors.save', { defaultValue: 'Failed to save settings' }));
    }
  };

  return (
    <div className="space-y-field">
      <SettingsSwitchField
        id="enable-credit-expiration"
        checked={settings.enableCreditExpiration}
        onCheckedChange={handleEnableChange}
        label={t('general.creditExpiration.fields.enabled.label', {
          defaultValue: 'Enable credit expiration'
        })}
        help={t('general.creditExpiration.fields.enabled.help', {
          defaultValue: 'When enabled, credits will expire after the specified period'
        })}
      />

      {settings.enableCreditExpiration && (
        <>
          <SettingsField
            label={t('general.creditExpiration.fields.expirationDays.label', {
              defaultValue: 'Expiration period (days)'
            })}
            htmlFor="expiration-days"
            help={t('general.creditExpiration.fields.expirationDays.help', {
              defaultValue: 'Number of days after which credits will expire'
            })}
          >
            <NumericInput
              id="expiration-days"
              maxDecimals={0}
              min={0}
              value={settings.creditExpirationDays || undefined}
              onChange={handleExpirationDaysChange}
            />
          </SettingsField>

          <SettingsField
            label={t('general.creditExpiration.fields.notificationDays.label', {
              defaultValue: 'Notification days'
            })}
            htmlFor="notification-days"
            help={t('general.creditExpiration.fields.notificationDays.help', {
              defaultValue: 'Days before expiration to send notifications (comma-separated)'
            })}
          >
            <SettingsRow>
              <Input
                id="notification-days"
                value={notificationDays}
                onChange={(e) => handleNotificationDaysChange(e.target.value)}
                placeholder={t('general.creditExpiration.fields.notificationDays.placeholder', {
                  defaultValue: 'e.g., 30, 7, 1'
                })}
                containerClassName="w-short-control"
              />
              <Button onClick={saveSettings} id="save-notification-days">
                {t('common:actions.save')}
              </Button>
            </SettingsRow>
          </SettingsField>
        </>
      )}
    </div>
  );
};

export default CreditExpirationSettings;
