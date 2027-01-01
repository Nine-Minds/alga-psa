'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import type { ColumnDefinition } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { SettingsList, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  adminDisconnectMcpConnection,
  adminListMcpConnections,
  type AdminMcpConnection,
} from '@/lib/actions/mcpConnectionActions';

const SUBSCRIPTIONS_PATH = '/msp/security-settings?tab=webhooks&owner=mcp';

const appName = (connection: AdminMcpConnection) => connection.clientName || connection.clientHost;

/** The AI apps that everyone in the workspace connected over MCP, for its admins. */
export default function AdminMcpConnections() {
  const { t } = useTranslation('msp/profile');
  const { formatDate } = useFormatters();
  const [connections, setConnections] = useState<AdminMcpConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<AdminMcpConnection | null>(null);

  const list = useListController({
    id: 'admin-mcp-connections',
    search: { placeholder: t('security.mcpConnections.searchPlaceholder') },
    filters: [],
    address: { prefix: 'mcp.' },
    rows: connections,
    match: ({ ownerName, ownerEmail, clientName, clientHost }, { search }) => {
      const term = search.trim().toLowerCase();
      return [ownerName, ownerEmail, clientName, clientHost].some((text) => text?.toLowerCase().includes(term));
    },
  });

  const load = useCallback(async () => {
    try {
      const result = await adminListMcpConnections();
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setConnections([]);
        setError(getErrorMessage(result));
        return;
      }
      setConnections(result);
      setError(null);
    } catch (e) {
      console.error('Failed to load MCP connections:', e);
      setError(t('security.mcpConnections.errors.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const disconnect = async () => {
    if (!disconnectTarget) return;
    try {
      const result = await adminDisconnectMcpConnection(disconnectTarget.grantId);
      // Also after a refusal: someone else may have disconnected the app in the meantime.
      await load();
      if (isActionMessageError(result) || isActionPermissionError(result)) setError(getErrorMessage(result));
    } catch (e) {
      console.error('Failed to disconnect MCP client:', e);
      setError(t('security.mcpConnections.errors.disconnectFailed'));
    } finally {
      setDisconnectTarget(null);
    }
  };

  const columns = useMemo<ColumnDefinition<AdminMcpConnection>[]>(() => [
    {
      title: t('security.mcpConnections.columns.owner'),
      dataIndex: 'ownerName',
      kind: 'name',
      render: (_value, connection) => (
        <div>
          <div className="flex flex-wrap items-center gap-toolbar">
            <span>{connection.ownerName ?? t('security.mcpConnections.unknownOwner')}</span>
            {connection.ownerInactive && (
              <Badge variant="default-muted">{t('security.mcpConnections.inactiveOwner')}</Badge>
            )}
          </div>
          {connection.ownerEmail && (
            <div className="text-xs text-[rgb(var(--color-text-500))]">{connection.ownerEmail}</div>
          )}
        </div>
      ),
    },
    {
      title: t('security.mcpConnections.columns.app'),
      dataIndex: 'clientName',
      kind: 'text',
      keep: 1,
      render: (_value, connection) => appName(connection),
    },
    {
      title: t('security.mcpConnections.columns.host'),
      dataIndex: 'clientHost',
      kind: 'text',
      keep: 3,
      render: (host: string, connection) => <span title={connection.clientId}>{host}</span>,
    },
    {
      title: t('security.mcpConnections.columns.connected'),
      dataIndex: 'connectedAt',
      kind: 'date',
      keep: 2,
      render: (value: string) => formatDate(value),
    },
    {
      title: t('security.mcpConnections.columns.lastActive'),
      dataIndex: 'lastActiveAt',
      kind: 'date',
      keep: 4,
      render: (value: string | null) => (value ? formatDate(value) : t('security.mcpConnections.neverActive')),
    },
    {
      title: t('security.mcpConnections.columns.actions'),
      dataIndex: 'grantId',
      kind: 'actions',
      sortable: false,
      render: (grantId: string, connection) => (
        <Button
          id={`admin-mcp-disconnect-${grantId}`}
          variant="destructive"
          onClick={() => setDisconnectTarget(connection)}
          className="text-sm"
        >
          {t('security.mcpConnections.disconnect')}
        </Button>
      ),
    },
  ], [formatDate, t]);

  return (
    <SettingsSection
      wide
      id="admin-mcp-connections-card"
      title={t('security.mcpConnections.title')}
      description={t('security.mcpConnections.description')}
      actions={(
        <Link
          id="admin-mcp-view-subscriptions"
          href={SUBSCRIPTIONS_PATH}
          className="text-sm text-[rgb(var(--color-primary-600))] hover:underline"
        >
          {t('security.mcpConnections.subscriptionsLink')}
        </Link>
      )}
    >
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {connections.length > 0 ? (
        <SettingsList>
          <ListFilterToolbar controller={list} />
          <DataTable id="admin-mcp-connections-table" columns={columns} pagination={true} {...list.table} />
        </SettingsList>
      ) : !loading && !error && (
        <p className="text-sm text-[rgb(var(--color-text-500))]">{t('security.mcpConnections.empty')}</p>
      )}
      <ConfirmationDialog
        id="admin-mcp-disconnect-confirm"
        isOpen={disconnectTarget !== null}
        onClose={() => setDisconnectTarget(null)}
        onConfirm={disconnect}
        title={t('security.mcpConnections.dialog.title')}
        message={disconnectTarget ? t('security.mcpConnections.dialog.message', {
          app: appName(disconnectTarget),
          owner: disconnectTarget.ownerName ?? t('security.mcpConnections.unknownOwner'),
        }) : ''}
        confirmLabel={t('security.mcpConnections.disconnect')}
      />
    </SettingsSection>
  );
}
