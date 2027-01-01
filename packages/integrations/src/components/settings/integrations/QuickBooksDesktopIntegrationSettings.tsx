'use client';

import React, { useEffect, useState, useTransition } from 'react';
import Link from 'next/link';
import { SettingsField, SettingsPart, SettingsRow, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { ExternalLink } from 'lucide-react';
import { QuickBooksDesktopMappingManager } from '@alga-psa/integrations/components/accounting-mappings/QuickBooksDesktopMappingManager';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  getQuickBooksDesktopSettings,
  updateQuickBooksDesktopSettings,
} from '../../../actions/integrations/quickBooksDesktopActions';
import {
  DEFAULT_QUICKBOOKS_DESKTOP_SETTINGS,
  type QuickBooksDesktopSettings,
} from '../../../lib/quickBooksDesktopSettings';
import { useAccountingCapabilities } from './useAccountingCapabilities';

type SettingKey = keyof QuickBooksDesktopSettings;
type TextSettingKey = Exclude<SettingKey, 'newProductItemType'>;

// Component IDs must be kebab-case (UI reflection system).
const toKebabCase = (value: string) => value.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/**
 * QuickBooks Desktop (IIF) Integration Settings
 *
 * The account and sales tax item defaults an IIF invoice needs, plus every
 * QuickBooks Desktop mapping (clients, services, discounts, tax codes and
 * terms) in one place. QuickBooks Desktop creates any name it does not
 * recognise on import, so these must match the company file exactly.
 */
