'use client';

import Link from 'next/link';
import { ClipboardCheck, ShieldCheck, type LucideIcon } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useSetClientPortalHeader } from '../layout/ClientPortalPageContext';

export interface ClientReportsPageProps {
  /** `warranty_report:read`, granted per portal role by the MSP. */
  hasWarrantyReportAccess?: boolean;
  /** `audit_report:read`, granted per portal role by the MSP. */
  hasAuditReportAccess?: boolean;
  id?: string;
}

interface ReportEntry {
  key: string;
  href: string;
  titleKey: string;
  titleDefault: string;
  descriptionKey: string;
  descriptionDefault: string;
  icon: LucideIcon;
  granted: boolean;
}

/**
 * The portal's Reports landing page: a registry of the reports this user's
 * portal roles have been granted, and nothing else.
 *
 * One switch per report, so a provider can share warranty expiry without
 * sharing site audits. A report added later takes one entry here; the flags
 * come from `checkClientPortalPermissions`, which the routes also use to decide
 * whether the page exists at all.
 */
export function ClientReportsPage({
  hasWarrantyReportAccess = false,
  hasAuditReportAccess = false,
  id = 'client-reports',
}: ClientReportsPageProps) {
  const { t } = useTranslation('client-portal');

  useSetClientPortalHeader({ title: t('nav.reports', { defaultValue: 'Reports' }) });

  const entries: ReportEntry[] = [
    {
      key: 'warranty',
      href: '/client-portal/reports/warranty',
      titleKey: 'reports.warranty.title',
      titleDefault: 'Warranty expiry',
      descriptionKey: 'reports.warranty.description',
      descriptionDefault: 'Your devices grouped by how much warranty cover they have left.',
      icon: ShieldCheck,
      granted: hasWarrantyReportAccess,
    },
    {
      key: 'audits',
      href: '/client-portal/reports/audits',
      titleKey: 'reports.audits.title',
      titleDefault: 'Site audits',
      descriptionKey: 'reports.audits.description',
      descriptionDefault: 'What a walk of your site found, what it did not, and what was not expected there.',
      icon: ClipboardCheck,
      granted: hasAuditReportAccess,
    },
  ];

  const available = entries.filter((entry) => entry.granted);

  if (available.length === 0) {
    return (
      <Card id={`${id}-empty`}>
        <CardContent className="py-10 text-center text-sm text-[rgb(var(--color-text-600))]">
          {t('reports.none', { defaultValue: 'No reports have been shared with your account.' })}
        </CardContent>
      </Card>
    );
  }

  return (
    <div id={id} className="space-y-4">
      <p className="text-sm text-[rgb(var(--color-text-500))]">
        {t('reports.intro', { defaultValue: 'Reports your provider has made available to you.' })}
      </p>
      <div className="grid gap-4 md:grid-cols-2">
        {available.map((entry) => {
          const Icon = entry.icon;
          return (
            <Card key={entry.key} className="border border-[rgb(var(--color-border-200))]">
              <CardHeader>
                <div className="flex items-center gap-3">
                  <div className="chip-primary flex h-9 w-9 items-center justify-center rounded-md">
                    <Icon className="h-5 w-5" />
                  </div>
                  <CardTitle className="text-base">
                    {t(entry.titleKey, { defaultValue: entry.titleDefault })}
                  </CardTitle>
                </div>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="min-h-10 text-sm text-[rgb(var(--color-text-600))]">
                  {t(entry.descriptionKey, { defaultValue: entry.descriptionDefault })}
                </p>
                <Button id={`${id}-open-${entry.key}`} asChild size="sm" variant="outline">
                  <Link prefetch={false} href={entry.href}>
                    {t('reports.actions.open', { defaultValue: 'Open report' })}
                  </Link>
                </Button>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

export default ClientReportsPage;
