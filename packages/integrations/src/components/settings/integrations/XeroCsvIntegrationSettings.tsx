'use client';

import React, { useEffect, useState, useTransition } from 'react';
import Link from 'next/link';
import { SettingsField, SettingsPart, SettingsRow, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { ExternalLink } from 'lucide-react';
import { XeroCsvMappingManager } from '@alga-psa/integrations/components/csv/XeroCsvMappingManager';
import { XeroCsvClientSyncPanel } from './XeroCsvClientSyncPanel';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { CURRENCY_OPTIONS } from '@alga-psa/core';
import {
  getXeroCsvSettings,
  updateXeroCsvSettings,
  XeroCsvSettings as XeroCsvSettingsType
} from '../../../actions/integrations/xeroCsvActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Code } from '@alga-psa/ui/components/Code';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useAccountingCapabilities } from './useAccountingCapabilities';

/** Sentinel for "no default currency"; the stored setting uses an empty string. */
const INVOICE_CURRENCY_VALUE = '__INVOICE_CURRENCY__';

/**
 * Xero CSV Integration Settings Component
 *
 * Provides CSV-based export/import for Xero as an alternative
 * to OAuth-based integration. Useful when:
 * - OAuth integration is not available or pending Xero app approval
 * - Manual import process is preferred
 * - External tax calculation with report-based feedback is needed
 */
const XeroCsvIntegrationSettings: React.FC = () => {
  const { t } = useTranslation('msp/integrations');
  const caps = useAccountingCapabilities();
  const CURRENCY_SELECT_OPTIONS = React.useMemo(() => [
    { value: INVOICE_CURRENCY_VALUE, label: t('integrations.xero.csv.settings.useInvoiceCurrency', { defaultValue: 'Use invoice currency' }) },
    ...CURRENCY_OPTIONS
  ], [t]);
  const [settings, setSettings] = useState<XeroCsvSettingsType | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, startSave] = useTransition();

  useEffect(() => {
    loadSettings();
  }, []);

  const loadSettings = async () => {
    setIsLoading(true);
    try {
      const result = await getXeroCsvSettings();
      setSettings(result);
      setError(null);
    } catch (err) {
      const message = t('integrations.xero.csv.settings.errors.load', { defaultValue: 'Failed to load settings' });
      setError(message);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSave = (updates: Partial<XeroCsvSettingsType>) => {
    startSave(async () => {
      try {
        const result = await updateXeroCsvSettings(updates);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setError(getErrorMessage(result));
          setSuccessMessage(null);
          return;
        }
        setSettings(result);
        setSuccessMessage(t('integrations.xero.csv.settings.savedMessage', { defaultValue: 'Settings saved successfully' }));
        setError(null);
        setTimeout(() => setSuccessMessage(null), 3000);
      } catch (err) {
        const message = t('integrations.xero.csv.settings.errors.save', { defaultValue: 'Failed to save settings' });
        setError(message);
        setSuccessMessage(null);
      }
    });
  };

  const handleAcknowledgeSetup = () => {
    handleSave({ setupAcknowledged: true });
  };

  const dateFormatOptions = [
    { value: 'DD/MM/YYYY', label: t('integrations.xero.csv.settings.dateFormatOptions.dmy', { defaultValue: 'DD/MM/YYYY (day/month/year)' }) },
    { value: 'MM/DD/YYYY', label: t('integrations.xero.csv.settings.dateFormatOptions.mdy', { defaultValue: 'MM/DD/YYYY (month/day/year)' }) }
  ];

  if (isLoading) {
    return (
      <SettingsSection
        title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
        description={t('integrations.xero.csv.settings.overview.description', { defaultValue: 'Export invoices to CSV for manual import into Xero, and import tax data from Xero reports.' })}
      >
        <LoadingIndicator spinnerProps={{ size: 'sm' }} text={t('integrations.xero.csv.settings.loading', { defaultValue: 'Loading Xero CSV settings...' })} />
      </SettingsSection>
    );
  }

  const canManageConnections = caps.connectionsManage;
  const canManageMappings = caps.mappingsManage;

  // Wait for the capability check to resolve before hiding the panel, so a
  // capable user never sees a brief "no permission" card while it loads.
  if (caps.loaded && !caps.hasAny) {
    return (
      <div id="xero-csv-integration-no-permission">
        <SettingsSection
          title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
          description={t('integrations.xero.csv.settings.overview.description', { defaultValue: 'Export invoices to CSV for manual import into Xero, and import tax data from Xero reports.' })}
        >
          <p className="text-sm text-muted-foreground">
            {t('integrations.xero.csv.settings.noPermissionDescription', { defaultValue: 'You do not have permission to view or configure accounting integrations.' })}
          </p>
        </SettingsSection>
      </div>
    );
  }

  return (
    <SettingsSections>
      {/* Success/Error messages */}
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
      {!canManageConnections ? (
        <Alert variant="info" id="xero-csv-connections-permission-notice">
          <AlertDescription>
            {t('integrations.xero.csv.settings.connectionsPermissionNotice', { defaultValue: 'You can view Xero CSV settings, but changing them requires the manage-connections capability. Ask an administrator to grant it.' })}
          </AlertDescription>
        </Alert>
      ) : null}

      <SettingsSection
        id="xero-csv-integration-overview-card"
        title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
        description={t('integrations.xero.csv.settings.overview.description', { defaultValue: 'Export invoices to CSV for manual import into Xero, and import tax data from Xero reports.' })}
      >
        <div className="space-y-block text-sm text-muted-foreground">
          <p>
            {t('integrations.xero.csv.settings.overview.intro', { defaultValue: 'This integration provides an alternative to OAuth-based Xero connectivity:' })}
          </p>
          <ul className="list-disc pl-indent space-y-fact">
            <li>
              <strong>{t('integrations.xero.csv.settings.overview.exportLabel', { defaultValue: 'Export' })}</strong>: {t('integrations.xero.csv.settings.overview.exportText', { defaultValue: "Generate CSV files compatible with Xero's invoice import feature" })}
            </li>
            <li>
              <strong>{t('integrations.xero.csv.settings.overview.taxImportLabel', { defaultValue: 'Tax import' })}</strong>: {t('integrations.xero.csv.settings.overview.taxImportText', { defaultValue: "When using external tax calculation, import tax amounts from Xero's Invoice Details Report" })}
            </li>
          </ul>
          <p className="text-xs">
            {t('integrations.xero.csv.settings.overview.note', { defaultValue: 'Note: Configure mappings below before exporting. CSV exports and tax imports are managed from Billing → Accounting exports.' })}
          </p>
        </div>
      </SettingsSection>

      {/* Xero Setup Instructions - shown if setup not acknowledged */}
      {!settings?.setupAcknowledged && (
        <SettingsSection
          id="xero-csv-setup-card"
          className="border-primary/30 bg-primary/5"
          title={t('integrations.xero.csv.settings.setup.title', { defaultValue: 'Xero setup required' })}
          description={t('integrations.xero.csv.settings.setup.description', { defaultValue: 'Complete these steps in Xero before using CSV import/export.' })}
        >
          <div className="space-y-block text-sm">
            <div>
              <h4 className="font-medium text-foreground">{t('integrations.xero.csv.settings.setup.step1Title', { defaultValue: 'Step 1: Create Tracking Categories' })}</h4>
              <p className="text-muted-foreground mt-title">
                {t('integrations.xero.csv.settings.setup.step1Description', { defaultValue: 'In Xero, go to Settings → Tracking Categories and create these two categories:' })}
              </p>
              <ul className="list-disc pl-indent mt-head text-muted-foreground">
                <li>
                  <strong>{t('integrations.xero.csv.settings.setup.sourceSystem', { defaultValue: 'Source System' })}</strong> - {t('integrations.xero.csv.settings.setup.sourceSystemHelp', { defaultValue: 'Add an option called' })} <Code boxed className="text-xs">AlgaPSA</Code>
                </li>
                <li>
                  <strong>{t('integrations.xero.csv.settings.setup.externalInvoiceId', { defaultValue: 'External Invoice ID' })}</strong> - {t('integrations.xero.csv.settings.setup.externalInvoiceIdHelp', { defaultValue: 'Options will be created automatically when importing' })}
                </li>
              </ul>
            </div>

            <div>
              <h4 className="font-medium text-foreground">{t('integrations.xero.csv.settings.setup.step2Title', { defaultValue: 'Step 2: Configure Tax Rates' })}</h4>
              <p className="text-muted-foreground mt-title">
                {t('integrations.xero.csv.settings.setup.step2Description', { defaultValue: 'Ensure your Xero organisation has the tax rates you need configured under Settings → Tax Rates.' })}
              </p>
            </div>

            <div>
              <h4 className="font-medium text-foreground">{t('integrations.xero.csv.settings.setup.step3Title', { defaultValue: 'Step 3: Map services and tax regions' })}</h4>
              <p className="text-muted-foreground mt-title">
                {t('integrations.xero.csv.settings.setup.step3Description', { defaultValue: 'Use the mapping section below to link your Alga services to Xero item codes, and your tax regions to Xero tax rates.' })}
              </p>
            </div>
          </div>

          <Button id="xero-csv-integration-acknowledge-setup-button" onClick={handleAcknowledgeSetup} disabled={isSaving || !canManageConnections}>
            {t('integrations.xero.csv.settings.setup.acknowledge', { defaultValue: "I've completed the setup" })}
          </Button>
        </SettingsSection>
      )}

      <SettingsSection
        id="xero-csv-settings-card"
        title={t('integrations.xero.csv.settings.exportSettings.title', { defaultValue: 'CSV export settings' })}
        description={t('integrations.xero.csv.settings.exportSettings.description', { defaultValue: 'Configure how invoices are exported to CSV format for Xero.' })}
      >
        <SettingsField
          label={t('integrations.xero.csv.settings.dateFormat', { defaultValue: 'Date format' })}
          htmlFor="xero-date-format"
          help={t('integrations.xero.csv.settings.dateFormatHelp', { defaultValue: 'Match this to your Xero region settings.' })}
        >
          <CustomSelect
            id="xero-date-format"
            options={dateFormatOptions}
            value={settings?.dateFormat ?? 'MM/DD/YYYY'}
            onValueChange={(value) =>
              handleSave({ dateFormat: value as 'DD/MM/YYYY' | 'MM/DD/YYYY' })
            }
            disabled={isSaving || !canManageConnections}
          />
        </SettingsField>

        <SettingsField
          label={t('integrations.xero.csv.settings.defaultCurrency', { defaultValue: 'Default currency' })}
          htmlFor="xero-default-currency"
          help={t('integrations.xero.csv.settings.defaultCurrencyHelp', { defaultValue: 'Leave blank to use invoice currency.' })}
        >
          <CurrencyPicker
            id="xero-default-currency"
            value={settings?.defaultCurrency || INVOICE_CURRENCY_VALUE}
            onValueChange={(value) =>
              handleSave({ defaultCurrency: value === INVOICE_CURRENCY_VALUE ? '' : value })
            }
            options={CURRENCY_SELECT_OPTIONS}
            placeholder={t('integrations.xero.csv.settings.selectCurrency', { defaultValue: 'Select currency' })}
            disabled={isSaving || !canManageConnections}
          />
        </SettingsField>
      </SettingsSection>

      <SettingsSection
        id="xero-csv-mapping-settings-card"
        wide
        title={t('integrations.xero.csv.settings.mappings.title', { defaultValue: 'Xero CSV mappings' })}
        description={t('integrations.xero.csv.settings.mappings.description', { defaultValue: 'Map Alga clients, services, and tax codes to the identifiers used in your Xero organisation. These values are used when generating the CSV export.' })}
      >
        {canManageMappings ? (
          <XeroCsvMappingManager />
        ) : (
          <Alert variant="info" id="xero-csv-mapping-permission-notice">
            <AlertDescription>
              {t('integrations.xero.csv.settings.mappings.permissionNotice', { defaultValue: 'Editing CSV mappings requires the manage-mappings capability. Ask an administrator to grant it.' })}
            </AlertDescription>
          </Alert>
        )}
      </SettingsSection>

      <XeroCsvClientSyncPanel />

      <SettingsSection
        id="xero-csv-workflow-card"
        title={t('integrations.xero.csv.settings.workflow.title', { defaultValue: 'CSV workflow' })}
        description={t('integrations.xero.csv.settings.workflow.description', { defaultValue: 'How to export invoices and import tax calculations.' })}
      >
        <SettingsPart title={t('integrations.xero.csv.settings.workflow.exportInvoices', { defaultValue: 'Export invoices' })}>
          <ol className="list-decimal pl-indent text-sm text-muted-foreground space-y-fact">
            <li>{t('integrations.xero.csv.settings.workflow.export.s1', { defaultValue: 'Go to Billing → Accounting exports' })}</li>
            <li>{t('integrations.xero.csv.settings.workflow.export.s2', { defaultValue: 'Select invoices and choose "Xero CSV" as the adapter' })}</li>
            <li>{t('integrations.xero.csv.settings.workflow.export.s3', { defaultValue: 'Download the generated CSV file' })}</li>
            <li>{t('integrations.xero.csv.settings.workflow.export.s4', { defaultValue: 'In Xero: Business → Invoices → Import' })}</li>
            <li>{t('integrations.xero.csv.settings.workflow.export.s5', { defaultValue: 'Upload the CSV and import as Draft invoices' })}</li>
            <li>{t('integrations.xero.csv.settings.workflow.export.s6', { defaultValue: 'Xero will calculate tax based on your tax settings' })}</li>
          </ol>
        </SettingsPart>

        <SettingsPart title={t('integrations.xero.csv.settings.workflow.importTax', { defaultValue: 'Import tax calculations' })}>
          <ol className="list-decimal pl-indent text-sm text-muted-foreground space-y-fact">
            <li>{t('integrations.xero.csv.settings.workflow.import.s1', { defaultValue: 'In Xero: Reports → All Reports → Invoice Details' })}</li>
            <li>{t('integrations.xero.csv.settings.workflow.import.s2', { defaultValue: 'Set date range and export as CSV' })}</li>
            <li>{t('integrations.xero.csv.settings.workflow.import.s3', { defaultValue: 'In Alga: Billing → Accounting exports → Import tax' })}</li>
            <li>{t('integrations.xero.csv.settings.workflow.import.s4', { defaultValue: 'Upload the Xero report CSV' })}</li>
            <li>{t('integrations.xero.csv.settings.workflow.import.s5', { defaultValue: 'Review matched invoices and confirm import' })}</li>
          </ol>
        </SettingsPart>

        <SettingsPart title={t('integrations.xero.csv.settings.workflow.trackingTitle', { defaultValue: 'Tracking categories for reconciliation' })}>
          <p className="max-w-prose text-sm text-muted-foreground">
            {t('integrations.xero.csv.settings.workflow.trackingDescription', { defaultValue: 'The CSV export includes tracking category columns that link each Xero invoice back to its Alga source. When you import tax from Xero, these tracking categories are used to automatically match invoices - no manual reconciliation needed.' })}
          </p>
        </SettingsPart>
      </SettingsSection>

      <SettingsSection
        id="xero-csv-export-navigation-card"
        title={t('integrations.csv.settings.exports.title', { defaultValue: 'Accounting exports' })}
        description={t('integrations.csv.settings.exports.description', { defaultValue: 'Create export batches, download CSV files, import tax reports, and review export history.' })}
      >
        <Alert variant="info">
          <AlertTitle>{t('integrations.csv.settings.exports.managedTitle', { defaultValue: 'Managed from Billing' })}</AlertTitle>
          <AlertDescription>
            {t('integrations.xero.csv.settings.managedPrefix', { defaultValue: 'Go to' })}{' '}
            <Badge variant="default-muted">
              {t('integrations.csv.settings.exports.path', { defaultValue: 'Billing → Accounting exports' })}
            </Badge>{' '}
            {t('integrations.xero.csv.settings.managedSuffix', { defaultValue: 'to select invoices, generate Xero CSV exports, import tax reports, and manage batches.' })}
          </AlertDescription>
        </Alert>
        {caps.exportsExecute && (
          <SettingsRow>
            <Button id="xero-csv-open-accounting-exports" asChild>
              <Link href="/msp/billing?tab=accounting-exports" className="inline-flex items-center">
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

export default XeroCsvIntegrationSettings;
