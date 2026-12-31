import React, { useEffect, useState } from 'react';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Label } from '@alga-psa/ui/components/Label';
import toast from 'react-hot-toast';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { consumeInitial } from '../../lib/consumeInitial';
import { getClientContractLineSettingsAsync, updateClientContractLineSettingsAsync } from "../../lib/clientContractLineSettingsClient";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

// Local type definition to avoid circular dependency
interface BillingSettings {
  zeroDollarInvoiceHandling?: 'normal' | 'finalized';
  suppressZeroDollarInvoices?: boolean;
}

interface ClientZeroDollarInvoiceSettingsProps {
  clientId: string;
  /** Preloaded by the billing-setup bundle (null = no client row); absent = fetch. */
  initialSettings?: any | null;
}

const ClientZeroDollarInvoiceSettings: React.FC<ClientZeroDollarInvoiceSettingsProps> = ({ clientId, initialSettings }) => {
  const { t } = useTranslation('msp/clients');
  const initialSettingsRef = React.useRef(initialSettings);
  const [settings, setSettings] = useState<BillingSettings | null>(null);
  const [useDefault, setUseDefault] = useState(true);

  useEffect(() => {
    const loadSettings = async () => {
      try {
        const clientSettings = await consumeInitial(initialSettingsRef, () => getClientContractLineSettingsAsync(clientId));
        if (clientSettings) {
          setSettings(clientSettings);
          setUseDefault(false);
        } else {
          setUseDefault(true);
        }
      } catch (error) {
        handleError(error, t('clientZeroDollarInvoiceSettings.loadError', { defaultValue: 'Failed to load settings' }));
      }
    };

    loadSettings();
  }, [clientId, t]);

  const handleHandlingChange = async (value: string) => {
    try {
      const newSettings: BillingSettings = {
        zeroDollarInvoiceHandling: value as 'normal' | 'finalized',
        suppressZeroDollarInvoices: settings?.suppressZeroDollarInvoices || false,
      };
      const result = await updateClientContractLineSettingsAsync(clientId, newSettings);
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
      } else if (result.success) {
        setSettings(newSettings);
        setUseDefault(false);
        toast.success(t('clientZeroDollarInvoiceSettings.updatedSuccess', { defaultValue: 'Zero-dollar invoice settings have been updated.' }));
      }
      } catch (error) {
      handleError(error, t('clientZeroDollarInvoiceSettings.saveError', { defaultValue: 'Failed to save settings' }));
    }
  };

  const handleSuppressionChange = async (checked: boolean) => {
    try {
      const newSettings: BillingSettings = {
        zeroDollarInvoiceHandling: settings?.zeroDollarInvoiceHandling || 'normal',
        suppressZeroDollarInvoices: checked,
      };
      const result = await updateClientContractLineSettingsAsync(clientId, newSettings);
      if (isActionPermissionError(result)) {
        handleError(result.permissionError);
      } else if (result.success) {
        setSettings(newSettings);
        setUseDefault(false);
        toast.success(t('clientZeroDollarInvoiceSettings.updatedSuccess', { defaultValue: 'Zero-dollar invoice settings have been updated.' }));
      }
    } catch (error) {
      handleError(error, t('clientZeroDollarInvoiceSettings.saveError', { defaultValue: 'Failed to save settings' }));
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
          toast.success(t('clientZeroDollarInvoiceSettings.useDefaultSuccess', { defaultValue: 'Client will now use default zero-dollar invoice settings.' }));
        }
      } else {
        // Create client override with current settings
        const newSettings: BillingSettings = {
          zeroDollarInvoiceHandling: settings?.zeroDollarInvoiceHandling || 'normal',
          suppressZeroDollarInvoices: settings?.suppressZeroDollarInvoices || false,
        };
        const result = await updateClientContractLineSettingsAsync(clientId, newSettings);
        if (isActionPermissionError(result)) {
          handleError(result.permissionError);
        } else if (result.success) {
          setSettings(newSettings);
          setUseDefault(false);
          toast.success(t('clientZeroDollarInvoiceSettings.clientSpecificEnabled', { defaultValue: 'Client-specific zero-dollar invoice settings enabled.' }));
        }
      }
    } catch (error) {
      handleError(error, t('clientZeroDollarInvoiceSettings.updateError', { defaultValue: 'Failed to update settings' }));
    }
  };

  const handlingOptions = [
    { value: 'normal', label: t('clientZeroDollarInvoiceSettings.handling.normal', { defaultValue: 'Create as draft' }) },
    { value: 'finalized', label: t('clientZeroDollarInvoiceSettings.handling.finalized', { defaultValue: 'Create and finalize' }) }
  ];

  return (
    <div className="mt-block">
      <div>
        <div className="text-base mb-block font-medium text-[rgb(var(--color-text-900))]">
          {t('clientZeroDollarInvoiceSettings.title', { defaultValue: 'Zero-dollar invoice settings' })}
        </div>
        <div className="space-y-field">
          <div className="flex items-center space-x-toolbar">
            <Switch
              id="use-default"
              checked={useDefault}
              onCheckedChange={handleUseDefaultChange}
            />
            <div className="space-y-label">
              <Label htmlFor="use-default">{t('clientZeroDollarInvoiceSettings.useDefault', { defaultValue: 'Use default settings' })}</Label>
              <p className="text-sm text-muted-foreground">
                {t('clientZeroDollarInvoiceSettings.useDefaultHelp', { defaultValue: 'Use the system-wide default settings for zero-dollar invoices' })}
              </p>
            </div>
          </div>

          <div className={useDefault ? 'opacity-50 pointer-events-none' : ''}>
            <div className="space-y-help">
              <CustomSelect
                id="zero-dollar-invoice-handling"
                options={handlingOptions}
                value={settings?.zeroDollarInvoiceHandling || 'normal'}
                onValueChange={handleHandlingChange}
                placeholder={t('clientZeroDollarInvoiceSettings.selectHandling', { defaultValue: 'Select handling option' })}
                label={t('clientZeroDollarInvoiceSettings.invoiceHandling', { defaultValue: 'Invoice handling' })}
                disabled={useDefault}
              />
              <p className="text-sm text-muted-foreground">
                {t('clientZeroDollarInvoiceSettings.handlingHelp', { defaultValue: 'Choose how zero-dollar invoices should be handled when generated' })}
              </p>
            </div>

            <div className="flex items-center space-x-toolbar mt-field">
              <Switch
                id="suppress"
                checked={settings?.suppressZeroDollarInvoices || false}
                onCheckedChange={handleSuppressionChange}
                disabled={useDefault}
              />
              <div className="space-y-label">
                <Label htmlFor="suppress">{t('clientZeroDollarInvoiceSettings.suppressEmptyInvoices', { defaultValue: 'Suppress empty invoices' })}</Label>
                <p className="text-sm text-muted-foreground">
                  {t('clientZeroDollarInvoiceSettings.suppressEmptyHelp', { defaultValue: 'Skip creation of invoices with no line items' })}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ClientZeroDollarInvoiceSettings;
