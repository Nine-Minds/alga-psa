'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Code } from '@alga-psa/ui/components/Code';
import { SettingsField, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { copyTextToClipboard } from '@alga-psa/ui/lib/clipboard';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import McpOwnSubscriptions from './McpOwnSubscriptions';

interface Connection {
  grantId: string;
  clientId: string;
  clientName: string | null;
  consentedAt: string;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    ...init,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.error || `Something went wrong (${res.status}).`);
  }
  return body as T;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// Personal OAuth grants and event subscriptions, independent of workspace admin permissions.
export default function ConnectedClientsCard() {
  const [subscriptionsVersion, setSubscriptionsVersion] = useState(0);
  const { t } = useTranslation('msp/settings');
  const { formatDate } = useFormatters();
  const [connections, setConnections] = useState<Connection[]>([]);
  const [serverUrl, setServerUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Connection | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    setLoading(true);
    setError(null);
    api<{ data: Connection[]; serverUrl: string }>('/api/v1/mcp/connections')
      .then((r) => {
        setConnections(r.data);
        setServerUrl(r.serverUrl);
      })
      .catch((e) => {
        console.error('Failed to load MCP connections:', e);
        setError(t('mcpServer.connectedClients.errors.load', { defaultValue: 'Failed to load connections.' }));
      })
      .finally(() => setLoading(false));
  }, [t]);

  useEffect(() => {
    reload();
  }, [reload]);

  const copyServerUrl = async (url: string) => {
    if (await copyTextToClipboard(url)) {
      toast.success(t('mcpServer.connectedClients.serverUrl.copied', { defaultValue: 'Address copied' }));
    } else {
      toast.error(t('mcpServer.connectedClients.serverUrl.copyFailed', { defaultValue: 'The address could not be copied.' }));
    }
  };

  const disconnect = useCallback(async () => {
    if (!removeTarget) return;
    setBusy(true);
    try {
      await api(`/api/v1/mcp/connections?grantId=${encodeURIComponent(removeTarget.grantId)}`, { method: 'DELETE' });
      reload();
      // Disconnecting also deletes the client's subscriptions.
      setSubscriptionsVersion((version) => version + 1);
    } catch (e) {
      console.error('Failed to disconnect MCP client:', e);
      setError(t('mcpServer.connectedClients.errors.disconnect', { defaultValue: 'Failed to disconnect.' }));
    } finally {
      setRemoveTarget(null);
      setBusy(false);
    }
  }, [removeTarget, reload, t]);

  return (
    <SettingsSection
      id="mcp-connected-clients-card"
      title={t('mcpServer.connectedClients.title', { defaultValue: 'Connected MCP clients' })}
      description={t('mcpServer.connectedClients.description', {
        defaultValue:
          'Apps you\'ve authorized to access AlgaPSA as you over MCP (e.g. Claude). Disconnect any you no longer use.',
      })}
    >
      {serverUrl && (
        <SettingsField
          label={t('mcpServer.connectedClients.serverUrl.label', { defaultValue: 'MCP server address' })}
          help={t('mcpServer.connectedClients.serverUrl.help', {
            defaultValue: 'Add this address in your AI app to connect it.',
          })}
        >
          <SettingsRow>
            <Code className="flex min-h-control min-w-0 flex-[1_1_12rem] items-center break-all rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-control-x text-sm">
              {serverUrl}
            </Code>
            <Button id="mcp-server-url-copy" variant="outline" onClick={() => void copyServerUrl(serverUrl)}>
              {t('common:actions.copy', { defaultValue: 'Copy' })}
            </Button>
          </SettingsRow>
        </SettingsField>
      )}
      {error && <p className="text-sm text-[rgb(var(--color-accent-600))]">{error}</p>}
      {loading ? (
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('mcpServer.connectedClients.loading', { defaultValue: 'Loading…' })}
        </p>
      ) : connections.length === 0 ? (
        !error && (
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('mcpServer.connectedClients.empty', { defaultValue: 'No connected clients.' })}
          </p>
        )
      ) : (
        <ul className="divide-y divide-[rgb(var(--color-border-200))]">
          {connections.map((c) => (
            <li key={c.grantId} className="flex flex-wrap items-center justify-between gap-toolbar py-list-row">
              <div>
                <div className="text-sm font-medium">{c.clientName || hostOf(c.clientId)}</div>
                <div className="text-xs text-[rgb(var(--color-text-500))]">
                  {t('mcpServer.connectedClients.meta', {
                    defaultValue: '{{host}} · connected {{date}}',
                    host: hostOf(c.clientId),
                    date: formatDate(c.consentedAt),
                  })}
                </div>
              </div>
              <Button
                id={`mcp-disconnect-${c.grantId}`}
                variant="outline"
                size="sm"
                onClick={() => setRemoveTarget(c)}
              >
                {t('mcpServer.connectedClients.disconnect', { defaultValue: 'Disconnect' })}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <McpOwnSubscriptions key={subscriptionsVersion} />
      <ConfirmationDialog
        id="mcp-disconnect-confirm"
        isOpen={removeTarget !== null}
        onClose={() => setRemoveTarget(null)}
        onConfirm={disconnect}
        title={t('mcpServer.connectedClients.dialog.title', { defaultValue: 'Disconnect client' })}
        message={t('mcpServer.connectedClients.dialog.message', {
          defaultValue:
            'Disconnect "{{name}}"? This immediately revokes access and deletes its event subscriptions. You will need to authorize it again to reconnect.',
          name: removeTarget?.clientName || (removeTarget ? hostOf(removeTarget.clientId) : ''),
        })}
        confirmLabel={t('mcpServer.connectedClients.dialog.confirm', { defaultValue: 'Disconnect' })}
        cancelLabel={t('mcpServer.connectedClients.dialog.cancel', { defaultValue: 'Cancel' })}
        isConfirming={busy}
      />
    </SettingsSection>
  );
}
