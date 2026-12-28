'use client';

import React, { useSyncExternalStore } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useRequestDateTime } from '../useRequestDateTime';

const SENTENCES = {
  submittedAt: 'Submitted: {{date}}',
  lastUpdated: 'Last updated {{date}}',
} as const;

const subscribeToNothing = () => () => {};

interface RequestDateTimeProps {
  value: Date | string;
  unknownLabel: string;
  /** Wraps the date in a translated `submissionDetail` sentence; without it the date stands alone. */
  sentence?: keyof typeof SENTENCES;
}

export function RequestDateTime({ value, unknownLabel, sentence }: RequestDateTimeProps) {
  const { t } = useTranslation('client-portal/service-requests');
  const formatDateTime = useRequestDateTime();
  // Only the browser knows the viewer's time zone. Rendering nothing on the server
  // and during hydration keeps the server's zone out of the markup.
  const isClient = useSyncExternalStore(subscribeToNothing, () => true, () => false);

  if (!isClient) return null;

  const date = formatDateTime(value, unknownLabel);
  return <>{sentence ? t(`submissionDetail.${sentence}`, { date, defaultValue: SENTENCES[sentence] }) : date}</>;
}