const QuickBooksDesktopIntegrationSettings: React.FC = () => {
  const { t } = useTranslation('msp/integrations');
  const caps = useAccountingCapabilities();
  const [settings, setSettings] = useState<QuickBooksDesktopSettings>(DEFAULT_QUICKBOOKS_DESKTOP_SETTINGS);
  const [draft, setDraft] = useState<QuickBooksDesktopSettings>(DEFAULT_QUICKBOOKS_DESKTOP_SETTINGS);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, startSave] = useTransition();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const result = await getQuickBooksDesktopSettings();
        if (cancelled) return;
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
        setSettings(result);
        setDraft(result);
      } catch {
        if (!cancelled) {
          setError(t('integrations.qbd.settings.errors.load', { defaultValue: 'Failed to load QuickBooks Desktop settings' }));
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [t]);

  const handleSave = () => {
    startSave(async () => {
      try {
        const result = await updateQuickBooksDesktopSettings(draft);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setError(getErrorMessage(result));
          setSuccessMessage(null);
          return;
        }
        setSettings(result);
        setDraft(result);
        setError(null);
        setSuccessMessage(t('integrations.qbd.settings.savedMessage', { defaultValue: 'Settings saved successfully' }));
        setTimeout(() => setSuccessMessage(null), 3000);
      } catch {
        setError(t('integrations.qbd.settings.errors.save', { defaultValue: 'Failed to save QuickBooks Desktop settings' }));
        setSuccessMessage(null);
      }
    });
  };

  if (caps.loaded && !caps.hasAny) {
    return (
      <div id="qbd-integration-no-permission">
        <SettingsSection
          title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
          description={t('integrations.qbd.settings.description', { defaultValue: 'Export invoices as an IIF file for File → Utilities → Import → IIF Files in QuickBooks Desktop.' })}
        >
          <p className="text-sm text-muted-foreground">
            {t('integrations.csv.settings.noPermissionDescription', { defaultValue: 'You do not have permission to view or configure accounting integrations.' })}
          </p>
        </SettingsSection>
      </div>
    );
  }

  if (isLoading) {
    return (
      <SettingsSection
        title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
        description={t('integrations.qbd.settings.description', { defaultValue: 'Export invoices as an IIF file for File → Utilities → Import → IIF Files in QuickBooks Desktop.' })}
      >
        <LoadingIndicator spinnerProps={{ size: 'sm' }} text={t('integrations.qbd.settings.loading', { defaultValue: 'Loading QuickBooks Desktop settings...' })} />
      </SettingsSection>
    );
  }

  const canManageConnections = caps.connectionsManage;
  const isDirty = (Object.keys(draft) as SettingKey[]).some((key) => draft[key] !== settings[key]);

  const fields: Array<{ key: TextSettingKey; label: string; help: string; required?: boolean }> = [
    {
      key: 'arAccount',
      label: t('integrations.qbd.settings.fields.arAccount', { defaultValue: 'Accounts Receivable account' }),
      help: t('integrations.qbd.settings.fields.arAccountHelp', { defaultValue: 'The A/R account each invoice posts to.' })
    },
    {
      key: 'defaultIncomeAccount',
      label: t('integrations.qbd.settings.fields.defaultIncomeAccount', { defaultValue: 'Default income account' }),
      help: t('integrations.qbd.settings.fields.defaultIncomeAccountHelp', { defaultValue: 'The income account for items mapped from an export, and for any Services or Discounts mapping without an account.' }),
      required: true
    },
    {
      key: 'salesTaxPayableAccount',
      label: t('integrations.qbd.settings.fields.salesTaxPayableAccount', { defaultValue: 'Sales tax liability account' }),
      help: t('integrations.qbd.settings.fields.salesTaxPayableAccountHelp', { defaultValue: 'The account the sales tax line posts to, unless the tax region\'s Tax codes mapping names another.' })
    },
    {
      key: 'defaultSalesTaxItem',
      label: t('integrations.qbd.settings.fields.defaultSalesTaxItem', { defaultValue: 'Default sales tax item' }),
      help: t('integrations.qbd.settings.fields.defaultSalesTaxItemHelp', { defaultValue: 'Sales tax item or group for taxed invoices whose Tax codes mapping does not name one.' })
    }
  ];

  const inventoryFields: Array<{ key: TextSettingKey; label: string }> = [
    {
      key: 'inventoryAssetAccount',
      label: t('integrations.qbd.settings.fields.inventoryAssetAccount', { defaultValue: 'Inventory asset account' })
    },
    {
      key: 'cogsAccount',
      label: t('integrations.qbd.settings.fields.cogsAccount', { defaultValue: 'Cost of goods sold account' })
    }
  ];

  return (
    <SettingsSections>
      {successMessage && (
        <Alert variant="success">
          <AlertDescription>{successMessage}</AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <SettingsSection
        id="qbd-integration-overview-card"
        title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
        description={t('integrations.qbd.settings.description', { defaultValue: 'Export invoices as an IIF file for File → Utilities → Import → IIF Files in QuickBooks Desktop.' })}
      >
        <Alert variant="warning" id="qbd-backup-warning">
          <AlertTitle>{t('integrations.qbd.settings.warning.title', { defaultValue: 'Back up your company file first' })}</AlertTitle>
          <AlertDescription>
            {t('integrations.qbd.settings.warning.description', { defaultValue: 'QuickBooks Desktop adds any customer, item, account, or term name it does not recognise when importing an IIF file, and IIF imports cannot be undone. Make sure every name below and in the mappings matches your company file exactly, and try your first import on a backup copy.' })}
          </AlertDescription>
        </Alert>
      </SettingsSection>

      <SettingsSection
        id="qbd-settings-card"
        title={t('integrations.qbd.settings.exportSettings.title', { defaultValue: 'IIF export settings' })}
        description={t('integrations.qbd.settings.exportSettings.description', { defaultValue: 'Enter the QuickBooks Desktop account and item names exactly as they appear in your Chart of Accounts and Item List.' })}
      >
        {!canManageConnections ? (
          <Alert variant="info" id="qbd-connections-permission-notice">
            <AlertDescription>
              {t('integrations.qbd.settings.connectionsPermissionNotice', { defaultValue: 'You can view QuickBooks Desktop settings, but changing them requires the manage-connections capability. Ask an administrator to grant it.' })}
            </AlertDescription>
          </Alert>
        ) : null}
        {fields.map((field) => (
          <SettingsField key={field.key} help={field.help}>
            <Input
              id={`qbd-setting-${toKebabCase(field.key)}`}
              label={field.label}
              containerClassName="mb-0"
              required={field.required}
              value={draft[field.key]}
              onChange={(event) => setDraft((prev) => ({ ...prev, [field.key]: event.target.value }))}
              disabled={isSaving || !canManageConnections}
              maxLength={159}
            />
          </SettingsField>
        ))}
        <SettingsPart
          title={t('integrations.qbd.settings.newItems.title', { defaultValue: 'Items created by exports' })}
          help={t('integrations.qbd.settings.newItems.description', { defaultValue: 'When an export creates a new QuickBooks item for an Alga product, it uses this item type. Services are always created as Service items.' })}
        >
          <SettingsField
            label={t('integrations.qbd.settings.fields.newProductItemType', { defaultValue: 'New product item type' })}
            htmlFor="qbd-setting-new-product-item-type"
            help={draft.newProductItemType === 'INVENTORY'
              ? t('integrations.qbd.settings.fields.inventoryWarning', { defaultValue: 'Alga stock receipts are not exported, so QuickBooks on-hand quantities will go negative unless you also enter stock in QuickBooks.' })
              : t('integrations.qbd.settings.fields.nonInventoryHelp', { defaultValue: 'Recommended: Alga stays the inventory system of record and QuickBooks only records the sale.' })}
          >
            <CustomSelect
              id="qbd-setting-new-product-item-type"
              options={[
                { value: 'NONINVENTORY', label: t('integrations.qbd.settings.itemTypes.nonInventory', { defaultValue: 'Non-inventory Part' }) },
                { value: 'INVENTORY', label: t('integrations.qbd.settings.itemTypes.inventory', { defaultValue: 'Inventory Part' }) }
              ]}
              value={draft.newProductItemType}
              onValueChange={(value) =>
                setDraft((prev) => ({ ...prev, newProductItemType: value === 'INVENTORY' ? 'INVENTORY' : 'NONINVENTORY' }))
              }
              disabled={isSaving || !canManageConnections}
            />
          </SettingsField>
          {draft.newProductItemType === 'INVENTORY'
            ? inventoryFields.map((field) => (
                <Input
                  key={field.key}
                  id={`qbd-setting-${toKebabCase(field.key)}`}
                  label={field.label}
                  containerClassName="mb-0"
                  required
                  value={draft[field.key]}
                  onChange={(event) => setDraft((prev) => ({ ...prev, [field.key]: event.target.value }))}
                  disabled={isSaving || !canManageConnections}
                  maxLength={159}
                />
              ))
            : null}
        </SettingsPart>
        {canManageConnections ? (
          <SettingsRow>
            <Button id="qbd-settings-save-button" onClick={handleSave} disabled={isSaving || !isDirty}>
              {t('integrations.qbd.settings.save', { defaultValue: 'Save settings' })}
            </Button>
          </SettingsRow>
        ) : null}
      </SettingsSection>

      <SettingsSection
        id="qbd-mapping-settings-card"
        wide
        title={t('integrations.qbd.settings.mappings.title', { defaultValue: 'QuickBooks mappings' })}
        description={t('integrations.qbd.settings.mappings.description', { defaultValue: 'Map Alga clients, services, discounts, tax codes, and payment terms to the names in your QuickBooks Desktop company file. Every service and discount needs a Desktop item; unmapped payment terms are left blank.' })}
      >
        {caps.mappingsManage ? (
          <QuickBooksDesktopMappingManager />
        ) : (
          <Alert variant="info" id="qbd-mapping-permission-notice">
            <AlertDescription>
              {t('integrations.qbd.settings.mappings.permissionNotice', { defaultValue: 'Editing QuickBooks Desktop mappings requires the manage-mappings capability. Ask an administrator to grant it.' })}
            </AlertDescription>
          </Alert>
        )}
      </SettingsSection>

      <SettingsSection
        id="qbd-export-navigation-card"
        title={t('integrations.csv.settings.exports.title', { defaultValue: 'Accounting exports' })}
        description={t('integrations.qbd.settings.exports.description', { defaultValue: 'Create a QuickBooks Desktop export batch and execute it, then download the IIF file from the batch details.' })}
      >
        {caps.exportsExecute && (
          <SettingsRow>
            <Button id="qbd-open-accounting-exports" asChild>
              <Link href="/msp/billing?tab=accounting-exports" className="inline-flex items-center gap-2">
                {t('integrations.csv.settings.exports.openButton', { defaultValue: 'Open Accounting exports' })}
                <ExternalLink className="h-4 w-4 opacity-90" />
              </Link>
            </Button>
          </SettingsRow>
        )}
      </SettingsSection>
    </SettingsSections>
  );
};

export default QuickBooksDesktopIntegrationSettings;
