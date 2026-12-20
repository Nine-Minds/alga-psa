'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface Subscription {
  id: string;
  owner_kind: 'oauth' | 'agent' | 'api_key';
  connection_id: string;
  name: string;
  filters: Record<string, string>;
  expires_at: string;
  paused: boolean;
  recent: Array<{
    state: 'delivered' | 'failed';
    attempts: number;
    http_status: number | null;
    updated_at: string;
  }>;
}

const path = '/api/v1/mcp/subscriptions';

export default function EventSubscriptions() {
  const { t } = useTranslation('msp/settings');
  const [rows, setRows] = useState<Subscription[]>([]);
  const [stop, setStop] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async (change?: { id: string; action: 'pause' | 'resume' | 'stop' }) => {
    setBusy(true);
    setError(false);
    try {
      if (change) {
        const saved = await fetch(path, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
        });
        if (!saved.ok) throw new Error();
      }
      const response = await fetch(path, { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const { data }: { data: Subscription[] } = await response.json();
      setRows(data);
    } catch { setError(true); }
    finally { setBusy(false); setStop(null); }
  }, []);

  useEffect(() => { void load(); }, [load]);
  return (
    <section className="w-full rounded-md border p-3 text-sm">
      <div className="flex items-center justify-between">
        <strong>{t('mcpServer.events.title')}</strong>
        <Button id="mcp-events-refresh" size="sm" variant="ghost" disabled={busy} onClick={() => load()}>
          {t('mcpServer.events.refresh')}
        </Button>
      </div>
      {error && <p role="alert">{t('mcpServer.events.error')}</p>}
      {!busy && !error && !rows.length && <p>{t('mcpServer.events.empty')}</p>}
      {rows.map(row => {
        const expired = Date.parse(row.expires_at) <= Date.now();
        return (
          <div key={row.id} className="mt-2 space-y-2 border-t pt-2">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{row.name}</strong>
              <span>{t(`mcpServer.events.${row.owner_kind}`)} · {row.connection_id.slice(0, 8)}</span>
              <span>{t(expired ? 'mcpServer.events.expired' : row.paused ? 'mcpServer.events.paused' : 'mcpServer.events.active')}</span>
              <span>{t('mcpServer.events.expires', { date: new Date(row.expires_at).toLocaleString() })}</span>
              <Button id={`mcp-events-toggle-${row.id}`} size="sm" variant="outline" disabled={busy || expired}
                onClick={() => load({ id: row.id, action: row.paused ? 'resume' : 'pause' })}>
                {t(row.paused ? 'mcpServer.events.resume' : 'mcpServer.events.pause')}
              </Button>
              <Button id={`mcp-events-stop-${row.id}`} size="sm" variant="ghost" disabled={busy} onClick={() => setStop(row.id)}>
                {t('mcpServer.events.stop')}
              </Button>
            </div>
            <code className="block break-all text-xs">{Object.entries(row.filters).map(([k, v]) => k + '=' + v).join(' · ')}</code>
            {row.recent.length > 0 && <details>
              <summary className="cursor-pointer">{t('mcpServer.events.history')}</summary>
              {row.recent.map((job, index) => (
                <p className="py-1" key={index}>
                  {new Date(job.updated_at).toLocaleString()} · {t(`mcpServer.events.${job.state}`)}
                  {job.http_status && ` (HTTP ${job.http_status})`} · {t('mcpServer.events.attempts', { count: job.attempts })}
                </p>
              ))}
            </details>}
          </div>
        );
      })}
      <ConfirmationDialog id="mcp-events-stop-confirm" isOpen={!!stop} onClose={() => setStop(null)}
        onConfirm={() => stop ? load({ id: stop, action: 'stop' }) : undefined} isConfirming={busy}
        title={t('mcpServer.events.stopTitle')} message={t('mcpServer.events.stopMessage')}
        confirmLabel={t('mcpServer.events.stop')} cancelLabel={t('mcpServer.connectedClients.dialog.cancel')} />
    </section>
  );
}
