'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { X } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getActivePlatformNotifications,
  dismissPlatformNotification,
} from '@enterprise/lib/platformNotifications/actions';

type AlertVariant = 'default' | 'destructive' | 'success' | 'warning' | 'info';

/** The fields the banner renders; the shell sends only these, not the full notice. */
export interface PlatformNoticeBannerFields {
  notification_id: string;
  banner_content: string;
  variant: string;
}
type PlatformNotification = PlatformNoticeBannerFields;

function toAlertVariant(variant: string): AlertVariant {
  const valid: AlertVariant[] = ['default', 'destructive', 'success', 'warning', 'info'];
  if (valid.includes(variant as AlertVariant)) return variant as AlertVariant;
  return 'info';
}

export function PlatformNotificationBanner({ initialNotices }: {
  initialNotices?: PromiseLike<PlatformNoticeBannerFields[]>;
} = {}) {
  const { t } = useTranslation('msp/core');
  const [notifications, setNotifications] = useState<PlatformNotification[]>([]);

  useEffect(() => {
    let cancelled = false;

    void Promise.resolve(initialNotices ?? getActivePlatformNotifications()).then((data) => {
      if (!cancelled && Array.isArray(data)) {
        setNotifications(data.map(({ notification_id, banner_content, variant }) => ({ notification_id, banner_content, variant })));
      }
    }).catch(() => {});

    return () => { cancelled = true; };
  }, [initialNotices]);

  if (notifications.length === 0) return null;

  const handleDismiss = async (notificationId: string) => {
    setNotifications((prev) => prev.filter((n) => n.notification_id !== notificationId));
    await dismissPlatformNotification(notificationId);
  };

  return (
    <div className="mx-page-edge mt-page-top flex flex-col gap-head">
      {notifications.map((notification) => (
        <Alert key={notification.notification_id} variant={toAlertVariant(notification.variant)}>
          <AlertDescription>
            <div className="flex items-center gap-toolbar">
              <div
                className="flex-1 text-sm"
                dangerouslySetInnerHTML={{ __html: notification.banner_content }}
              />
              <Link href={`/msp/platform-updates/${notification.notification_id}`} prefetch={false}>
                <Button id={`platform-notif-learn-more-${notification.notification_id}`} size="sm" variant="outline" className="text-xs whitespace-nowrap">
                  {t('banners.platformNotification.learnMore', { defaultValue: 'Learn more' })}
                </Button>
              </Link>
              <Button
                id={`platform-notif-dismiss-${notification.notification_id}`}
                variant="icon"
                size="icon-bare"
                onClick={() => handleDismiss(notification.notification_id)}
                aria-label={t('banners.platformNotification.dismiss', {
                  defaultValue: 'Dismiss notification',
                })}
                className="flex-shrink-0"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ))}
    </div>
  );
}
