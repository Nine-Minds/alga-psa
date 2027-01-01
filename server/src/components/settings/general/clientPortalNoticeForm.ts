/**
 * Form state for the client portal notice dialog, and its conversion to and from the
 * server's `ClientPortalNoticeInput`. Pure: no React, no I/O.
 */
import {
  NOTICE_DEFAULT_LOCALE_KEY,
  normalizeNoticeInput,
  type ClientPortalNoticeInput,
  type NoticeAudienceType,
  type NoticeContent,
  type NoticeSeverity,
} from '@alga-psa/client-portal/lib/clientPortalNotices';
import type { NoticeDetail } from '@alga-psa/client-portal/lib/clientPortalNoticesDb';

export type NoticeEntryLocale = typeof NOTICE_DEFAULT_LOCALE_KEY | string;

/** One row of the per-locale repeater. The first row is always the default entry. */
export interface NoticeContentEntry {
  locale: NoticeEntryLocale;
  message: string;
  linkLabel: string;
}

export interface NoticeFormState {
  severity: NoticeSeverity;
  entries: NoticeContentEntry[];
  linkUrl: string;
  startsAt: Date | undefined;
  endsAt: Date | undefined;
  dismissible: boolean;
  audienceType: NoticeAudienceType;
  clientIds: string[];
  tagIds: string[];
}

export const emptyNoticeForm = (): NoticeFormState => ({
  severity: 'info',
  entries: [{ locale: NOTICE_DEFAULT_LOCALE_KEY, message: '', linkLabel: '' }],
  linkUrl: '',
  startsAt: undefined,
  endsAt: undefined,
  dismissible: true,
  audienceType: 'all',
  clientIds: [],
  tagIds: [],
});

/**
 * Choosing Critical switches "dismissible" off, and it stays off when the author moves to
 * another severity: re-enabling it is a deliberate act, never a silent side effect.
 */
export function withSeverity(form: NoticeFormState, severity: NoticeSeverity): NoticeFormState {
  return { ...form, severity, dismissible: severity === 'critical' ? false : form.dismissible };
}

const toDate = (value: Date | string | null | undefined): Date | undefined =>
  value ? new Date(value) : undefined;

/** Form state for an existing notice, default entry first, translations in a stable order. */
export function noticeFormFromDetail(notice: NoticeDetail): NoticeFormState {
  const def = notice.content[NOTICE_DEFAULT_LOCALE_KEY];
  const translations = Object.keys(notice.content)
    .filter((key) => key !== NOTICE_DEFAULT_LOCALE_KEY && notice.content[key])
    .sort();
  return {
    severity: notice.severity,
    entries: [
      { locale: NOTICE_DEFAULT_LOCALE_KEY, message: def?.message ?? '', linkLabel: def?.linkLabel ?? '' },
      ...translations.map((locale) => ({
        locale,
        message: notice.content[locale]?.message ?? '',
        linkLabel: notice.content[locale]?.linkLabel ?? '',
      })),
    ],
    linkUrl: notice.link_url ?? '',
    startsAt: toDate(notice.starts_at),
    endsAt: toDate(notice.ends_at),
    dismissible: notice.severity === 'critical' ? false : notice.dismissible,
    audienceType: notice.audience_type,
    clientIds: notice.audience_clients.map((c) => c.id),
    tagIds: notice.audience_tags.map((t) => t.id),
  };
}

/**
 * The locale → content map the server stores. Empty link labels are omitted, and a
 * translation row with no message is left out (the dialog flags it before submitting, so
 * this only matters for the live preview).
 */
export function noticeContentFromEntries(entries: NoticeContentEntry[]): NoticeContent {
  const content: Record<string, { message: string; linkLabel?: string }> = {};
  for (const entry of entries) {
    if (entry.locale !== NOTICE_DEFAULT_LOCALE_KEY && entry.message.trim() === '') continue;
    const linkLabel = entry.linkLabel.trim() === '' ? undefined : entry.linkLabel;
    content[entry.locale] = linkLabel === undefined ? { message: entry.message } : { message: entry.message, linkLabel };
  }
  return content as NoticeContent;
}

/** The input sent to create/update; also what validateNoticeInput checks on the client. */
export function noticeInputFromForm(form: NoticeFormState): ClientPortalNoticeInput {
  const input: ClientPortalNoticeInput = {
    severity: form.severity,
    content: noticeContentFromEntries(form.entries),
    link_url: form.linkUrl.trim() === '' ? null : form.linkUrl.trim(),
    starts_at: form.startsAt ? form.startsAt.toISOString() : null,
    ends_at: form.endsAt ? form.endsAt.toISOString() : null,
    dismissible: form.dismissible,
    audience_type: form.audienceType,
  };
  if (form.audienceType === 'clients') input.audience_client_ids = form.clientIds;
  if (form.audienceType === 'tags') input.audience_tag_ids = form.tagIds;
  return normalizeNoticeInput(input);
}

/** Locales a new translation row may still use: supported, not default, not already taken. */
export function availableTranslationLocales(all: readonly string[], entries: NoticeContentEntry[], forRow?: string): string[] {
  const taken = new Set(entries.map((e) => e.locale));
  return all.filter((locale) => locale === forRow || !taken.has(locale));
}
