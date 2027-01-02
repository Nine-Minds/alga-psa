'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { LOCALE_CONFIG, filterPseudoLocales, type SupportedLocale } from '@alga-psa/core/i18n/config';
import { NOTICE_DEFAULT_LOCALE_KEY, isNoticeDismissible } from '@alga-psa/client-portal/lib/clientPortalNotices';
import type { PortalNotice } from '@alga-psa/client-portal/lib/clientPortalNoticesPortalDb';
import { ClientPortalNoticeBarView } from '@alga-psa/client-portal/components/layout/ClientPortalNoticeBar';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { noticeInputFromForm, type NoticeFormState } from './clientPortalNoticeForm';

const DEFAULT_CHOICE = 'default';

interface ClientPortalNoticePreviewProps {
  form: NoticeFormState;
}

/**
 * Renders the unsaved form through the same bar the portal renders, for a chosen locale.
 * Dismiss only hides the preview locally; nothing is persisted and the form is untouched.
 */
export function ClientPortalNoticePreview({ form }: ClientPortalNoticePreviewProps) {
  const { t } = useTranslation('msp/settings');
  const [choice, setChoice] = useState<string>(DEFAULT_CHOICE);
  const [hidden, setHidden] = useState(false);
  const visibleLocales = useMemo(() => filterPseudoLocales(LOCALE_CONFIG.supportedLocales), []);

  const options = useMemo<SelectOption[]>(
    () => [
      { value: DEFAULT_CHOICE, label: t('clientPortalNotices.preview.defaultLocale', { defaultValue: 'Default (no translation)' }) },
      ...visibleLocales.map((locale) => ({
        value: locale,
        label: `${LOCALE_CONFIG.localeNames[locale as SupportedLocale]} (${locale.toUpperCase()})`,
      })),
    ],
    [visibleLocales, t],
  );

  // Same shape the portal receives, built from the form with the same normalization the server applies.
  const notice = useMemo<PortalNotice | null>(() => {
    const input = noticeInputFromForm(form);
    if (input.content.default.message.trim() === '') return null;
    return {
      notice_id: 'preview',
      severity: input.severity,
      content: input.content,
      link_url: input.link_url ?? null,
      dismissible: isNoticeDismissible(input),
      created_at: new Date(),
    };
  }, [form]);

  const signature = JSON.stringify(notice);
  useEffect(() => setHidden(false), [signature]);

  return (
    <div className="space-y-field" id="client-portal-notice-preview">
      <CustomSelect
        id="client-portal-notice-preview-locale"
        label={t('clientPortalNotices.preview.locale', { defaultValue: 'Preview as language' })}
        containerClassName="mb-0"
        options={options}
        value={choice}
        onValueChange={setChoice}
        modal={false}
      />
      <div
        className="overflow-hidden rounded-md border border-[rgb(var(--color-border-200))]"
        id="client-portal-notice-preview-frame"
      >
        {notice && !hidden ? (
          <ClientPortalNoticeBarView
            notices={[notice]}
            // 'default' is not a locale, so it resolves to the default entry and never to the viewer's language.
            locale={choice === DEFAULT_CHOICE ? NOTICE_DEFAULT_LOCALE_KEY : choice}
            onDismiss={() => setHidden(true)}
          />
        ) : (
          <p className="p-empty text-sm text-muted-foreground" id="client-portal-notice-preview-empty">
            {notice
              ? t('clientPortalNotices.preview.dismissed', { defaultValue: 'Dismissed. Change the notice to show it again.' })
              : t('clientPortalNotices.preview.empty', { defaultValue: 'Enter a default message to preview the notice.' })}
          </p>
        )}
      </div>
    </div>
  );
}

export default ClientPortalNoticePreview;
