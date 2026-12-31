'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { SettingsPart, SettingsRow } from '@alga-psa/ui/components/SettingsSection';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import {
  deleteOwnMcpSubscription,
  listOwnMcpSubscriptions,
  pauseOwnMcpSubscription,
  type OwnMcpSubscription,
} from '@/lib/actions/mcpSubscriptionActions';

/** The signed-in user's own MCP event subscriptions. Shows nothing when there are none. */
export default function McpOwnSubscriptions({
  version = 0,
  onChanged,
}: {
  /** Reloads the list when it changes. */
  version?: number;
  onChanged?: () => void;
}) {
  const { t } = useTranslation('msp/settings');
  const { formatDate } = useFormatters();
  const [subscriptions, setSubscriptions] = useState<OwnMcpSubscription[]>([]);
  const [stopTarget, setStopTarget] = useState<OwnMcpSubscription | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setSubscriptions(await listOwnMcpSubscriptions());
    } catch (e) {
      console.error('Failed to load own MCP subscriptions:', e);
      setError(t('mcpServer.subscriptions.errors.load'));
    }
  }, [t]);

  useEffect(() => {
    void reload();
  }, [reload, version]);

  const change = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await run();
      if (isActionMessageError(result)) setError(getErrorMessage(result));
      await reload();
      onChanged?.();
    } catch (e) {
      console.error('Failed to change own MCP subscription:', e);
      setError(t('mcpServer.subscriptions.errors.change'));
    } finally {
      setBusy(false);
      setStopTarget(null);
    }
  };

  const statusOf = ({ isActive, expiresAt }: OwnMcpSubscription): 'expired' | 'active' | 'paused' => {
    if (expiresAt && new Date(expiresAt) <= new Date()) return 'expired';
    return isActive ? 'active' : 'paused';
  };

  if (subscriptions.length === 0 && !error) return null;

  return (
    <div id="mcp-own-subscriptions">
      <SettingsPart title={t('mcpServer.subscriptions.title')} help={t('mcpServer.subscriptions.description')}>
        {error && <p className="text-sm text-[rgb(var(--color-accent-600))]">{error}</p>}
        <ul className="divide-y divide-[rgb(var(--color-border-200))]">
          {subscriptions.map((subscription) => {
            const status = statusOf(subscription);
            const details = [
              subscription.connectionName,
              subscription.expiresAt && t('mcpServer.subscriptions.expires', { date: formatDate(subscription.expiresAt) }),
            ].filter(Boolean);
            return (
              <li key={subscription.webhookId} className="flex flex-wrap items-center justify-between gap-toolbar py-list-row">
                <div className="min-w-0 flex-[1_1_12rem]">
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {subscription.eventName}
                    <Badge variant={status === 'active' ? 'success' : 'default-muted'}>
                      {t(`mcpServer.subscriptions.status.${status}`)}
                    </Badge>
                  </div>
                  <div className="break-all text-xs text-[rgb(var(--color-text-500))]">{subscription.url}</div>
                  <div className="text-xs text-[rgb(var(--color-text-500))]">{details.join(' · ')}</div>
                </div>
                <SettingsRow>
                  {status === 'active' && (
                    <Button
                      id={`mcp-subscription-pause-${subscription.webhookId}`}
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => void change(() => pauseOwnMcpSubscription(subscription.webhookId))}
                    >
                      {t('mcpServer.subscriptions.pause')}
                    </Button>
                  )}
                  <Button
                    id={`mcp-subscription-stop-${subscription.webhookId}`}
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => setStopTarget(subscription)}
                  >
                    {t('mcpServer.subscriptions.stop')}
                  </Button>
                </SettingsRow>
              </li>
            );
          })}
        </ul>
      </SettingsPart>
      <ConfirmationDialog
        id="mcp-subscription-stop-confirm"
        isOpen={stopTarget !== null}
        onClose={() => setStopTarget(null)}
        onConfirm={() => (stopTarget ? change(() => deleteOwnMcpSubscription(stopTarget.webhookId)) : undefined)}
        title={t('mcpServer.subscriptions.stopDialog.title')}
        message={t('mcpServer.subscriptions.stopDialog.message', { event: stopTarget?.eventName ?? '' })}
        confirmLabel={t('mcpServer.subscriptions.stopDialog.confirm')}
        isConfirming={busy}
      />
    </div>
  );
}
