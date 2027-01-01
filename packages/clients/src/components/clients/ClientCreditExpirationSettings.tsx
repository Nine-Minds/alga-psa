import React, { useEffect, useState } from 'react';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Label } from '@alga-psa/ui/components/Label';
import { Button } from '@alga-psa/ui/components/Button';
import toast from 'react-hot-toast';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { consumeInitial } from '../../lib/consumeInitial';
import { getClientContractLineSettingsAsync, updateClientContractLineSettingsAsync } from "../../lib/clientContractLineSettingsClient";

// Local type definition to avoid circular dependency
interface BillingSettings {
  zeroDollarInvoiceHandling?: 'normal' | 'finalized';
  suppressZeroDollarInvoices?: boolean;
  enableCreditExpiration?: boolean;
  creditExpirationDays?: number;
  creditExpirationNotificationDays?: number[];
}

interface ClientCreditExpirationSettingsProps {
  clientId: string;
  /** Preloaded by the billing-setup bundle (null = no client row); absent = fetch. */
  initialSettings?: any | null;
}

const ClientCreditExpirationSettings: React.FC<ClientCreditExpirationSettingsProps> = ({ clientId, initialSettings }) => {
  const { t } = useTranslation('msp/clients');
  const initialSettingsRef = React.useRef(initialSettings);
  const [settings, setSettings] = useState<BillingSettings | null>(null);
  const [useDefault, setUseDefault] = useState(true);
  const [notificationDays, setNotificationDays] = useState<string>('');

  useEffect(() => {
    const loadSettings = async () => {
      try {
        const clientSettings = await consumeInitial(initialSettingsRef, () => getClientContractLineSettingsAsync(clientId));
        if (clientSettings) {
          setSettings(clientSettings);
          setNotificationDays(clientSettings.creditExpirationNotificationDays?.join(', ') || '');
          setUseDefault(false);
        } else {
          setUseDefault(true);
        }
      } catch (error) {
        handleError(error, t('clientCreditExpirationSettings.loadError', { defaultValue: 'Failed to load settings' }));
      }
    };

    loadSettings();
  }, [clientId, t]);

  const handleEnableChange = async (checked: boolean) => {
    if (!settings) return;
    
    try {
      const newSettings: BillingSettings = {
        ...settings,
        enableCreditExpiration: checked,
      };
      const result = await updateClientContractLineSettingsAsync(clientId, newSettings);
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
      } else if (result.success) {
        setSettings(newSettings);
        setUseDefault(false);
        toast.success(t('clientCreditExpirationSettings.updatedSuccess', { defaultValue: 'Credit expiration settings have been updated.' }));
      }
    } catch (error) {
      handleError(error, t('clientCreditExpirationSettings.saveError', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handleExpirationDaysChange = (days: number | undefined) => {
    if (!settings || days === undefined) return;

    setSettings({
      ...settings,
      creditExpirationDays: days
    });
  };

  const handleNotificationDaysChange = (value: string) => {
    setNotificationDays(value);
  };

  const saveExpirationDays = async () => {
    if (!settings) return;
    
    try {
      const newSettings: BillingSettings = {
        ...settings,
        creditExpirationDays: settings.creditExpirationDays
      };
      const result = await updateClientContractLineSettingsAsync(clientId, newSettings);
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
      } else if (result.success) {
        setSettings(newSettings);
        setUseDefault(false);
        toast.success(t('clientCreditExpirationSettings.periodUpdatedSuccess', { defaultValue: 'Credit expiration period has been updated.' }));
      }
    } catch (error) {
      handleError(error, t('clientCreditExpirationSettings.saveError', { defaultValue: 'Failed to save settings' }));
    }
  };

  const saveNotificationDays = async () => {
    if (!settings) return;
    
    try {
      // Parse notification days from comma-separated string
      const days = notificationDays
        .split(',')
        .map(day => parseInt(day.trim()))
        .filter(day => !isNaN(day) && day >= 0)
        .sort((a, b) => b - a); // Sort in descending order

      const newSettings: BillingSettings = {
        ...settings,
        creditExpirationNotificationDays: days
      };

      const result = await updateClientContractLineSettingsAsync(clientId, newSettings);
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
      } else if (result.success) {
        setSettings(newSettings);
        setUseDefault(false);
        toast.success(t('clientCreditExpirationSettings.notificationsUpdatedSuccess', { defaultValue: 'Notification days have been updated.' }));
      }
    } catch (error) {
      handleError(error, t('clientCreditExpirationSettings.saveError', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handleUseDefaultChange = async (checked: boolean) => {
    try {
      if (checked) {
        // Remove client override
        const result = await updateClientContractLineSettingsAsync(clientId, null);
        if (isActionPermissionError(result)) {
          handleError(result.permissionError);
        } else if (result.success) {
          setSettings(null);
          setUseDefault(true);
          toast.success(t('clientCreditExpirationSettings.useDefaultSuccess', { defaultValue: 'Client will now use default credit expiration settings.' }));
        }
      } else {
        // Create client override with current settings
        const defaultSettings = await getClientContractLineSettingsAsync(clientId);
        const newSettings: BillingSettings = {
          zeroDollarInvoiceHandling: defaultSettings?.zeroDollarInvoiceHandling || 'normal',
          suppressZeroDollarInvoices: defaultSettings?.suppressZeroDollarInvoices || false,
          enableCreditExpiration: defaultSettings?.enableCreditExpiration ?? true,
          creditExpirationDays: defaultSettings?.creditExpirationDays ?? 365,
          creditExpirationNotificationDays: defaultSettings?.creditExpirationNotificationDays ?? [30, 7, 1],
        };
        const result = await updateClientContractLineSettingsAsync(clientId, newSettings);
        if (isActionPermissionError(result)) {
          handleError(result.permissionError);
        } else if (result.success) {
          setSettings(newSettings);
          setNotificationDays(newSettings.creditExpirationNotificationDays?.join(', ') || '');
          setUseDefault(false);
          toast.success(t('clientCreditExpirationSettings.clientSpecificEnabled', { defaultValue: 'Client-specific credit expiration settings enabled.' }));
        }
      }
    } catch (error) {
      handleError(error, t('clientCreditExpirationSettings.updateError', { defaultValue: 'Failed to update settings' }));
    }
  };

  return (
    <div className="mt-block">
      <div>
        <div className="text-base mb-block font-medium text-[rgb(var(--color-text-900))]">
          {t('clientCreditExpirationSettings.title', { defaultValue: 'Credit expiration settings' })}
        </div>
        <div className="space-y-field">
          <div className="flex items-center space-x-toolbar">
            <Switch
              id="use-default-credit-expiration"
              checked={useDefault}
              onCheckedChange={handleUseDefaultChange}
            />
            <div className="space-y-label">
              <Label htmlFor="use-default-credit-expiration">{t('clientCreditExpirationSettings.useDefault', { defaultValue: 'Use default settings' })}</Label>
              <p className="text-sm text-muted-foreground">
                {t('clientCreditExpirationSettings.useDefaultHelp', { defaultValue: 'Use the system-wide default settings for credit expiration' })}
              </p>
            </div>
          </div>

          <div className={useDefault ? 'opacity-50 pointer-events-none' : ''}>
            <div className="flex items-center space-x-toolbar mb-field">
              <Switch
                id="enable-credit-expiration"
                checked={settings?.enableCreditExpiration ?? true}
                onCheckedChange={handleEnableChange}
                disabled={useDefault}
              />
              <div className="space-y-label">
                <Label htmlFor="enable-credit-expiration">{t('clientCreditExpirationSettings.enable', { defaultValue: 'Enable credit expiration' })}</Label>
                <p className="text-sm text-muted-foreground">
                  {t('clientCreditExpirationSettings.enabledHelp', { defaultValue: 'When enabled, credits will expire after the specified period' })}
                </p>
              </div>
            </div>

            {settings?.enableCreditExpiration && (
              <>
                <div className="space-y-label mb-field">
                  <Label htmlFor="expiration-days">{t('clientCreditExpirationSettings.expirationPeriodDays', { defaultValue: 'Expiration period (days)' })}</Label>
                  <div className="flex space-x-toolbar items-start">
                    <NumericInput
                      id="expiration-days"
                      className="max-w-xs"
                      disabled={useDefault}
                      maxDecimals={0}
                      min={0}
                      value={settings?.creditExpirationDays}
                      onChange={handleExpirationDaysChange}
                    />
                    <Button 
                      onClick={saveExpirationDays} 
                      id="save-expiration-days"
                      disabled={useDefault}
                    >
                      {t('common:actions.save')}
                    </Button>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {t('clientCreditExpirationSettings.expirationPeriodHelp', { defaultValue: 'Number of days after which credits will expire' })}
                  </p>
                </div>

                <div className="space-y-label">
                  <Label htmlFor="notification-days">{t('clientCreditExpirationSettings.notificationDays', { defaultValue: 'Notification days' })}</Label>
                  <div className="flex space-x-toolbar items-start">
                    <Input
                      id="notification-days"
                      value={notificationDays}
                      onChange={(e) => handleNotificationDaysChange(e.target.value)}
                      placeholder={t('clientCreditExpirationSettings.placeholder', { defaultValue: 'e.g., 30, 7, 1' })}
                      className="max-w-xs"
                      disabled={useDefault}
                    />
                    <Button 
                      onClick={saveNotificationDays} 
                      id="save-notification-days"
                      disabled={useDefault}
                    >
                      {t('common:actions.save')}
                    </Button>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    {t('clientCreditExpirationSettings.notificationDaysHelp', { defaultValue: 'Days before expiration to send notifications (comma-separated)' })}
                  </p>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default ClientCreditExpirationSettings;
