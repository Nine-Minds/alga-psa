'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getClientLicenses } from '../../actions/client-portal-actions/client-licenses';
import type { ClientLicenseContractSummary } from '../../actions/client-portal-actions/client-licenses';

const STATUS_BADGES: Record<string, BadgeVariant> = {
  active: 'success',
  inactive: 'secondary',
  expired: 'warning',
  terminated: 'error',
};

/**
 * Portal Licenses view (C6).
 *
 * Lists the customer's appliance license contracts with tier / term / expiry /
 * renewal status, and offers a "Download key" action per contract.
 *
 * Route: /client-portal/licenses
 */
export default function ClientLicensesPage() {
  const { t } = useTranslation('client-portal');
  const { formatDate: formatLocalizedDate } = useFormatters();
  const [licenses, setLicenses] = useState<ClientLicenseContractSummary[] | null>(null);
  const [loading, setLoading] = useState(true);

  // Lives in the component so it can use the app's resolved locale; a
  // module-level toLocaleDateString() would follow the browser instead.
  const formatDate = useCallback((iso: string | null): string => {
    if (!iso) return '—';
    return formatLocalizedDate(new Date(iso), { year: 'numeric', month: 'short', day: 'numeric' });
  }, [formatLocalizedDate]);

  const transportLabels: Record<string, string> = {
    'connected-monthly': t('licenses.transports.connectedMonthly', 'Connected (monthly)'),
    'connected-annual':  t('licenses.transports.connectedAnnual', 'Connected (annual)'),
    'airgap-annual':     t('licenses.transports.airgapAnnual', 'Air-gapped (annual)'),
  };

  const tierLabels: Record<string, string> = {
    pro:     t('licenses.tiers.pro', 'Pro'),
    premium: t('licenses.tiers.premium', 'Pro'),
  };

  const statusLabels: Record<string, string> = {
    active:     t('licenses.statuses.active', 'Active'),
    inactive:   t('licenses.statuses.inactive', 'Inactive'),
    expired:    t('licenses.statuses.expired', 'Expired'),
    terminated: t('licenses.statuses.terminated', 'Terminated'),
  };

  useEffect(() => {
    getClientLicenses().then((data) => {
      setLicenses(data);
      setLoading(false);
    }).catch(() => {
      setLicenses([]);
      setLoading(false);
    });
  }, []);

  if (loading) {
    return <p className="text-sm text-[rgb(var(--color-text-500))]">{t('licenses.loading', 'Loading licenses…')}</p>;
  }

  return (
    <ListPage edge="shell">
      <ListPageHeading
        title={t('licenses.pageTitle', 'Appliance licenses')}
        subtitle={t('licenses.pageDescription', 'Your Alga appliance Pro license entitlements. Key documents are also available in the Documents section.')}
      />

      {licenses && licenses.length === 0 ? (
        <div className="rounded-lg border border-dashed border-[rgb(var(--color-border-200))] p-card text-center text-sm text-[rgb(var(--color-text-500))]">
          {t('licenses.empty.message', 'No appliance licenses found.')}{' '}
          <Link href="/client-portal/request-services" className="text-[rgb(var(--color-primary-600))] underline">
            {t('licenses.empty.purchaseLink', 'Purchase a license')}
          </Link>{' '}
          {t('licenses.empty.suffix', 'to get started.')}
        </div>
      ) : (
        <div className="space-y-block">
          {(licenses ?? []).map((lic) => {
            const expiringSoon = lic.status === 'active' && lic.endDate
              ? (new Date(lic.endDate).getTime() - Date.now()) < 30 * 24 * 60 * 60 * 1000
              : false;

            return (
              <div
                key={lic.clientContractId}
                className={`rounded-lg border p-card ${
                  expiringSoon ? 'border-warning/30 bg-warning/10' : 'border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]'
                }`}
              >
                <div className="flex items-start justify-between gap-toolbar">
                  <div>
                    <span className="font-semibold">
                      {tierLabels[lic.tier] ?? lic.tier} — {transportLabels[lic.transport] ?? lic.transport}
                    </span>
                    <div className="text-sm text-[rgb(var(--color-text-500))]">
                      {lic.contractName}
                    </div>
                  </div>
                  <div className="flex items-center gap-toolbar">
                    <Badge variant={STATUS_BADGES[lic.status] ?? 'secondary'}>
                      {statusLabels[lic.status] ?? lic.status.replace(/^./, (letter) => letter.toUpperCase())}
                    </Badge>
                    {lic.licenseDocumentId && (
                      <Button id={`client-license-download-${lic.clientContractId}`} asChild>
                        <Link href={`/client-portal/documents?highlight=${lic.licenseDocumentId}`}>
                          {t('licenses.downloadKey', 'Download key')}
                        </Link>
                      </Button>
                    )}
                  </div>
                </div>

                <dl className="mt-head grid grid-cols-[max-content_1fr] gap-x-block gap-y-label text-sm">
                  <dt className="text-[rgb(var(--color-text-500))]">{t('licenses.validFrom', 'Valid from')}</dt>
                  <dd>{formatDate(lic.startDate)}</dd>
                  <dt className="text-[rgb(var(--color-text-500))]">{t('licenses.expires', 'Expires')}</dt>
                  <dd>
                    {formatDate(lic.endDate)}
                    {expiringSoon && (
                      <span className="ms-toolbar font-semibold text-warning">
                        ⚠ {t('licenses.expiringSoon', 'Expiring soon')}
                      </span>
                    )}
                  </dd>
                  <dt className="text-[rgb(var(--color-text-500))]">{t('licenses.renewal', 'Renewal')}</dt>
                  <dd>{lic.renewalMode === 'auto' ? t('licenses.renewalModes.auto', 'Auto-renews') : lic.renewalMode === 'manual' ? t('licenses.renewalModes.manual', 'Manual renewal') : '—'}</dd>
                </dl>
              </div>
            );
          })}
        </div>
      )}
    </ListPage>
  );
}
