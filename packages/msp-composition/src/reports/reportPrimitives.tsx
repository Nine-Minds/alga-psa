'use client';

import Link from 'next/link';
import { useId, type ReactNode } from 'react';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

export const isReportActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

/** A reader the access rules refuse gets a sentence, not the styling of a fault. */
export function ReportNoAccess({ id, message }: { id: string; message: string }) {
  return <p id={id} className="text-sm text-[rgb(var(--color-text-600))]">{message}</p>;
}

export function formatHours(value: number): string {
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })}h`;
}

export function ReportTicketLink({ href, children, className = '' }: { href?: string; children: ReactNode; className?: string }) {
  const id = useId();
  if (!href) return <>{children}</>;
  return (
    <Link
      id={`report-ticket-link-${id}`}
      href={href}
      className={`rounded-sm text-[rgb(var(--color-primary-600))] underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${className}`}
    >
      {children}
    </Link>
  );
}

export function MetricCard({ label, value, href }: { label: string; value: ReactNode; href?: string }) {
  const id = useId();
  const content = (
    <>
      <span className="block text-xs font-medium text-[rgb(var(--color-text-500))]">{label}</span>
      <span className="mt-label block text-2xl font-semibold">{value}</span>
    </>
  );
  const className = 'block rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile';
  return href ? (
    <Link
      id={`report-metric-link-${id}`}
      href={href}
      className={`${className} text-[rgb(var(--color-primary-600))] underline underline-offset-4 hover:border-[rgb(var(--color-primary-500))] focus-visible:outline focus-visible:outline-2`}
    >
      {content}
    </Link>
  ) : <div className={`${className} text-[rgb(var(--color-text-900))]`}>{content}</div>;
}

export interface PrintMetric {
  label: string;
  value: number | string;
}

export function PrintHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <header className="app-print-detail-header">
      <h1>{title}</h1>
      <p className="app-print-detail-subtitle">{subtitle}</p>
    </header>
  );
}

export function PrintSummary({ metrics }: { metrics: PrintMetric[] }) {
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

export function PrintReportRoot({ children }: { children: ReactNode }) {
  return <div className="app-print-root app-print-only">{children}</div>;
}

export function LoadingReport() {
  return (
    <div className="space-y-block">
      <div className="grid gap-block md:grid-cols-4">
        <Skeleton className="h-20" />
        <Skeleton className="h-20" />
        <Skeleton className="h-20" />
        <Skeleton className="h-20" />
      </div>
      <Skeleton className="h-64" />
    </div>
  );
}
