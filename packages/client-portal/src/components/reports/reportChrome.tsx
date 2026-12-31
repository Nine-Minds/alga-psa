'use client';

/**
 * Shared chrome for the portal's fixed reports: the print-only region and the
 * on-screen tiles. The MSP hub has its own copy of this (msp-composition's
 * `reportPrimitives`) and the portal cannot import it — different app shell,
 * different package graph — so this is the portal's, built on the same
 * `app-print-*` classes the print stylesheet and PrintButton already define.
 */

import type { ReactNode } from 'react';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';

/** The MSP hub's `LoadingReport`, in the portal's own chrome: tiles, then the table. */
export function PortalReportLoading({ id, metrics = 4 }: { id?: string; metrics?: number }) {
  return (
    <div id={id} className="space-y-block">
      {metrics > 0 ? (
        <div className="grid gap-block sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: metrics }).map((_, index) => (
            <Skeleton key={index} className="h-20" />
          ))}
        </div>
      ) : null}
      <Skeleton className="h-64" />
    </div>
  );
}

export function PortalReportPrintRoot({ children }: { children: ReactNode }) {
  return <div className="app-print-root app-print-only">{children}</div>;
}

export function PortalReportPrintHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <header className="app-print-detail-header">
      <h1>{title}</h1>
      {subtitle ? <p className="app-print-detail-subtitle">{subtitle}</p> : null}
    </header>
  );
}

export interface PortalReportMetric {
  label: string;
  value: number | string;
}

export function PortalReportMetrics({ metrics }: { metrics: PortalReportMetric[] }) {
  if (metrics.length === 0) return null;
  return (
    <div className="grid gap-block sm:grid-cols-2 lg:grid-cols-4">
      {metrics.map((metric) => (
        <div
          key={metric.label}
          className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile"
        >
          <p className="text-xs font-medium text-[rgb(var(--color-text-500))]">{metric.label}</p>
          <p className="mt-label text-2xl font-semibold text-[rgb(var(--color-text-900))]">{metric.value}</p>
        </div>
      ))}
    </div>
  );
}

export function PortalReportPrintMetrics({ metrics }: { metrics: PortalReportMetric[] }) {
  if (metrics.length === 0) return null;
  return (
    <section className="app-print-table-section" style={{ marginBottom: '10pt' }}>
      <table className="app-print-table" style={{ tableLayout: 'fixed' }}>
        <tbody>
          <tr>
            {metrics.map((metric) => (
              <td key={metric.label} style={{ verticalAlign: 'top' }}>
                <div
                  style={{
                    fontSize: '8pt',
                    color: 'rgb(var(--color-text-500))',
                    textTransform: 'uppercase',
                    letterSpacing: '0.04em',
                  }}
                >
                  {metric.label}
                </div>
                <div style={{ fontSize: '15pt', fontWeight: 700, marginTop: '2pt' }}>{metric.value}</div>
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </section>
  );
}
