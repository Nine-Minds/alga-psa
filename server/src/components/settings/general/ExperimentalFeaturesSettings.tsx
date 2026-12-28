'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'react-hot-toast';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { SettingsSection, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import { canEnableAiAssistant, getExperimentalFeatures, updateExperimentalFeatures } from '@alga-psa/tenancy/actions/tenant-settings-actions/tenantSettingsActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

type ExperimentalFeatureKey = 'aiAssistant';
const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

type ExperimentalFeatureDefinition = {
  key: ExperimentalFeatureKey;
  name: string;
  description: string;
};

type ExperimentalFeatureState = Record<ExperimentalFeatureKey, boolean>;

const defaultExperimentalFeatureState: ExperimentalFeatureState = {
  aiAssistant: false,
};

export default function ExperimentalFeaturesSettings(): React.JSX.Element {
  const { t } = useTranslation('msp/settings');

  const experimentalFeatureDefinitions = useMemo<ExperimentalFeatureDefinition[]>(() => [
    {
      key: 'aiAssistant',
      name: t('experimentalFeatures.features.aiAssistant.name'),
      description: t('experimentalFeatures.features.aiAssistant.description'),
    },
  ], [t]);
  const [features, setFeatures] = useState<ExperimentalFeatureState>(defaultExperimentalFeatureState);
  const [savedFeatures, setSavedFeatures] = useState<ExperimentalFeatureState>(defaultExperimentalFeatureState);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [aiAssistantAllowed, setAiAssistantAllowed] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      setLoading(true);
      setLoadError(null);

      const [saved, aiAllowed] = await Promise.all([getExperimentalFeatures(), canEnableAiAssistant()]);
      const loaded: ExperimentalFeatureState = {
        aiAssistant: saved.aiAssistant === true,
      };
      setFeatures(loaded);
      setSavedFeatures(loaded);
      setAiAssistantAllowed(aiAllowed);
    } catch (error) {
      setLoadError(t('experimentalFeatures.messages.error.loadFailed'));
      handleError(error, t('experimentalFeatures.messages.error.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = useCallback((key: ExperimentalFeatureKey, enabled: boolean) => {
    setFeatures((prev) => ({
      ...prev,
      [key]: enabled,
    }));
  }, []);

  const hasChanges = (Object.keys(features) as ExperimentalFeatureKey[]).some(
    (key) => features[key] !== savedFeatures[key]
  );

  const handleSave = useCallback(async (): Promise<void> => {
    try {
      setSaving(true);
      const result = await updateExperimentalFeatures(features);
      if (isReturnedActionError(result)) {
        handleError(result, t('experimentalFeatures.messages.error.saveFailed'));
        return;
      }
      setSavedFeatures(features);
      toast.success(t('experimentalFeatures.messages.success.saved'));
    } catch (error) {
      handleError(error, t('experimentalFeatures.messages.error.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [features, t]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <LoadingIndicator layout="stacked" text={t('experimentalFeatures.loading')} spinnerProps={{ size: 'md' }} />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="space-y-field">
        <p className="text-accent-500">{loadError}</p>
        <Button id="retry-load-experimental-features" onClick={load}>
          {t('experimentalFeatures.actions.retry')}
        </Button>
      </div>
    );
  }

  return (
    <SettingsSection
      title={t('experimentalFeatures.alert.title')}
      description={t('experimentalFeatures.alert.description')}
    >
      {experimentalFeatureDefinitions.map((feature) => (
        <SettingsSwitchField
          key={feature.key}
          id={`experimental-feature-toggle-${feature.key}`}
          checked={features[feature.key]}
          disabled={feature.key === 'aiAssistant' && !aiAssistantAllowed}
          onCheckedChange={(checked) => handleToggle(feature.key, checked)}
          label={feature.name}
          help={(
            <>
              {feature.description}
              {feature.key === 'aiAssistant' && !aiAssistantAllowed && (
                <span className="block">{t('experimentalFeatures.features.aiAssistant.restriction')}</span>
              )}
            </>
          )}
        />
      ))}
      <FormActions
        id="experimental-features"
        saveId="save-experimental-features"
        mode="edit"
        isSaving={saving}
        saveDisabled={!hasChanges}
        onSave={handleSave}
        className="justify-start"
      />
    </SettingsSection>
  );
}
