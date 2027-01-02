'use client';

import type { ReactNode } from 'react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { WebhookSettingsView } from '@/lib/actions/webhookActions';

type Subscription = Pick<
  WebhookSettingsView,
  'ownerName' | 'ownerKind' | 'connectionName' | 'expiresAt' | 'accessPausedAt'
>;

const DATE_TIME = { dateStyle: 'medium', timeStyle: 'short' } as const;

export function McpSubscriptionOwner({ subscription }: { subscription: Subscription }) {
  const { t } = useTranslation('msp/profile');
  return (
    <span className="flex flex-wrap items-center gap-toolbar">
      <span>{subscription.ownerName ?? t('security.webhooks.mcp.unknownOwner')}</span>
      <Badge variant="default-muted">
        {t(`security.webhooks.mcp.ownerKind.${subscription.ownerKind}`, { defaultValue: subscription.ownerKind })}
      </Badge>
    </span>
  );
}

export function McpSubscriptionExpiry({ expiresAt }: { expiresAt: string | null }) {
  const { t } = useTranslation('msp/profile');
  const { formatDate } = useFormatters();
  if (!expiresAt) return <>{t('security.webhooks.common.never')}</>;
  const date = formatDate(expiresAt, DATE_TIME);
  return <>{new Date(expiresAt) > new Date() ? date : t('security.webhooks.mcp.expired', { date })}</>;
}

/** Who a subscription belongs to and why most controls are missing on its detail view. */
export function McpSubscriptionSummary({ subscription }: { subscription: Subscription }) {
  const { t } = useTranslation('msp/profile');
  const { formatDate } = useFormatters();
  const rows: Array<[label: string, value: ReactNode]> = [
    [t('security.webhooks.mcp.columns.owner'), <McpSubscriptionOwner key="owner" subscription={subscription} />],
    [t('security.webhooks.mcp.columns.connection'), subscription.connectionName ?? '—'],
    [
      t('security.webhooks.mcp.columns.expires'),
      <McpSubscriptionExpiry key="expires" expiresAt={subscription.expiresAt} />,
    ],
  ];

  return (
    <div
      id="mcp-subscription-summary"
      className="rounded-lg border border-[rgb(var(--color-border-200))] p-tile text-sm"
    >
      <dl className="grid grid-cols-1 gap-field sm:grid-cols-3">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-[rgb(var(--color-text-500))]">{label}</dt>
            <dd className="mt-fact">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-block text-[rgb(var(--color-text-500))]">{t('security.webhooks.mcp.readOnly')}</p>
      {subscription.accessPausedAt ? (
        <p id="mcp-subscription-access-paused" className="mt-head font-medium">
          {t('security.webhooks.mcp.accessPaused', { date: formatDate(subscription.accessPausedAt, DATE_TIME) })}
        </p>
      ) : null}
    </div>
  );
}
