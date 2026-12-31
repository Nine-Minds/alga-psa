'use client';

import SlaDashboardView from '@alga-psa/sla/components/dashboard/SlaDashboardView';
import { useHostedWindow } from './hostedModule';
import type { ReportModuleProps } from '../reportModules';

/**
 * SLA attainment in the hub's detail pane.
 *
 * The same view the SLA settings tab mounts, reporting on the hub's window instead of its own
 * selector — so the range control sits where every other report's does, and the URL describes it.
 */
export default function SlaAttainmentReport({ range }: ReportModuleProps) {
  return <SlaDashboardView hostedRange={useHostedWindow(range)} />;
}
