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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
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
            className="max-w-md"
            {...automationIdProps}
          />
        );

      case 'text':
        return (
          <TextArea
            id={`setting-${key}`}
            value={value || ''}
            placeholder={placeholder || ''}
            onChange={(e) => handleSettingChange(key, e.target.value)}
            className="max-w-md"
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
            className="max-w-md"
            {...automationIdProps}
          />
        );

      case 'boolean':
        return (
          <Switch
            id={`setting-${key}`}
            checked={Boolean(value)}
            onCheckedChange={(checked) => handleSettingChange(key, checked)}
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
            className="max-w-md"
            {...automationIdProps}
          />
        );

      default:
        return (
          <Input
            value={value || ''}
            placeholder={placeholder || ''}
            onChange={(e) => handleSettingChange(key, e.target.value)}
            className="max-w-md"
            {...automationIdProps}
          />
        );
    }
  };

  if (isLoading) {
    return (
      <ReflectionContainer id={`extension-settings-${extensionId}`} label={t('settings.heading')}>
        <div className="p-6 space-y-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <Skeleton className="h-8 w-8" />
              <Skeleton className="h-8 w-64" />
            </div>
            <div className="flex gap-2">
              <Skeleton className="h-10 w-36" />
              <Skeleton className="h-10 w-32" />
            </div>
          </div>

          <Card>
            <CardHeader>
              <Skeleton className="h-6 w-48" />
              <Skeleton className="h-4 w-3/4" />
            </CardHeader>
            <CardContent className="space-y-4">
              <Skeleton className="h-10 w-40" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <Skeleton className="h-6 w-52" />
              <Skeleton className="h-4 w-2/3" />
            </CardHeader>
            <CardContent className="space-y-3">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </CardContent>
          </Card>
        </div>
      </ReflectionContainer>
    );
  }

  if (!extension) {
    return (
      <div className="flex items-start gap-3 p-6">
        <BackNav id="back-to-extensions-button" href="/msp/settings/extensions" backTo="extensions" />
        <div className="flex-1 text-center">
          <h2 className="text-xl font-medium">{t('settings.notFound')}</h2>
          <p className="text-gray-500 mt-2">{t('settings.notFoundDescription')}</p>
        </div>
      </div>
    );
  }

  const automationIdProps = automationId(`extension-settings-${extensionId}`);

  return (
    <ReflectionContainer id={`extension-settings-${extensionId}`} label={t('settings.heading')}>
      <div className="p-6" {...automationIdProps}>
        <PageHeader
          className="mb-6"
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
        />

        <Card>
          <CardHeader>
            <CardTitle>{t('settings.cardTitle')}</CardTitle>
            <CardDescription>
              {t('settings.cardDescription')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {configSettingDefinitions.length === 0 ? (
              <div className="text-center py-8">
                <p className="text-gray-500">{t('settings.noConfigurable')}</p>
              </div>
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
                    <div className="space-y-6">
                      {settingsByCategory[category].map((setting) => (
                        <div key={setting.key} className="grid gap-2">
                          <div className="flex items-center justify-between">
                            <label
                              htmlFor={`setting-${setting.key}`}
                              className="text-sm font-medium"
                            >
                              {setting.label || setting.key}
                              {setting.required && <span className="text-destructive ml-1">*</span>}
                            </label>
                          </div>
                          {setting.description && (
                            <p className="text-sm text-gray-500 mb-1">{setting.description}</p>
                          )}
                          {renderSettingInput(setting)}
                        </div>
                      ))}
                    </div>
                  </TabsContent>
                ))}
              </Tabs>
            )}
          </CardContent>
        </Card>

        <Card className="mt-6">
          <CardHeader>
            <CardTitle>{t('settings.customConfig.title')}</CardTitle>
            <CardDescription>
              {t('settings.customConfig.description')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {customSettings.length === 0 ? (
              <div className="text-center py-6 border-2 border-dashed border-gray-200 rounded-lg mb-4">
                <p className="text-gray-500 mb-2">{t('settings.customConfig.empty')}</p>
                <Button
                  id="add-custom-setting-empty-button"
                  variant="outline"
                  size="sm"
                  onClick={handleAddCustomSetting}
                  className="mt-2"
                  data-automation-id="add-custom-setting-empty"
                >
                  <Plus className="h-4 w-4 mr-2" />
                  {t('settings.customConfig.addEntry')}
                </Button>
              </div>
            ) : (
              <div className="space-y-4">
                {customSettings.map((item) => (
                  <div key={item.id} className="flex items-start gap-3">
                    <div className="flex-1">
                      <Input
                        placeholder={t('settings.customConfig.keyPlaceholder')}
                        value={item.key}
                        onChange={(e) => handleCustomSettingChange(item.id, 'key', e.target.value)}
                        data-automation-id={`custom-setting-key-${item.id}`}
                      />
                    </div>
                    <div className="flex-1 relative">
                      <Input
                        type={item.isSensitive ? 'password' : 'text'}
                        placeholder={t('settings.customConfig.valuePlaceholder')}
                        value={item.value}
                        onChange={(e) => handleCustomSettingChange(item.id, 'value', e.target.value)}
                        data-automation-id={`custom-setting-value-${item.id}`}
                        className="pr-10"
                      />
                      <button
                        type="button"
                        onClick={() => handleCustomSettingToggleSensitive(item.id)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                        title={item.isSensitive ? t('settings.customConfig.markPublic') : t('settings.customConfig.markSensitive')}
                      >
                        {item.isSensitive ? <Lock className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                    <Button
                      id={`remove-custom-setting-${item.id}`}
                      variant="ghost"
                      size="icon"
                      onClick={() => handleRemoveCustomSetting(item.id)}
                      className="text-gray-500 hover:text-destructive"
                      data-automation-id={`remove-custom-setting-${item.id}`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
                <div className="pt-2">
                  <Button
                    id="add-custom-setting-button"
                    variant="outline"
                    size="sm"
                    onClick={handleAddCustomSetting}
                    data-automation-id="add-custom-setting"
                  >
                    <Plus className="h-4 w-4 mr-2" />
                    {t('settings.customConfig.addEntry')}
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="mt-6">
          <CardHeader>
            <CardTitle>{t('settings.schedules.title')}</CardTitle>
            <CardDescription>
              {t('settings.schedules.description')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {schedulesError ? (
              <div className="text-sm text-destructive">{schedulesError}</div>
            ) : schedulesLoading ? (
              <div className="text-sm text-gray-500">{t('settings.schedules.loading')}</div>
            ) : (
              <div className="space-y-6">
                {apiEndpoints.length === 0 ? (
                  <div className="text-sm text-gray-500">
                    {t('settings.schedules.noEndpoints')}
                  </div>
                ) : (
                  <div className="grid gap-3 max-w-2xl">
                    <div className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
                      <div className="md:col-span-2">
                        <label className="text-sm font-medium">{t('settings.schedules.endpoint')}</label>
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
                      </div>
                      <div>
                        <label className="text-sm font-medium">{t('settings.schedules.cron')}</label>
                        <Input
                          value={newScheduleCron}
                          onChange={(e) => setNewScheduleCron(e.target.value)}
                          placeholder="0 0 * * *"
                          {...automationId('extension-schedule-cron')}
                        />
                      </div>
                      <div>
                        <label className="text-sm font-medium">{t('settings.schedules.timezone')}</label>
                        <Input
                          value={newScheduleTimezone}
                          onChange={(e) => {
                            didTouchScheduleTimezoneRef.current = true;
                            setNewScheduleTimezone(e.target.value);
                          }}
                          placeholder="UTC"
                          {...automationId('extension-schedule-timezone')}
                        />
                      </div>
                    </div>
                    <div className="grid gap-2 max-w-2xl">
                      <label className="text-sm font-medium">{t('settings.schedules.payloadLabel')}</label>
                      <TextArea
                        value={newSchedulePayload}
                        onChange={(e) => setNewSchedulePayload(e.target.value)}
                        placeholder='{"example":"value"}'
                        {...automationId('extension-schedule-payload')}
                      />
                      <div className="text-xs text-gray-500">
                        {t('settings.schedules.payloadHelp')}
                      </div>
                    </div>
                    <div className="flex gap-2">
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
                      <Button
                        id="refresh-schedules-button"
                        variant="ghost"
                        disabled={schedulesLoading}
                        onClick={refreshSchedules}
                      >
                        {t('settings.schedules.refresh')}
                      </Button>
                    </div>
                  </div>
                )}

                {schedules.length === 0 ? (
                  <div className="text-sm text-gray-500">{t('settings.schedules.empty')}</div>
                ) : (
                  <div className="space-y-3">
                    {schedules.map((s: any) => (
                      <div key={s.id} className="flex items-center justify-between gap-4 border rounded-md p-3">
                        <div className="min-w-0">
                          {editingScheduleId === s.id ? (
                            <div className="grid gap-2 max-w-xl">
                              <CustomSelect
                                options={apiEndpoints.map((e) => ({
                                  value: e.id,
                                  label: `${e.method} ${e.path}`,
                                }))}
                                value={editEndpointId}
                                onValueChange={(val) => setEditEndpointId(val)}
                                placeholder={t('settings.schedules.selectEndpoint')}
                              />
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                <Input value={editCron} onChange={(e) => setEditCron(e.target.value)} placeholder="0 0 * * *" />
                                <Input value={editTimezone} onChange={(e) => setEditTimezone(e.target.value)} placeholder="UTC" />
                              </div>
                              <TextArea
                                value={editPayload}
                                onChange={(e) => setEditPayload(e.target.value)}
                                placeholder='{"example":"value"}'
                              />
                              <div className="flex gap-2">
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
                              </div>
                            </div>
                          ) : (
                            <>
                              <div className="text-sm font-medium truncate">
                                {s.endpoint_method} {s.endpoint_path}
                              </div>
                              <div className="text-xs text-gray-500 truncate">
                                {s.cron} ({s.timezone}){s.last_run_status ? t('settings.schedules.lastStatus', { status: scheduleStatusLabels[s.last_run_status] ?? s.last_run_status }) : ''}
                              </div>
                            </>
                          )}
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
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
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {secretDefinitions.length > 0 && (
          <Card className="mt-6">
            <CardHeader>
              <CardTitle>{t('settings.secrets.title')}</CardTitle>
              <CardDescription>
                {t('settings.secrets.descriptionPrefix')} {hasStoredSecrets ? t('settings.secrets.descriptionHasStored') : t('settings.secrets.descriptionNoStored')}
                {secretsVersion && (
                  <span className="ml-2 text-xs text-gray-500">{t('settings.secrets.version', { version: secretsVersion })}</span>
                )}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-6">
                {secretDefinitions.map((secret) => {
                  const automationProps = automationId(`extension-secret-${secret.key}`)
                  const value = secretValues[secret.key] ?? ''
                  return (
                    <div key={secret.key} className="grid gap-2">
                      <div className="flex items-center justify-between">
                        <label htmlFor={`secret-${secret.key}`} className="text-sm font-medium">
                          {secret.label || secret.key}
                          {secret.required && <span className="text-destructive ml-1">*</span>}
                        </label>
                      </div>
                      {secret.description && (
                        <p className="text-sm text-gray-500 mb-1">{secret.description}</p>
                      )}
                      <Input
                        id={`secret-${secret.key}`}
                        type="password"
                        autoComplete="new-password"
                        value={value}
                        placeholder={secret.placeholder || t('settings.secrets.valuePlaceholder')}
                        onChange={(e) => handleSecretChange(secret.key, e.target.value)}
                        className="max-w-md"
                        {...automationProps}
                      />
                      {hasStoredSecrets && (
                        <p className="text-xs text-gray-500">
                          {t('settings.secrets.storedHint')}
                        </p>
                      )}
                    </div>
                  )
                })}
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </ReflectionContainer >
  );
}
