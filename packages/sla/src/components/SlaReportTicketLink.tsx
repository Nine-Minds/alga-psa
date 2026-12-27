'use client';

import { useId, type ReactNode } from 'react';
import Link from 'next/link';

export function SlaReportTicketLink({ href, children }: { href?: string; children: ReactNode }) {
  const id = useId();
  return href ? (
    <Link
      id={`sla-report-tickets-${id}`}
      href={href}
      className="rounded-sm text-[rgb(var(--color-primary-600))] underline underline-offset-4 focus-visible:outline focus-visible:outline-2"
    >
      {children}
    </Link>
  ) : <>{children}</>;
}
