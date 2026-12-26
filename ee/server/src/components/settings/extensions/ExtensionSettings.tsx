'use client';

import { useState, useMemo, useEffect, useRef } from 'react';
import { useParams } from 'next/navigation';
import { Plus, Trash2, Lock, Eye, EyeOff } from 'lucide-react';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { SettingsField, SettingsRow, SettingsSection, SettingsSections, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import SettingsTabSkeleton from '@alga-psa/ui/components/skeletons/SettingsTabSkeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import {
  fetchExtensionById,
  getExtensionApiEndpoints,
  getExtensionSecretsMetadata,
  getExtensionSettings,
  resetExtensionSettings,
  updateExtensionSecrets,
  updateExtensionSettings,
} from '../../../lib/actions/extensionActions';
import {
  createExtensionSchedule,
  deleteExtensionSchedule,
  getDefaultScheduleTimezone,
  listExtensionSchedules,
  runExtensionScheduleNow,
  updateExtensionSchedule,
} from '../../../lib/actions/extensionScheduleActions';
import { Extension, ExtensionSettingDefinition, ExtensionSettingType } from '../../../lib/extensions/types';

const STORED_SECRET_PLACEHOLDER = '__STORED_SECRET_DO_NOT_CHANGE__';

// Local helper to attach automation IDs consistently (data attribute only)
const automationId = (id: string) => ({ 'data-automation-id': id });

