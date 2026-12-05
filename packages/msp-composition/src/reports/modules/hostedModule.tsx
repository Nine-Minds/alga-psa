'use client';

import { useMemo } from 'react';
import type { ReportRangeInput } from '@alga-psa/reporting/actions/reportRange';
import type { HostedReportWindow } from '@alga-psa/ui/lib/reportHost';
import { hostedWindow } from './reportShared';

/**
 * The hub's window as the calendar-day bounds a hosted report takes, memoised.
 *
 * Memoised because a hosted report refetches when its window changes: a fresh object every render
 * would be a fresh window every render. The hub's own `range` is already stable, so this only has to
 * not undo that.
 */
export function useHostedWindow(range: ReportRangeInput | undefined): HostedReportWindow {
  return useMemo(() => hostedWindow(range), [range]);
}
