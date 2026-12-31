'use client';

import React from 'react';
import Link from 'next/link';
import { SettingsRow, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { CSVMappingManager } from '@alga-psa/integrations/components/csv/CSVMappingManager';
import { Button } from '@alga-psa/ui/components/Button';
import { ExternalLink } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useAccountingCapabilities } from './useAccountingCapabilities';

/**
 * CSV Integration Settings Component
 *
 * Provides CSV-based export/import for QuickBooks as an alternative
 * to OAuth-based integration. Useful when:
 * - OAuth integration is not available or pending approval
 * - Manual import process is preferred
 * - External tax calculation with report-based feedback is needed
 */
const CSVIntegrationSettings: React.FC = () => {
  const { t } = useTranslation('msp/integrations');
  const caps = useAccountingCapabilities();

  // Wait for the capability check to resolve before hiding the panel, so a
  // capable user never sees a brief "no permission" card while it loads.
  if (caps.loaded && !caps.hasAny) {
    return (
      <div id="csv-integration-no-permission">
        <SettingsSection
          title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
          description={t('integrations.csv.settings.qbo.description', { defaultValue: 'Export invoices to CSV for manual import into QuickBooks, and import tax data from QuickBooks reports.' })}
        >
          <p className="text-sm text-muted-foreground">
            {t('integrations.csv.settings.noPermissionDescription', { defaultValue: 'You do not have permission to view or configure accounting integrations.' })}
          </p>
        </SettingsSection>
      </div>
    );
  }

  return (
    <SettingsSections>
      <SettingsSection
        id="csv-integration-overview-card"
        title={t('integrations.setup.overview', { defaultValue: 'Overview' })}
        description={t('integrations.csv.settings.qbo.description', { defaultValue: 'Export invoices to CSV for manual import into QuickBooks, and import tax data from QuickBooks reports.' })}
      >
        <div className="space-y-3 text-sm text-muted-foreground">
          <p>
            {t('integrations.csv.settings.qbo.intro', { defaultValue: 'This integration provides an alternative to OAuth-based QuickBooks connectivity:' })}
          </p>
          <ul className="list-disc pl-5 space-y-1">
            <li>
              <strong>{t('integrations.csv.settings.qbo.bullets.exportLabel', { defaultValue: 'Export' })}</strong>: {t('integrations.csv.settings.qbo.bullets.exportText', { defaultValue: "Generate CSV files compatible with QuickBooks' invoice import feature" })}
            </li>
            <li>
              <strong>{t('integrations.csv.settings.qbo.bullets.taxImportLabel', { defaultValue: 'Tax import' })}</strong>: {t('integrations.csv.settings.qbo.bullets.taxImportText', { defaultValue: 'When using external tax calculation, import tax amounts from QuickBooks tax reports' })}
            </li>
          </ul>
          <p className="text-xs">
            {t('integrations.csv.settings.qbo.note', { defaultValue: 'Note: Configure mappings below before exporting. CSV exports and tax imports are managed from Billing → Accounting exports.' })}
          </p>
        </div>
      </SettingsSection>

      <SettingsSection
        id="qbcsv-mapping-settings-card"
        wide
        title={t('integrations.csv.settings.qbo.mappings.title', { defaultValue: 'QuickBooks CSV mappings' })}
        description={t('integrations.csv.settings.qbo.mappings.description', { defaultValue: 'Map Alga clients, services, tax codes, and payment terms to the identifiers used in your QuickBooks company. These values are used when generating the CSV export.' })}
      >
        {caps.mappingsManage ? (
          <CSVMappingManager />
        ) : (
          <Alert variant="info" id="qbcsv-mapping-permission-notice">
            <AlertDescription>
              {t('integrations.csv.settings.qbo.mappings.permissionNotice', { defaultValue: 'Editing CSV mappings requires the manage-mappings capability. Ask an administrator to grant it.' })}
            </AlertDescription>
          </Alert>
        )}
      </SettingsSection>

      <SettingsSection
        id="qbcsv-export-navigation-card"
        title={t('integrations.csv.settings.exports.title', { defaultValue: 'Accounting exports' })}
        description={t('integrations.csv.settings.exports.description', { defaultValue: 'Create export batches, download CSV files, import tax reports, and review export history.' })}
      >
        <Alert variant="info">
          <AlertTitle>{t('integrations.csv.settings.exports.managedTitle', { defaultValue: 'Managed from Billing' })}</AlertTitle>
          <AlertDescription>
            {t('integrations.csv.settings.qbo.exports.managedPrefix', { defaultValue: 'Go to' })}{' '}
            <span className="inline-flex items-center rounded-md bg-muted px-2 py-1 text-xs font-mono text-muted-foreground">
              {t('integrations.csv.settings.exports.path', { defaultValue: 'Billing → Accounting exports' })}
            </span>{' '}
            {t('integrations.csv.settings.qbo.exports.managedSuffix', { defaultValue: 'to select invoices, generate QuickBooks CSV exports, import tax reports, and manage batches.' })}
          </AlertDescription>
        </Alert>
        {caps.exportsExecute && (
          <SettingsRow>
            <Button id="qbcsv-open-accounting-exports" asChild>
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

export default CSVIntegrationSettings;
