'use client';

import { useState, useEffect } from "react";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { SettingsPart, SettingsSection, SettingsSwitchField } from "@alga-psa/ui/components/SettingsSection";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export function TelemetrySettings() {
  const { t } = useTranslation('msp/settings');
  const [usageStatsEnabled, setUsageStatsEnabled] = useState(false);

  useEffect(() => {
    // Check ALGA_USAGE_STATS environment variable status
    const checkUsageStats = async () => {
      try {
        const response = await fetch('/api/system/env-status');
        if (response.ok) {
          const data = await response.json();
          setUsageStatsEnabled(data.ALGA_USAGE_STATS === 'true');
        }
      } catch (error) {
        // Default to false if unable to fetch
        setUsageStatsEnabled(false);
      }
    };

    checkUsageStats();
  }, []);

  return (
    <SettingsSection
      title={t('notifications.sections.telemetry.title')}
      description={t('notifications.sections.telemetry.description')}
    >
      <SettingsSwitchField
        id="usage-stats"
        checked={usageStatsEnabled}
        onCheckedChange={() => {}}
        disabled
        label={t('telemetry.fields.usageStats.label')}
        help={usageStatsEnabled
          ? t('telemetry.fields.usageStats.enabledDescription')
          : t('telemetry.fields.usageStats.disabledDescription')}
      />

      <Alert variant="info">
        <AlertDescription>
          {t('telemetry.environmentHelp', { variable: 'ALGA_USAGE_STATS' })}
        </AlertDescription>
      </Alert>

      <SettingsPart title={t('telemetry.sections.collectedData.title')}>
        <ul className="ml-4 list-disc space-y-fact text-sm text-muted-foreground">
          <li>{t('telemetry.sections.collectedData.featureUsage')}</li>
          <li>{t('telemetry.sections.collectedData.errorReports')}</li>
          <li>{t('telemetry.sections.collectedData.performance')}</li>
          <li>{t('telemetry.sections.collectedData.configuration')}</li>
        </ul>
      </SettingsPart>
    </SettingsSection>
  );
}
