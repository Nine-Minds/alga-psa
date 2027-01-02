'use client';

import { useState } from 'react';
import { X } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { dismissClientPortalNotice } from '../../actions/client-portal-actions/clientPortalNoticeActions';
import {
  isAllowedNoticeLinkUrl,
  isNoticeDismissible,
  resolveNoticeContent,
  type NoticeSeverity,
} from '../../lib/clientPortalNotices';
import type { PortalNotice } from '../../lib/clientPortalNoticesPortalDb';

/** Most notices shown before the rest collapse behind "+N more" (PRD: default 3). */
export const MAX_VISIBLE_NOTICES = 3;

type NoticeAlertVariant = 'info' | 'warning' | 'destructive';

/** The one place severity becomes a visual treatment. Exhaustive over NoticeSeverity. */
export const NOTICE_ALERT_VARIANT: Record<NoticeSeverity, NoticeAlertVariant> = {
  info: 'info',
  warning: 'warning',
  critical: 'destructive',
};

interface ClientPortalNoticeBarViewProps {
  notices: PortalNotice[];
  /** Locale the message is resolved for. Defaults to the viewer's own language. */
  locale?: string | null;
  /** Called when a dismiss control is pressed. The view never persists anything itself. */
  onDismiss: (noticeId: string) => void;
}

/**
 * The bar as a client sees it, with no knowledge of how dismissal is stored. The live bar
 * persists through `dismissClientPortalNotice`; the MSP authoring preview only hides locally.
 */
export function ClientPortalNoticeBarView({ notices, locale, onDismiss }: ClientPortalNoticeBarViewProps) {
  const { t, i18n } = useTranslation('client-portal');
  const [expanded, setExpanded] = useState(false);

  if (notices.length === 0) return null;

  const overflow = Math.max(0, notices.length - MAX_VISIBLE_NOTICES);
  const shown = expanded ? notices : notices.slice(0, MAX_VISIBLE_NOTICES);
  const resolveLocale = locale ?? i18n?.language;

  return (
    <div id="client-portal-notice-bar" data-testid="client-portal-notice-bar">
      {shown.map((notice) => {
        const content = resolveNoticeContent(notice.content, resolveLocale);
        const showLink = isAllowedNoticeLinkUrl(notice.link_url);
        return (
          <Alert
            key={notice.notice_id}
            id={`client-portal-notice-${notice.notice_id}`}
            variant={NOTICE_ALERT_VARIANT[notice.severity]}
            className="rounded-none border-x-0 border-t-0 px-card-x py-list-row shadow-none [&>svg]:top-2.5"
          >
            <AlertDescription className="flex min-h-control-xs items-center justify-between gap-toolbar">
              <span className="min-w-0">
                <span className="sr-only">
                  {t(`notices.severity.${notice.severity}`, { defaultValue: notice.severity })}:{' '}
                </span>
                <span data-testid="client-portal-notice-message">{content.message}</span>
                {showLink && (
                  <>
                    {' '}
                    <a
                      href={notice.link_url as string}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-medium underline underline-offset-2"
                    >
                      {content.linkLabel ?? t('notices.defaultLinkLabel', { defaultValue: 'Learn more' })}
                    </a>
                  </>
                )}
              </span>
              {isNoticeDismissible(notice) && (
                <Button
                  id={`client-portal-notice-dismiss-${notice.notice_id}`}
                  type="button"
                  variant="icon"
                  size="icon"
                  className="shrink-0"
                  aria-label={t('notices.dismiss', { defaultValue: 'Dismiss notice' })}
                  onClick={() => onDismiss(notice.notice_id)}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </Button>
              )}
            </AlertDescription>
          </Alert>
        );
      })}
      {overflow > 0 ? (
        <div className="flex justify-end border-b border-[rgb(var(--color-border-200))] px-card-x py-fact">
          <Button
            id="client-portal-notice-toggle-button"
            type="button"
            variant="ghost"
            size="xs"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded
              ? t('notices.showFewer', { defaultValue: 'Show fewer' })
              : t('notices.showMore', { remaining: overflow, defaultValue: '+{{remaining}} more' })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}


interface ClientPortalNoticeBarProps {
  notices: PortalNotice[];
}

export function ClientPortalNoticeBar({ notices }: ClientPortalNoticeBarProps) {
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(new Set());

  const setDismissed = (noticeId: string, dismissed: boolean) =>
    setDismissedIds((prev) => {
      const next = new Set(prev);
      if (dismissed) next.add(noticeId);
      else next.delete(noticeId);
      return next;
    });

  // Optimistic: hide now, persist after. A refused or failed write brings the notice back,
  // except `not_found`, which means it is no longer visible to this user (expired, edited,
  // or out of audience), so it stays hidden.
  const dismiss = async (noticeId: string) => {
    setDismissed(noticeId, true);
    try {
      const result = await dismissClientPortalNotice(noticeId);
      if (result.success === false && result.code !== 'not_found') setDismissed(noticeId, false);
    } catch {
      setDismissed(noticeId, false);
    }
  };

  return (
    <ClientPortalNoticeBarView
      notices={notices.filter((n) => !dismissedIds.has(n.notice_id))}
      onDismiss={(noticeId) => void dismiss(noticeId)}
    />
  );
}

export default ClientPortalNoticeBar;
