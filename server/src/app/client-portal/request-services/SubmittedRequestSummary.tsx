'use client';

import React, { useSyncExternalStore } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRequestDateTime } from './my-requests/useRequestDateTime';

const subscribeToNothing = () => () => {};

interface SubmittedRequestSummaryProps {
  requestName: string;
  submittedAt: Date | string;
  unknownLabel: string;
}

export function SubmittedRequestSummary({
  requestName,
  submittedAt,
  unknownLabel,
}: SubmittedRequestSummaryProps) {
  const { t } = useTranslation('client-portal/service-requests');
  const formatDateTime = useRequestDateTime();
  // Only the browser knows the viewer's time zone. Rendering only the request
  // name on the server and during hydration keeps the server's zone out of the markup.
  const isClient = useSyncExternalStore(subscribeToNothing, () => true, () => false);

  if (!isClient) {
    return <>{requestName}</>;
  }

  return (
    <>
      {t('submittedBanner.summary', {
        requestName,
        date: formatDateTime(submittedAt, unknownLabel),
        defaultValue: '{{requestName}}, submitted {{date}}',
      })}
    </>
  );
}
