'use client';

import React, { useEffect, useRef } from 'react';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { recordPlatformNotificationDetailView } from '@enterprise/lib/platformNotifications/actions';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { RecordHeading, RecordPage } from '@alga-psa/ui/components/RecordPage';
import { Card } from '@alga-psa/ui/components/Card';

interface PlatformUpdateDetailProps {
  notificationId: string;
  title: string;
  detailContent: string;
  variant: string;
  createdAt: string;
}

type AlertVariant = 'default' | 'destructive' | 'success' | 'warning' | 'info';

function toAlertVariant(v: string): AlertVariant {
  const valid: AlertVariant[] = ['default', 'destructive', 'success', 'warning', 'info'];
  if (valid.includes(v as AlertVariant)) return v as AlertVariant;
  return 'info';
}

export function PlatformUpdateDetail({
  notificationId,
  title,
  detailContent,
  variant: variantProp,
  createdAt,
}: PlatformUpdateDetailProps) {
  const { t } = useTranslation('msp/profile');
  const { formatDate } = useFormatters();
  const viewRecorded = useRef(false);
  const variant = toAlertVariant(variantProp);
  const label = t(`platformUpdates.detail.labels.${variantProp}`, {
    defaultValue: t('platformUpdates.detail.labels.default', { defaultValue: 'Notice' }),
  });

  // Record detail view on client mount — avoids overcounting from prefetch/RSC renders
  useEffect(() => {
    if (viewRecorded.current) return;
    viewRecorded.current = true;
    recordPlatformNotificationDetailView(notificationId).catch(() => {});
  }, [notificationId]);

  return (
    <RecordPage>
      <RecordHeading back={<BackNav id="platform-update-back" backTo="previous" />} title={title} />
      <Card className="max-w-3xl p-card">
        <Alert variant={variant} className="mb-block">
          <AlertDescription>
            <div className="flex items-center gap-toolbar">
              <span className="text-sm font-medium">{label}</span>
              <span className="text-xs text-[rgb(var(--color-text-400))]">
                {formatDate(createdAt)}
              </span>
            </div>
          </AlertDescription>
        </Alert>

        <div
          className="prose prose-sm dark:prose-invert max-w-none text-[rgb(var(--color-text-700))]"
          dangerouslySetInnerHTML={{ __html: detailContent }}
        />
      </Card>
    </RecordPage>
  );
}
