'use client';

import { useCallback } from 'react';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';

/**
 * One date-and-time shape for the request list and the request detail page:
 * the viewer's time zone, the app's locale and the client's country format,
 * with the same options as the ticket conversation.
 */
export function useRequestDateTime(): (value: Date | string, unknownLabel: string) => string {
  const { formatDate } = useFormatters();
  return useCallback(
    (value: Date | string, unknownLabel: string) => {
      const date = new Date(value);
      return Number.isNaN(date.getTime())
        ? unknownLabel
        : formatDate(date, { dateStyle: 'medium', timeStyle: 'short' });
    },
    [formatDate],
  );
}
