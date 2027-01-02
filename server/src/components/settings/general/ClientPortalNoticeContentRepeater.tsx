'use client';

import React, { useMemo } from 'react';
import { Trash2 } from 'lucide-react';
import { LOCALE_CONFIG, filterPseudoLocales, type SupportedLocale } from '@alga-psa/core/i18n/config';
import {
  NOTICE_DEFAULT_LOCALE_KEY,
  NOTICE_LINK_LABEL_MAX_LENGTH,
  NOTICE_MESSAGE_MAX_LENGTH,
} from '@alga-psa/client-portal/lib/clientPortalNotices';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { FieldError } from '@alga-psa/ui/components/FieldParts';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { availableTranslationLocales, type NoticeContentEntry } from './clientPortalNoticeForm';

interface ClientPortalNoticeContentRepeaterProps {
  entries: NoticeContentEntry[];
  onChange: (entries: NoticeContentEntry[]) => void;
  /** Translated validation text for a dotted path such as `content.fr.message`. */
  errorFor: (path: string) => string | undefined;
  /** Whether a link URL is set; link labels are only meaningful with one. */
  hasLinkUrl: boolean;
  disabled?: boolean;
}

/** Locale id fragment: `default`, `fr`, `pt`... (stable for automation). */
const rowKey = (locale: string) => locale;

/**
 * The per-locale content repeater (PRD open question 3). The default entry is always first
 * and cannot be removed; each translation picks a locale from the portal's supported
 * locales, the same list the Default language select on this screen offers.
 */
export function ClientPortalNoticeContentRepeater({
  entries,
  onChange,
  errorFor,
  hasLinkUrl,
  disabled = false,
}: ClientPortalNoticeContentRepeaterProps) {
  const { t } = useTranslation('msp/settings');
  const visibleLocales = useMemo(() => filterPseudoLocales(LOCALE_CONFIG.supportedLocales), []);
  const remaining = availableTranslationLocales(visibleLocales, entries);

  const localeLabel = (locale: string) =>
    `${LOCALE_CONFIG.localeNames[locale as SupportedLocale] ?? locale} (${locale.toUpperCase()})`;

  const update = (index: number, patch: Partial<NoticeContentEntry>) =>
    onChange(entries.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));

  const addTranslation = () => {
    const next = remaining[0];
    if (!next) return;
    onChange([...entries, { locale: next, message: '', linkLabel: '' }]);
  };

  const removeTranslation = (index: number) => {
    if (entries[index]?.locale === NOTICE_DEFAULT_LOCALE_KEY) return;
    onChange(entries.filter((_, i) => i !== index));
  };

  return (
    <div className="space-y-field" id="client-portal-notice-content-repeater">
      {entries.map((entry, index) => {
        const isDefault = entry.locale === NOTICE_DEFAULT_LOCALE_KEY;
        const key = rowKey(entry.locale);
        const messageError = errorFor(`content.${entry.locale}.message`);
        const labelError = errorFor(`content.${entry.locale}.linkLabel`);
        const localeError = errorFor(`content.${entry.locale}`);
        const localeOptions: SelectOption[] = availableTranslationLocales(visibleLocales, entries, entry.locale).map(
          (locale) => ({ value: locale, label: localeLabel(locale) }),
        );
        return (
          <div
            key={`${index}-${isDefault ? 'default' : 'translation'}`}
            id={`client-portal-notice-entry-${key}`}
            className="space-y-field rounded-md border border-[rgb(var(--color-border-200))] p-tile"
          >
            <div className="flex items-end justify-between gap-toolbar">
              {isDefault ? (
                <p className="text-sm font-medium" id={`client-portal-notice-entry-${key}-heading`}>
                  {t('clientPortalNotices.content.defaultHeading', { defaultValue: 'Default message' })}
                </p>
              ) : (
                <CustomSelect
                  id={`client-portal-notice-entry-${key}-locale`}
                  label={t('clientPortalNotices.content.locale', { defaultValue: 'Language' })}
                  containerClassName="mb-0"
                  options={localeOptions}
                  value={entry.locale}
                  onValueChange={(locale) => update(index, { locale })}
                  disabled={disabled}
                  modal={false}
                />
              )}
              {!isDefault && (
                <Button
                  id={`client-portal-notice-entry-${key}-remove-button`}
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => removeTranslation(index)}
                  disabled={disabled}
                  aria-label={t('clientPortalNotices.content.removeTranslation', {
                    defaultValue: 'Remove translation',
                  })}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </Button>
              )}
            </div>
            {localeError && (
              <FieldError messages={[localeError as string]} />
            )}

            <div>
              <TextArea
                id={`client-portal-notice-entry-${key}-message`}
                label={
                  isDefault
                    ? t('clientPortalNotices.content.message', { defaultValue: 'Message' })
                    : t('clientPortalNotices.content.translatedMessage', { defaultValue: 'Translated message' })
                }
                required={isDefault}
                value={entry.message}
                maxLength={NOTICE_MESSAGE_MAX_LENGTH}
                rows={3}
                disabled={disabled}
                onChange={(event) => update(index, { message: event.target.value })}
              />
              <p
                className="mt-help text-xs text-muted-foreground"
                id={`client-portal-notice-entry-${key}-message-count`}
              >
                {t('clientPortalNotices.content.characterCount', {
                  length: entry.message.length,
                  max: NOTICE_MESSAGE_MAX_LENGTH,
                  defaultValue: '{{length}} / {{max}}',
                })}
              </p>
              {messageError && (
                <FieldError messages={[messageError as string]} />
              )}
            </div>

            <div>
              <Input
                id={`client-portal-notice-entry-${key}-link-label`}
                label={t('clientPortalNotices.content.linkLabel', { defaultValue: 'Link label (optional)' })}
                value={entry.linkLabel}
                maxLength={NOTICE_LINK_LABEL_MAX_LENGTH}
                disabled={disabled || !hasLinkUrl}
                placeholder={t('clientPortalNotices.content.linkLabelPlaceholder', { defaultValue: 'Learn more' })}
                containerClassName="mb-0"
                onChange={(event) => update(index, { linkLabel: event.target.value })}
              />
              {labelError && (
                <FieldError messages={[labelError as string]} />
              )}
            </div>
          </div>
        );
      })}

      <Button
        id="client-portal-notice-add-translation-button"
        type="button"
        variant="outline"
        size="sm"
        onClick={addTranslation}
        disabled={disabled || remaining.length === 0}
      >
        {t('clientPortalNotices.content.addTranslation', { defaultValue: 'Add translation' })}
      </Button>
    </div>
  );
}

export default ClientPortalNoticeContentRepeater;
