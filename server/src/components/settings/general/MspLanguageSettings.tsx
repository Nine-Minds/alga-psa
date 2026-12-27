'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { SettingsField, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { LanguageHierarchyTable } from '@alga-psa/ui/components/LanguageHierarchyTable';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { toast } from 'react-hot-toast';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import { LOCALE_CONFIG, filterPseudoLocales, type SupportedLocale } from '@alga-psa/core/i18n/config';
import {
  getTenantLocaleSettingsAction,
  updateTenantDefaultLocaleAction,
} from '@alga-psa/tenancy/actions/tenant-actions/tenantLocaleActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const MspLanguageSettings = () => {
  const { t } = useTranslation('msp/settings');
  const visibleLocales = useMemo(
    () => filterPseudoLocales(LOCALE_CONFIG.supportedLocales),
    [],
  );
  const [defaultLocale, setDefaultLocale] = useState<SupportedLocale>(
    LOCALE_CONFIG.defaultLocale as SupportedLocale
  );
  const [enabledLocales, setEnabledLocales] = useState<SupportedLocale[]>([
    ...LOCALE_CONFIG.supportedLocales,
  ]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const languageOptions = useMemo((): SelectOption[] => {
    return visibleLocales.map((locale) => ({
      value: locale,
      label: `${LOCALE_CONFIG.localeNames[locale]} (${locale.toUpperCase()})`,
    }));
  }, [visibleLocales]);

  useEffect(() => {
    const loadSettings = async () => {
      try {
        const localeSettings = await getTenantLocaleSettingsAction();
        if (localeSettings) {
          setDefaultLocale(localeSettings.defaultLocale);
          setEnabledLocales(localeSettings.enabledLocales);
        }
      } catch (error) {
        console.error('Failed to load organization language settings:', error);
      } finally {
        setLoading(false);
      }
    };

    loadSettings();
  }, []);

  const handleDefaultLanguageChange = async (newLocale: string) => {
    const locale = newLocale as SupportedLocale;
    if (locale === defaultLocale) return;

    setSaving(true);
    try {
      const updatedEnabledLocales = enabledLocales.includes(locale)
        ? enabledLocales
        : [...enabledLocales, locale];

      await updateTenantDefaultLocaleAction(locale, updatedEnabledLocales);
      setDefaultLocale(locale);
      setEnabledLocales(updatedEnabledLocales);
      toast.success(t('mspLanguage.messages.defaultUpdated', { defaultValue: 'Organization default language updated to {{language}}', language: LOCALE_CONFIG.localeNames[locale] }));
    } catch (error) {
      handleError(error, t('mspLanguage.messages.updateFailed', { defaultValue: 'Failed to update organization language settings' }));
    } finally {
      setSaving(false);
    }
  };

  const handleEnabledLanguagesChange = async (selectedLocales: SupportedLocale[]) => {
    if (!selectedLocales.includes(defaultLocale)) {
      selectedLocales.push(defaultLocale);
    }

    setSaving(true);
    try {
      await updateTenantDefaultLocaleAction(defaultLocale, selectedLocales);
      setEnabledLocales(selectedLocales);
      toast.success(t('language.languagesUpdated'));
    } catch (error) {
      handleError(error, t('mspLanguage.messages.availableUpdateFailed', { defaultValue: 'Failed to update available languages' }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSection title={t('mspLanguage.title')} description={t('mspLanguage.description')}>
      <SettingsField help={t('mspLanguage.help.defaultLanguage')}>
        <CustomSelect
          id="msp-default-language"
          label={t('mspLanguage.fields.defaultLanguage')}
          containerClassName="mb-0"
          options={languageOptions}
          value={defaultLocale}
          onValueChange={handleDefaultLanguageChange}
          disabled={loading || saving}
          placeholder={t('language.selectLanguage')}
          data-automation-id="msp-default-language-select"
        />
      </SettingsField>

      <SettingsField
        label={t('mspLanguage.fields.availableLanguages')}
        help={t('mspLanguage.help.availableLanguages')}
      >
        <div className="space-y-head">
          {visibleLocales.map((locale) => (
            <Checkbox
              key={locale}
              id={`msp-locale-${locale}`}
              label={`${LOCALE_CONFIG.localeNames[locale]} (${locale.toUpperCase()})${locale === defaultLocale ? ' (default)' : ''}`}
              checked={enabledLocales.includes(locale)}
              disabled={locale === defaultLocale || loading || saving}
              onChange={(e) => {
                if (e.target.checked) {
                  handleEnabledLanguagesChange([...enabledLocales, locale]);
                } else {
                  handleEnabledLanguagesChange(enabledLocales.filter((l) => l !== locale));
                }
              }}
              className={locale === defaultLocale ? 'font-medium' : ''}
            />
          ))}
        </div>
      </SettingsField>

      <LanguageHierarchyTable />
    </SettingsSection>
  );
};

export default MspLanguageSettings;