export default function ExtensionSettings() {
  const { t } = useTranslation('msp/extensions');
  const scheduleStatusLabels: Record<string, string> = {
    success: t('settings.schedules.statuses.success'),
    error: t('settings.schedules.statuses.error'),
    skipped: t('settings.schedules.statuses.skipped'),
  };
  const params = useParams();
  const extensionId = params?.id as string;

  const [isLoading, setIsLoading] = useState(true);
  const [settingsData, setSettingsData] = useState<Record<string, any>>({});
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [hasChanges, setHasChanges] = useState(false);
  const [secretChanged, setSecretChanged] = useState(false);
  const [extension, setExtension] = useState<Extension | null>(null);
  const [hasStoredSecrets, setHasStoredSecrets] = useState(false);
  const [secretsVersion, setSecretsVersion] = useState<string | null>(null);
  const [customSettings, setCustomSettings] = useState<Array<{ id: string; key: string; value: string; isSensitive: boolean }>>([]);
  const [apiEndpoints, setApiEndpoints] = useState<Array<{ id: string; method: string; path: string; handler: string }>>([]);
  const [schedules, setSchedules] = useState<Array<any>>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [schedulesError, setSchedulesError] = useState<string | null>(null);
  const [newScheduleEndpointId, setNewScheduleEndpointId] = useState<string>('');
  const [newScheduleCron, setNewScheduleCron] = useState<string>('0 0 * * *');
  const [newScheduleTimezone, setNewScheduleTimezone] = useState<string>('UTC');
  const [newSchedulePayload, setNewSchedulePayload] = useState<string>('');
  const didTouchScheduleTimezoneRef = useRef(false);
  const [creatingSchedule, setCreatingSchedule] = useState(false);
  const creatingScheduleRef = useRef(false);
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [editEndpointId, setEditEndpointId] = useState<string>('');
  const [editCron, setEditCron] = useState<string>('');
  const [editTimezone, setEditTimezone] = useState<string>('UTC');
  const [editPayload, setEditPayload] = useState<string>('');

  const allSettingDefinitions = useMemo(() => {
    return extension?.manifest?.settings || [];
  }, [extension]);

  const configSettingDefinitions = useMemo(
    () => allSettingDefinitions.filter((definition) => !definition.encrypted),
    [allSettingDefinitions]
  );

  const secretDefinitions = useMemo(
    () => allSettingDefinitions.filter((definition) => definition.encrypted),
    [allSettingDefinitions]
  );

  // Group settings by category
  const settingsByCategory = useMemo(() => {
    const grouped: Record<string, ExtensionSettingDefinition[]> = {
      'General': []
    };

    configSettingDefinitions.forEach(setting => {
      const category = setting.category || 'General';
      if (!grouped[category]) {
        grouped[category] = [];
      }
      grouped[category].push(setting);
    });

    return grouped;
  }, [configSettingDefinitions]);

  // Categories for tabs
  const categories = useMemo(() => {
    return Object.keys(settingsByCategory);
  }, [settingsByCategory]);

  // Track active tab for controlled Tabs (must be before any early returns)
  const [activeTab, setActiveTab] = useState<string>('');
  useEffect(() => {
    if (categories.length > 0) {
      setActiveTab((prev) => (prev && categories.includes(prev) ? prev : categories[0]));
    }
  }, [categories]);

  // Load extension and settings data
  useEffect(() => {
    const loadExtensionAndSettings = async () => {
      setIsLoading(true);

      try {
        // Load extension data
        const extensionData = await fetchExtensionById(extensionId);
        if (!extensionData) {
          setExtension(null);
          setIsLoading(false);
          return;
        }

        setExtension(extensionData);

        const manifestSettings = extensionData.manifest.settings || [];
        const configDefs = manifestSettings.filter((definition) => !definition.encrypted);
        const secretDefs = manifestSettings.filter((definition) => definition.encrypted);

        const [savedSettings, metadata] = await Promise.all([
          getExtensionSettings(extensionId),
          getExtensionSecretsMetadata(extensionId),
        ]);

        const initialSettings: Record<string, any> = {};
        const manifestKeys = new Set(configDefs.map((d) => d.key));

        configDefs.forEach((def) => {
          const defaultValue = def.defaultValue ?? def.default ?? null;
          initialSettings[def.key] =
            savedSettings?.[def.key] !== undefined ? savedSettings[def.key] : defaultValue;
        });

        // Identify custom settings (those not in manifest)
        const initialCustomSettings: Array<{ id: string; key: string; value: string; isSensitive: boolean }> = [];

        let customSecretKeys: string[] = [];
        try {
          const rawKeys = savedSettings?.['_custom_secret_keys'];
          if (typeof rawKeys === 'string') {
            customSecretKeys = JSON.parse(rawKeys);
          } else if (Array.isArray(rawKeys)) {
            customSecretKeys = rawKeys;
          }
        } catch (e) {
          console.warn('Failed to parse custom secret keys', e);
        }

        if (savedSettings) {
          Object.entries(savedSettings).forEach(([key, value]) => {
            if (!manifestKeys.has(key) && key !== '_custom_secret_keys') {
              initialCustomSettings.push({
                id: Math.random().toString(36).substring(2, 9),
                key,
                value: String(value ?? ''),
                isSensitive: false,
              });
            }
          });
        }

        // Restore custom secret placeholders
        customSecretKeys.forEach((key) => {
          initialCustomSettings.push({
            id: Math.random().toString(36).substring(2, 9),
            key,
            value: STORED_SECRET_PLACEHOLDER,
            isSensitive: true,
          });
        });

        const initialSecrets: Record<string, string> = {};
        secretDefs.forEach((def) => {
          initialSecrets[def.key] = '';
        });

        setSettingsData(initialSettings);
        setCustomSettings(initialCustomSettings);
        setSecretValues(initialSecrets);
        setHasChanges(false);
        setSecretChanged(false);
        setHasStoredSecrets(Boolean(metadata?.hasEnvelope));
        setSecretsVersion(metadata?.secretsVersion ?? null);

        // Load endpoints + schedules for scheduled tasks UI (best-effort; do not block settings load).
        try {
          setSchedulesLoading(true);
          setSchedulesError(null);
          const [endpoints, scheduleRows] = await Promise.all([
            getExtensionApiEndpoints(extensionId),
            listExtensionSchedules(extensionId),
          ]);
          setApiEndpoints(endpoints);
          setSchedules(scheduleRows);

          // Best-effort: default timezone to the current user's timezone (fallback UTC).
          try {
            const tz = await getDefaultScheduleTimezone();
            if (!didTouchScheduleTimezoneRef.current && tz && tz !== 'UTC') {
              setNewScheduleTimezone(tz);
            }
          } catch {
            // Ignore; keep UTC default.
          }
        } catch (scheduleErr) {
          console.warn('Failed to load extension schedules', scheduleErr);
          setSchedulesError(t('messages.loadSchedulesFailed', {
            defaultValue: 'Failed to load extension schedules',
          }));
        } finally {
          setSchedulesLoading(false);
        }
      } catch (error) {
        console.error('Failed to load extension settings', error);
        toast.error(t('messages.loadSettingsFailed'));
      } finally {
        setIsLoading(false);
      }
    };

    loadExtensionAndSettings();
  }, [extensionId]);

  const refreshSchedules = async () => {
    try {
      setSchedulesLoading(true);
      setSchedulesError(null);
      const [endpoints, scheduleRows] = await Promise.all([
        getExtensionApiEndpoints(extensionId),
        listExtensionSchedules(extensionId),
      ]);
      setApiEndpoints(endpoints);
      setSchedules(scheduleRows);
    } catch (e) {
      console.error('Failed to refresh schedules', e);
      setSchedulesError(t('messages.refreshSchedulesFailed', { defaultValue: 'Failed to refresh schedules.' }));
      toast.error(t('messages.refreshSchedulesFailed'));
    } finally {
      setSchedulesLoading(false);
    }
  };

  // Handle settings change
  const handleSettingChange = (key: string, value: any) => {
    setSettingsData(prev => ({
      ...prev,
      [key]: value,
    }));
    setHasChanges(true);
  };

  const handleSecretChange = (key: string, value: string) => {
    setSecretValues((prev) => ({
      ...prev,
      [key]: value,
    }));
    setSecretChanged(true);
  };

  // Custom settings handlers
  const handleAddCustomSetting = () => {
    setCustomSettings((prev) => [
      ...prev,
      { id: Math.random().toString(36).substring(2, 9), key: '', value: '', isSensitive: false },
    ]);
    setHasChanges(true);
  };

  const handleRemoveCustomSetting = (id: string) => {
    setCustomSettings((prev) => prev.filter((item) => item.id !== id));
    setHasChanges(true);
  };

  const handleCustomSettingChange = (id: string, field: 'key' | 'value', newValue: string) => {
    setCustomSettings((prev) =>
      prev.map((item) => (item.id === id ? { ...item, [field]: newValue } : item))
    );
    setHasChanges(true);
  };

  const handleCustomSettingToggleSensitive = (id: string) => {
    setCustomSettings((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const newIsSensitive = !item.isSensitive;
        // Preserve whatever is currently visible in the inputs at toggle time.
        // This avoids dropping unsaved text if state is briefly stale.
        const keyInput = typeof document !== 'undefined'
          ? (document.querySelector(
              `input[data-automation-id="custom-setting-key-${id}"]`
            ) as HTMLInputElement | null)
          : null;
        const valueInput = typeof document !== 'undefined'
          ? (document.querySelector(
              `input[data-automation-id="custom-setting-value-${id}"]`
            ) as HTMLInputElement | null)
          : null;
        const nextKey = keyInput?.value ?? item.key;
        let newValue = valueInput?.value ?? item.value;
        if (!newIsSensitive && newValue === STORED_SECRET_PLACEHOLDER) {
          newValue = '';
        }
        return { ...item, key: nextKey, isSensitive: newIsSensitive, value: newValue };
      })
    );
    setHasChanges(true);
  };

  // Save settings
  const handleSaveSettings = async () => {
    if (secretDefinitions.length > 0 && !hasStoredSecrets) {
      const missingRequired = secretDefinitions.filter(
        (definition) => definition.required && !secretValues[definition.key]
      );
      if (missingRequired.length > 0) {
        toast.error(t('messages.requiredSecretsMissing'));
        return;
      }
      const hasAnySecretInput = Object.values(secretValues).some((value) => value && value.length > 0);
      if (!hasAnySecretInput) {
        toast.error(t('messages.enterSecretValues'));
        return;
      }
    }

    setIsLoading(true);

    try {
      const shouldUpdateConfig = hasChanges;
      let configMessage: string | null = null;

      // Validate custom keys
      const invalidKeys = customSettings.filter(
        (item) => item.key.trim().length > 0 && !/^[a-zA-Z0-9_.-]+$/.test(item.key.trim())
      );

      if (invalidKeys.length > 0) {
        toast.error(t('messages.invalidCustomKey'));
        return;
      }

      // Prepare merged settings (manifest + custom non-sensitive)
      const mergedSettings = { ...settingsData };
      const customSecretKeys: string[] = [];

      customSettings.forEach((item) => {
        const key = item.key.trim();
        if (key.length > 0) {
          if (item.isSensitive) {
            if (item.value.length > 0) {
              // Only add to secrets payload if value is provided (rotation)
            }
            customSecretKeys.push(key);
          } else {
            mergedSettings[key] = item.value;
          }
        }
      });

      // Always save the list of custom secret keys so we can restore the UI
      if (customSecretKeys.length > 0) {
        mergedSettings['_custom_secret_keys'] = customSecretKeys;
      }

      console.log('Saving settings:', { hasChanges, customSecretKeys, mergedSettings });

      // Determine if we need to update config (manifest settings changed OR custom settings changed OR secret keys list needs saving)
      if (hasChanges || customSecretKeys.length > 0) {
        const updateResult = await updateExtensionSettings(extensionId, mergedSettings);
        if (!updateResult.success) {
          toast.error(updateResult.message || t('messages.saveSettingsFailed'));
          return;
        }
        configMessage = updateResult.message || t('messages.settingsSaved', {
          defaultValue: 'Extension settings saved successfully.',
        });
      }

      const secretsPayload = secretDefinitions.reduce<Record<string, string>>((acc, definition) => {
        const raw = secretValues[definition.key] ?? '';
        const trimmed = typeof raw === 'string' ? raw : '';
        if (trimmed.length > 0) {
          acc[definition.key] = trimmed;
        }
        return acc;
      }, {});

      // Add sensitive custom settings to secrets payload
      customSettings.forEach((item) => {
        if (
          item.key &&
          item.key.trim().length > 0 &&
          item.isSensitive &&
          item.value.length > 0 &&
          item.value !== STORED_SECRET_PLACEHOLDER
        ) {
          secretsPayload[item.key.trim()] = item.value;
        }
      });

      const hasSecretsToSave = Object.keys(secretsPayload).length > 0;
      // We should save if we have new secrets (custom or manifest) OR if we have existing manifest secrets that might need clearing/updating (though clearing is handled by empty payload usually, but here we check for existence).
      // Actually, if we have ANY secrets in payload, we must save.
      // If we have NO secrets in payload, but we have stored secrets (manifest ones), we might be clearing them?
      // The original logic was: `if (secretDefinitions.length > 0 && (Object.keys(secretsPayload).length > 0 || !hasStoredSecrets))`
      // This implies: if there are manifest secrets AND (we have values OR we don't have stored secrets yet).
      // We need to extend this to: if (hasSecretsToSave || (secretDefinitions.length > 0 && !hasStoredSecrets))

      if (hasSecretsToSave || (secretDefinitions.length > 0 && !hasStoredSecrets)) {
        const secretResult = await updateExtensionSecrets(extensionId, secretsPayload);
        if (!secretResult.success) {
          toast.error(secretResult.message || t('messages.updateSecretsFailed'));
          return;
        }
        toast.success(secretResult.message || t('messages.secretsUpdated'));
        const metadata = await getExtensionSecretsMetadata(extensionId);
        setHasStoredSecrets(Boolean(metadata?.hasEnvelope));
        setSecretsVersion(metadata?.secretsVersion ?? null);
        setSecretValues(
          secretDefinitions.reduce<Record<string, string>>((acc, definition) => {
            acc[definition.key] = '';
            return acc;
          }, {})
        );
        setSecretChanged(false);
      }

      if (configMessage) {
        toast.success(configMessage);
      }
      if (!configMessage && !(secretDefinitions.length > 0 && (Object.keys(secretsPayload).length > 0 || !hasStoredSecrets))) {
        toast.success(t('messages.settingsSaved'));
      }
      setHasChanges(false);
    } catch (error) {
      console.error('Failed to save extension settings', error);
      toast.error(t('messages.saveSettingsFailed'));
    } finally {
      setIsLoading(false);
    }
  };

  // Reset settings to defaults
  const handleResetToDefaults = async () => {
    if (!confirm(t('settings.confirmReset'))) {
      return;
    }

    setIsLoading(true);

    try {
      const result = await resetExtensionSettings(extensionId);

      if (!result.success) {
        toast.error(result.message || t('messages.resetSettingsFailed'));
        return;
      }

      // Reset local state to defaults
      const defaultSettings: Record<string, any> = {};
      configSettingDefinitions.forEach(def => {
        defaultSettings[def.key] = def.defaultValue !== undefined ? def.defaultValue : def.default ?? null;
      });

      setSettingsData(defaultSettings);
      setCustomSettings([]); // Clear custom settings on reset
      setHasChanges(false);
      setSecretValues(
        secretDefinitions.reduce<Record<string, string>>((acc, definition) => {
          acc[definition.key] = '';
          return acc;
        }, {})
      );
      setSecretChanged(false);

      toast.success(t('messages.settingsReset'));
    } catch (error) {
      console.error('Failed to reset extension settings', error);
      toast.error(t('messages.resetSettingsFailed'));
    } finally {
      setIsLoading(false);
    }
  };

  // Render setting input based on type
  const renderSettingInput = (setting: ExtensionSettingDefinition) => {
    const { key, type, options, placeholder } = setting;
    const value = settingsData[key];
    const automationIdProps = automationId(`extension-setting-${key}`);

    switch (type) {
      case 'string':
        return (
          <Input
            id={`setting-${key}`}
            value={value || ''}
            placeholder={placeholder || ''}
            onChange={(e) => handleSettingChange(key, e.target.value)}
            {...automationIdProps}
          />
        );

      case 'text':
        return (
          <TextArea
            id={`setting-${key}`}
            wrapperClassName="mb-0"
            value={value || ''}
            placeholder={placeholder || ''}
            onChange={(e) => handleSettingChange(key, e.target.value)}
            {...automationIdProps}
          />
        );

      case 'number':
        return (
          <Input
            id={`setting-${key}`}
            type="number"
            value={value === null ? '' : value}
            placeholder={placeholder || ''}
            onChange={(e) => handleSettingChange(key, Number(e.target.value))}
            {...automationIdProps}
          />
        );

      case 'select':
        return (
          <CustomSelect
            options={(options || []).map((opt) => ({ value: opt.value.toString(), label: opt.label }))}
            value={value || ''}
            onValueChange={(val) => handleSettingChange(key, val)}
            placeholder={placeholder || t('settings.selectOption')}
            {...automationIdProps}
          />
        );

      default:
        return (
          <Input
            value={value || ''}
            placeholder={placeholder || ''}
            onChange={(e) => handleSettingChange(key, e.target.value)}
            {...automationIdProps}
          />
        );
    }
  };

  if (isLoading) {
    return (
      <ReflectionContainer id={`extension-settings-${extensionId}`} label={t('settings.heading')} className="h-full">
        <SettingsPageFrame title={t('settings.heading')} crumb={false}>
          <SettingsTabSkeleton showTable={false} showForm />
        </SettingsPageFrame>
      </ReflectionContainer>
    );
  }

  if (!extension) {
    return (
      <SettingsPageFrame
        back={<BackNav id="back-to-extensions-button" href="/msp/settings/extensions" backTo="extensions" />}
        title={t('settings.notFound')}
        subtitle={t('settings.notFoundDescription')}
      >
        {null}
      </SettingsPageFrame>
    );
  }

  const automationIdProps = automationId(`extension-settings-${extensionId}`);

  return (
    <ReflectionContainer id={`extension-settings-${extensionId}`} label={t('settings.heading')} className="h-full">
      <div className="h-full" {...automationIdProps}>
        <SettingsPageFrame
          back={
            <BackNav
              id="back-to-extension-button"
              href={`/msp/settings/extensions/${extensionId}`}
              backTo="extension"
            />
          }
          title={t('settings.nameSuffix', { name: extension.name })}
          actions={
            <>
              <Button
                id="reset-to-defaults-button"
                variant="outline"
                onClick={handleResetToDefaults}
                disabled={isLoading}
              >
                {t('settings.resetToDefaults')}
              </Button>
              <FormActions
                id="extension-settings"
                saveId="save-settings-button"
                mode="edit"
                saveDisabled={isLoading || !hasChanges && !secretChanged}
                onSave={handleSaveSettings}
              />
            </>
          }
        >
          <SettingsSections>
            <SettingsSection title={t('settings.cardTitle')} description={t('settings.cardDescription')}>
              {configSettingDefinitions.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('settings.noConfigurable')}</p>
              ) : (
                <Tabs value={activeTab} onValueChange={setActiveTab}>
                  <TabsList>
                    {categories.map((category) => (
                      <TabsTrigger key={category} value={category}>
                        {category === 'General' ? t('settings.generalCategory', { defaultValue: 'General' }) : category}
                      </TabsTrigger>
                    ))}
                  </TabsList>

                  {categories.map((category) => (
                    <TabsContent key={category} value={category}>
                      <div className="space-y-field">
                        {settingsByCategory[category].map((setting) => {
                          const label = (
                            <>
                              {setting.label || setting.key}
                              {setting.required && <span className="text-destructive ml-1">*</span>}
                            </>
                          );
                          return setting.type === 'boolean' ? (
                            <SettingsSwitchField
                              key={setting.key}
                              id={`setting-${setting.key}`}
                              checked={Boolean(settingsData[setting.key])}
                              onCheckedChange={(checked) => handleSettingChange(setting.key, checked)}
                              label={label}
                              help={setting.description}
                              {...automationId(`extension-setting-${setting.key}`)}
                            />
                          ) : (
                            <SettingsField
                              key={setting.key}
                              label={label}
                              htmlFor={`setting-${setting.key}`}
                              help={setting.description}
                            >
                              {renderSettingInput(setting)}
                            </SettingsField>
                          );
                        })}
                      </div>
                    </TabsContent>
                  ))}
                </Tabs>
              )}
            </SettingsSection>

            <SettingsSection title={t('settings.customConfig.title')} description={t('settings.customConfig.description')}>
              {customSettings.length === 0 && (
                <p className="text-sm text-muted-foreground">{t('settings.customConfig.empty')}</p>
              )}
              {customSettings.map((item) => (
                <SettingsRow key={item.id}>
                  <Input
                    containerClassName="min-w-0 flex-[1_1_8rem]"
                    placeholder={t('settings.customConfig.keyPlaceholder')}
                    value={item.key}
                    onChange={(e) => handleCustomSettingChange(item.id, 'key', e.target.value)}
                    data-automation-id={`custom-setting-key-${item.id}`}
                  />
                  <Input
                    containerClassName="min-w-0 flex-[1_1_8rem]"
                    type={item.isSensitive ? 'password' : 'text'}
                    placeholder={t('settings.customConfig.valuePlaceholder')}
                    value={item.value}
                    onChange={(e) => handleCustomSettingChange(item.id, 'value', e.target.value)}
                    data-automation-id={`custom-setting-value-${item.id}`}
                  />
                  <Button
                    id={`toggle-custom-setting-sensitive-${item.id}`}
                    variant="ghost"
                    onClick={() => handleCustomSettingToggleSensitive(item.id)}
                    className="h-control w-control p-0"
                    title={item.isSensitive ? t('settings.customConfig.markPublic') : t('settings.customConfig.markSensitive')}
                  >
                    {item.isSensitive ? <Lock className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </Button>
                  <Button
                    id={`remove-custom-setting-${item.id}`}
                    variant="ghost"
                    onClick={() => handleRemoveCustomSetting(item.id)}
                    className="h-control w-control p-0 hover:text-destructive"
                    data-automation-id={`remove-custom-setting-${item.id}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </SettingsRow>
              ))}
              <SettingsRow>
                <Button
                  id={customSettings.length === 0 ? 'add-custom-setting-empty-button' : 'add-custom-setting-button'}
                  variant="outline"
                  onClick={handleAddCustomSetting}
                  data-automation-id={customSettings.length === 0 ? 'add-custom-setting-empty' : 'add-custom-setting'}
                >
                  <Plus className="h-4 w-4 mr-2" />
                  {t('settings.customConfig.addEntry')}
                </Button>
              </SettingsRow>
            </SettingsSection>

            <SettingsSection
              title={t('settings.schedules.title')}
              description={t('settings.schedules.description')}
              actions={!schedulesError && !schedulesLoading && apiEndpoints.length > 0 && (
                <Button id="refresh-schedules-button" variant="outline" onClick={refreshSchedules}>
                  {t('settings.schedules.refresh')}
                </Button>
              )}
            >
              {schedulesError ? (
                <div className="text-sm text-destructive">{schedulesError}</div>
              ) : schedulesLoading ? (
                <div className="text-sm text-muted-foreground">{t('settings.schedules.loading')}</div>
              ) : (
                <>
                  {apiEndpoints.length === 0 ? (
                    <div className="text-sm text-muted-foreground">
                      {t('settings.schedules.noEndpoints')}
                    </div>
                  ) : (
                    <>
                      <SettingsRow>
                        <SettingsField label={t('settings.schedules.endpoint')}>
                          <CustomSelect
                            options={apiEndpoints.map((e) => ({
                              value: e.id,
                              label: `${e.method} ${e.path}`,
                            }))}
                            value={newScheduleEndpointId}
                            onValueChange={(val) => setNewScheduleEndpointId(val)}
                            placeholder={t('settings.schedules.selectEndpoint')}
                            {...automationId('extension-schedule-endpoint')}
                          />
                        </SettingsField>
                        <SettingsField label={t('settings.schedules.cron')} className="min-w-0 flex-[1_1_8rem]">
                          <Input
                            value={newScheduleCron}
                            onChange={(e) => setNewScheduleCron(e.target.value)}
                            placeholder="0 0 * * *"
                            {...automationId('extension-schedule-cron')}
                          />
                        </SettingsField>
                        <SettingsField label={t('settings.schedules.timezone')} className="min-w-0 flex-[1_1_8rem]">
                          <Input
                            value={newScheduleTimezone}
                            onChange={(e) => {
                              didTouchScheduleTimezoneRef.current = true;
                              setNewScheduleTimezone(e.target.value);
                            }}
                            placeholder="UTC"
                            {...automationId('extension-schedule-timezone')}
                          />
                        </SettingsField>
                      </SettingsRow>
                      <SettingsField label={t('settings.schedules.payloadLabel')} help={t('settings.schedules.payloadHelp')}>
                        <TextArea
                          wrapperClassName="mb-0"
                          value={newSchedulePayload}
                          onChange={(e) => setNewSchedulePayload(e.target.value)}
                          placeholder='{"example":"value"}'
                          {...automationId('extension-schedule-payload')}
                        />
                      </SettingsField>
                      <SettingsRow>
                        <Button
                          id="create-schedule-button"
                          variant="outline"
                          disabled={!newScheduleEndpointId || schedulesLoading || creatingSchedule}
                          onClick={async () => {
                            if (creatingScheduleRef.current || !newScheduleEndpointId || schedulesLoading) {
                              return;
                            }
                            let payloadJson: any = undefined;
                            const trimmed = newSchedulePayload.trim();
                            if (trimmed.length > 0) {
                              try {
                                payloadJson = JSON.parse(trimmed);
                              } catch {
                                toast.error(t('messages.invalidPayloadJson'));
                                return;
                              }
                            }
                            creatingScheduleRef.current = true;
                            setCreatingSchedule(true);
                            try {
                              const result = await createExtensionSchedule(extensionId, {
                                endpointId: newScheduleEndpointId,
                                cron: newScheduleCron,
                                timezone: newScheduleTimezone,
                                enabled: true,
                                payloadJson,
                              });
                              if (!result.success) {
                                toast.error(result.message || t('messages.createScheduleFailed'));
                                return;
                              }
                              toast.success(t('messages.scheduleCreated'));
                              setNewSchedulePayload('');
                              await refreshSchedules();
                            } finally {
                              creatingScheduleRef.current = false;
                              setCreatingSchedule(false);
                            }
                          }}
                        >
                          {creatingSchedule ? t('settings.schedules.creating') : t('settings.schedules.create')}
                        </Button>
                      </SettingsRow>
                    </>
                  )}

                  {schedules.length === 0 ? (
                    <div className="text-sm text-muted-foreground">{t('settings.schedules.empty')}</div>
                  ) : (
                    <div className="space-y-head">
                      {schedules.map((s: any) => (
                        <div key={s.id} className="flex flex-wrap items-center justify-between gap-toolbar rounded-lg border border-border p-tile">
                          <div className="min-w-0 flex-[1_1_12rem]">
                            {editingScheduleId === s.id ? (
                              <div className="space-y-field">
                                <CustomSelect
                                  options={apiEndpoints.map((e) => ({
                                    value: e.id,
                                    label: `${e.method} ${e.path}`,
                                  }))}
                                  value={editEndpointId}
                                  onValueChange={(val) => setEditEndpointId(val)}
                                  placeholder={t('settings.schedules.selectEndpoint')}
                                />
                                <SettingsRow>
                                  <Input containerClassName="min-w-0 flex-[1_1_8rem]" value={editCron} onChange={(e) => setEditCron(e.target.value)} placeholder="0 0 * * *" />
                                  <Input containerClassName="min-w-0 flex-[1_1_8rem]" value={editTimezone} onChange={(e) => setEditTimezone(e.target.value)} placeholder="UTC" />
                                </SettingsRow>
                                <TextArea
                                  wrapperClassName="mb-0"
                                  value={editPayload}
                                  onChange={(e) => setEditPayload(e.target.value)}
                                  placeholder='{"example":"value"}'
                                />
                                <SettingsRow>
                                  <Button
                                    id={`cancel-edit-schedule-${s.id}`}
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => setEditingScheduleId(null)}
                                  >
                                    {t('settings.schedules.cancel')}
                                  </Button>
                                  <Button
                                    id={`save-schedule-${s.id}`}
                                    size="sm"
                                    variant="outline"
                                    onClick={async () => {
                                      let payloadJson: any = null;
                                      const trimmed = editPayload.trim();
                                      if (trimmed.length > 0) {
                                        try {
                                          payloadJson = JSON.parse(trimmed);
                                        } catch {
                                          toast.error(t('messages.invalidPayloadJson'));
                                          return;
                                        }
                                      } else {
                                        payloadJson = null;
                                      }
                                      const out = await updateExtensionSchedule(extensionId, s.id, {
                                        endpointId: editEndpointId,
                                        cron: editCron,
                                        timezone: editTimezone,
                                        payloadJson,
                                      });
                                      if (!out.success) {
                                        toast.error(out.message || t('messages.updateScheduleFailed'));
                                        return;
                                      }
                                      toast.success(t('messages.scheduleUpdated'));
                                      setEditingScheduleId(null);
                                      await refreshSchedules();
                                    }}
                                  >
                                    {t('common:actions.save')}
                                  </Button>
                                </SettingsRow>
                              </div>
                            ) : (
                              <>
                                <div className="text-sm font-medium truncate">
                                  {s.endpoint_method} {s.endpoint_path}
                                </div>
                                <div className="text-xs text-muted-foreground truncate">
                                  {s.cron} ({s.timezone}){s.last_run_status ? t('settings.schedules.lastStatus', { status: scheduleStatusLabels[s.last_run_status] ?? s.last_run_status }) : ''}
                                </div>
                              </>
                            )}
                          </div>
                          <SettingsRow className="items-center">
                            <Switch
                              checked={Boolean(s.enabled)}
                              onCheckedChange={async (checked) => {
                                const out = await updateExtensionSchedule(extensionId, s.id, { enabled: checked });
                                if (!out.success) {
                                  toast.error(out.message || t('messages.updateScheduleFailed'));
                                  return;
                                }
                                await refreshSchedules();
                              }}
                            />
                            <Button
                              id={`edit-schedule-${s.id}`}
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setEditingScheduleId(s.id);
                                setEditCron(String(s.cron || ''));
                                setEditTimezone(String(s.timezone || 'UTC'));
                                setEditEndpointId(String(s.endpoint_id || ''));
                                setEditPayload(s.payload_json ? JSON.stringify(s.payload_json, null, 2) : '');
                              }}
                              disabled={editingScheduleId === s.id}
                            >
                              {t('settings.schedules.edit')}
                            </Button>
                            <Button
                              id={`run-schedule-now-${s.id}`}
                              variant="outline"
                              size="sm"
                              onClick={async () => {
                                const out = await runExtensionScheduleNow(extensionId, s.id);
                                if (!out.success) {
                                  toast.error(out.message || t('messages.runScheduleFailed'));
                                  return;
                                }
                                toast.success(t('messages.scheduleRunEnqueued'));
                              }}
                            >
                              {t('settings.schedules.runNow')}
                            </Button>
                            <Button
                              id={`delete-schedule-${s.id}`}
                              variant="ghost"
                              size="sm"
                              className="text-destructive hover:text-destructive"
                              onClick={async () => {
                                if (!confirm(t('settings.schedules.confirmDelete'))) return;
                                const out = await deleteExtensionSchedule(extensionId, s.id);
                                if (!out.success) {
                                  toast.error(out.message || t('messages.deleteScheduleFailed'));
                                  return;
                                }
                                toast.success(t('messages.scheduleDeleted'));
                                await refreshSchedules();
                              }}
                            >
                              {t('settings.schedules.delete')}
                            </Button>
                          </SettingsRow>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </SettingsSection>

            {secretDefinitions.length > 0 && (
              <SettingsSection
                title={t('settings.secrets.title')}
                description={(
                  <>
                    {t('settings.secrets.descriptionPrefix')} {hasStoredSecrets ? t('settings.secrets.descriptionHasStored') : t('settings.secrets.descriptionNoStored')}
                    {secretsVersion && (
                      <span className="ml-2 text-xs">{t('settings.secrets.version', { version: secretsVersion })}</span>
                    )}
                  </>
                )}
              >
                {secretDefinitions.map((secret) => (
                  <SettingsField
                    key={secret.key}
                    label={(
                      <>
                        {secret.label || secret.key}
                        {secret.required && <span className="text-destructive ml-1">*</span>}
                      </>
                    )}
                    htmlFor={`secret-${secret.key}`}
                    help={(secret.description || hasStoredSecrets) && (
                      <>
                        {secret.description && <span className="block">{secret.description}</span>}
                        {hasStoredSecrets && <span className="block">{t('settings.secrets.storedHint')}</span>}
                      </>
                    )}
                  >
                    <Input
                      id={`secret-${secret.key}`}
                      type="password"
                      autoComplete="new-password"
                      value={secretValues[secret.key] ?? ''}
                      placeholder={secret.placeholder || t('settings.secrets.valuePlaceholder')}
                      onChange={(e) => handleSecretChange(secret.key, e.target.value)}
                      {...automationId(`extension-secret-${secret.key}`)}
                    />
                  </SettingsField>
                ))}
              </SettingsSection>
            )}
          </SettingsSections>
        </SettingsPageFrame>
      </div>
    </ReflectionContainer>
  );
}
