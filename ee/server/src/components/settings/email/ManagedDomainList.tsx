'use client';

import React from 'react';
import { RefreshCw, Trash2, CheckCircle2, AlertTriangle, Clock } from 'lucide-react';
import { SettingsRow } from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import DnsRecordInstructions from './DnsRecordInstructions';
import type { ManagedDomainStatus } from '@ee/lib/actions/email-actions/managedDomainActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ManagedDomainListProps {
  domains: ManagedDomainStatus[];
  loading?: boolean;
  busyDomain?: string | null;
  onRefresh: (domain: string) => void | Promise<void>;
  onDelete: (domain: string) => void | Promise<void>;
}

const STATUS_BADGE_STYLES: Record<
  string,
  {
    icon: React.ReactNode;
    className: string;
  }
> = {
  verified: {
    icon: <CheckCircle2 className="h-4 w-4" />,
    className: 'bg-primary-100 text-primary-900 border border-primary-200',
  },
  failed: {
    icon: <AlertTriangle className="h-4 w-4" />,
    className: 'bg-destructive/10 text-destructive border border-destructive/40',
  },
  pending: {
    icon: <Clock className="h-4 w-4" />,
    className: 'bg-accent-100 text-accent-900 border border-accent-200',
  },
};

function getDnsEmptyMessageKey(status?: string): string {
  const normalized = status?.toLowerCase();

  if (normalized === 'pending') {
    return 'managed.domainList.dnsEmpty.pending';
  }

  if (normalized === 'failed') {
    return 'managed.domainList.dnsEmpty.failed';
  }

  return 'managed.domainList.dnsEmpty.default';
}

function StatusBadge({ status }: { status: string }) {
  const normalized = status?.toLowerCase();
  const config =
    STATUS_BADGE_STYLES[normalized ?? ''] ??
    ({
      icon: <Clock className="h-4 w-4" />,
      className: 'bg-secondary-100 text-secondary-800 border border-secondary-200',
    } as const);

  return (
    <Badge className={`gap-fact ${config.className}`} data-automation-id="managed-domain-status">
      {config.icon}
      {status}
    </Badge>
  );
}

export default function ManagedDomainList({
  domains,
  loading,
  busyDomain,
  onRefresh,
  onDelete,
}: ManagedDomainListProps) {
  const { t } = useTranslation('msp/email-providers');

  if (loading) {
    return <p className="text-sm text-muted-foreground">{t('managed.domainList.loading')}</p>;
  }

  if (!domains || domains.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('managed.domainList.empty')}</p>;
  }

  return (
    <div className="space-y-field">
      {domains.map((domain) => {
        const normalizedStatus = domain.status?.toLowerCase();
        const showRetry = normalizedStatus === 'pending' || normalizedStatus === 'failed';
        const dnsRecords = domain.dnsRecords ?? [];
        const dnsLookupResults = domain.dnsLookupResults ?? [];
        const hasRecords = dnsRecords.length > 0;
        const emptyMessage = t(getDnsEmptyMessageKey(normalizedStatus));

        return (
          <div
            key={domain.domain}
            className="space-y-field rounded-md border border-border p-tile"
            data-automation-id="managed-domain-card"
            data-domain={domain.domain}
          >
            <div className="flex flex-wrap items-center justify-between gap-toolbar">
              <div className="min-w-0">
                <div className="break-words font-semibold">{domain.domain}</div>
                <div className="text-sm text-muted-foreground">
                  {domain.providerDomainId
                    ? t('managed.domainList.providerDomainId', { id: domain.providerDomainId })
                    : t('managed.domainList.providerFallback')}
                </div>
              </div>
              <StatusBadge status={domain.status} />
            </div>

            {domain.failureReason ? (
              <p className="text-sm text-destructive">{t('managed.domainList.failureReason', { reason: domain.failureReason })}</p>
            ) : null}

            <SettingsRow>
              {showRetry ? (
                <Button
                  id={`managed-domain-${domain.domain}-refresh-button`}
                  variant="outline"
                  disabled={busyDomain === domain.domain}
                  onClick={() => onRefresh(domain.domain)}
                  data-automation-id="managed-domain-refresh"
                  data-domain={domain.domain}
                >
                  <RefreshCw className="h-4 w-4 mr-2" />
                  {t('managed.domainList.recheckButton')}
                </Button>
              ) : null}
              <Button
                id={`managed-domain-${domain.domain}-remove-button`}
                variant="ghost"
                disabled={busyDomain === domain.domain}
                onClick={() => onDelete(domain.domain)}
                data-automation-id="managed-domain-remove"
                data-domain={domain.domain}
              >
                <Trash2 className="h-4 w-4 mr-2" />
                {t('managed.domainList.removeButton')}
              </Button>
            </SettingsRow>

            <div>
              <p className="mb-label text-sm font-medium">{t('managed.domainList.dnsRecordsHeading')}</p>
              {hasRecords ? <p className="mb-label text-sm text-muted-foreground">{t('managed.domainList.dnsRecordsHelp')}</p> : null}
              <DnsRecordInstructions
                records={dnsRecords}
                emptyMessage={emptyMessage}
                detections={dnsLookupResults}
                lastCheckedAt={domain.dnsLastCheckedAt}
                domain={domain.domain}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
