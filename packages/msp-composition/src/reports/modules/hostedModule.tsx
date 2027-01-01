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

/**
 * Hosted, with no window: what a snapshot report is handed.
 *
 * The contract book and the pipeline report cover a window the reader does not choose, so the hub has
 * no bounds to give them — but they still have to know they are hosted, or they draw their own heading
 * and their own Print button under the hub's. An open-ended window says exactly that, and the constant
 * is shared so the object identity cannot send a report into a refetch loop.
 */
export const HOSTED_SNAPSHOT: HostedReportWindow = { from: '', to: '' };
