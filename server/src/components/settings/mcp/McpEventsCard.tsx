'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@alga-psa/ui/components/Card';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getWebhookStatsSnapshot } from '@/lib/actions/webhookActions';
import { getEditionGateResponse } from '@/lib/editionGating/client';
import type { EditionGateResponseBody } from '@/lib/editionGating/types';

const SETTINGS_PATH = '/api/v1/mcp/events/settings';
const SUBSCRIPTIONS_PATH = '/msp/security-settings?tab=webhooks&owner=mcp';

/** The workspace switch for MCP event subscriptions. Shows nothing to anyone who may not change it. */
export default function McpEventsCard({
  onEditionGate,
  subscriptionsVersion = 0,
  onSubscriptionsChanged,
}: {
  onEditionGate?: (response: EditionGateResponseBody) => void;
  /** Recounts the subscriptions when it changes. */
  subscriptionsVersion?: number;
  onSubscriptionsChanged?: () => void;
}) {
  const { t } = useTranslation('msp/settings');
  // Null until known, and for good when the user is not an admin.
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [activeCount, setActiveCount] = useState<number | null>(null);
  const [confirmingOff, setConfirmingOff] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The stored switch, or null when the caller has nothing to show for this answer. */
  const request = useCallback(async (init?: RequestInit): Promise<boolean | null> => {
    const res = await fetch(SETTINGS_PATH, {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      ...init,
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body?.data?.enabled === true;
    const editionGate = getEditionGateResponse(res.status, body);
    if (editionGate) {
      onEditionGate?.(editionGate);
      return null;
    }
    if (res.status === 401) return null;
    throw new Error(`MCP events settings answered ${res.status}`);
  }, [onEditionGate]);

  useEffect(() => {
    request()
      .then(setEnabled)
      .catch((e) => {
        console.error('Failed to load MCP event settings:', e);
        setError(t('mcpServer.events.errors.load'));
      });
  }, [request, t]);

  const isAdmin = enabled !== null;
  useEffect(() => {
    if (!isAdmin) return;
    getWebhookStatsSnapshot('mcp')
      .then((stats) => setActiveCount('active' in stats ? stats.active : null))
      .catch((e) => {
        console.error('Failed to count MCP subscriptions:', e);
        setActiveCount(null);
      });
  }, [isAdmin, subscriptionsVersion]);

  const save = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const saved = await request({ method: 'PUT', body: JSON.stringify({ enabled: next }) });
      setEnabled(saved);
      onSubscriptionsChanged?.();
    } catch (e) {
      console.error('Failed to change the MCP events switch:', e);
      setError(t('mcpServer.events.errors.save'));
    } finally {
      setBusy(false);
      setConfirmingOff(false);
    }
  };

  if (!isAdmin && !error) return null;

  return (
    <Card id="mcp-events-card">
      <CardHeader>
        <CardTitle>{t('mcpServer.events.title')}</CardTitle>
        <CardDescription>{t('mcpServer.events.description')}</CardDescription>
      </CardHeader>
      <CardContent>
        {error && <p className="mb-3 text-sm text-[rgb(var(--color-accent-600))]">{error}</p>}
        {isAdmin && (
          <div className="space-y-3">
            <Switch
              id="mcp-events-switch"
              label={t('mcpServer.events.switch')}
              checked={enabled}
              disabled={busy}
              onCheckedChange={(on) => (on ? void save(true) : setConfirmingOff(true))}
            />
            <div className="flex flex-wrap items-center gap-4 text-sm">
              {activeCount !== null && (
                <span id="mcp-events-active-count">{t('mcpServer.events.active', { total: activeCount })}</span>
              )}
              <Link
                id="mcp-events-view-subscriptions"
                href={SUBSCRIPTIONS_PATH}
                className="text-[rgb(var(--color-primary-600))] hover:underline"
              >
                {t('mcpServer.events.view')}
              </Link>
            </div>
          </div>
        )}
      </CardContent>
      <ConfirmationDialog
        id="mcp-events-disable-confirm"
        isOpen={confirmingOff}
        onClose={() => setConfirmingOff(false)}
        onConfirm={() => save(false)}
        title={t('mcpServer.events.disableDialog.title')}
        message={t('mcpServer.events.disableDialog.message')}
        confirmLabel={t('mcpServer.events.disableDialog.confirm')}
        isConfirming={busy}
      />
    </Card>
  );
}
