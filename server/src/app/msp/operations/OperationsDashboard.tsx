'use client';

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Lock, Plus, RefreshCw, SlidersHorizontal, Trash2, Users } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { deleteDashboardView, loadDashboard, saveDashboardView } from '@/lib/actions/operationsDashboardActions';
import { overview, type DashboardSnapshot, type ViewInput } from '@/lib/operationsDashboard/model';
import { WidgetGrid } from './WidgetGrid';
import styles from './dashboard.module.css';

const LayoutEditor = lazy(() => import('./LayoutEditor'));

export default function OperationsDashboard({ preferenceKey }: { preferenceKey: string }) {
  const { t, i18n } = useTranslation('msp/operations');
  const { t: common } = useTranslation('common');
  const { t: core } = useTranslation('msp/core');
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>();
  const [draft, setDraft] = useState<ViewInput>();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const requested = useRef('');

  const load = useCallback(async (id: string) => {
    requested.current = id;
    setBusy(true);
    setError(false);
    try {
      const next = await loadDashboard(id);
      setSnapshot(next);
      try { localStorage.setItem(preferenceKey, next.selectedId); } catch { /* Storage is optional. */ }
    } catch {
      setSnapshot(undefined);
      setError(true);
    } finally {
      setBusy(false);
    }
  }, [preferenceKey]);

  useEffect(() => {
    let id = '';
    try { id = localStorage.getItem(preferenceKey) ?? ''; } catch { /* Start with the overview. */ }
    void load(id);
  }, [load, preferenceKey]);

  const selected = snapshot?.views.find(v => v.id === snapshot.selectedId);
  const source = selected?.layout ?? overview;
  const layout = { ...source, widgets: source.widgets.filter(w => snapshot?.available.includes(w.kind)) };

  async function persist(change: () => Promise<string>) {
    setBusy(true);
    setError(false);
    try {
      const id = await change();
      setDraft(undefined);
      await load(id);
    } catch {
      setError(true);
      setBusy(false);
    } finally {
      setConfirming(false);
    }
  }

  return (
    <div className={`${styles.container} space-y-5 p-6 text-foreground`} aria-busy={busy}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">{core('nav.dashboard')}</h1>
        {snapshot && !draft && <div className="flex flex-wrap items-center gap-2">
          <CustomSelect id="dashboard-view" disabled={busy} value={snapshot.selectedId || 'overview'}
            className="w-56" options={[
              { label: t('overview'), value: 'overview' },
              ...snapshot.views.map(v => ({ value: v.id, label: v.owned ? v.name : `${v.name} · ${v.owner}` })),
            ]} onValueChange={id => void load(id === 'overview' ? '' : id)} />
          <Button id="dashboard-refresh" variant="ghost" disabled={busy} onClick={() => void load(snapshot.selectedId)}
            aria-label={common('actions.refresh')} title={common('actions.refresh')}>
            <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} />
          </Button>
          {selected?.owned && <Button id="dashboard-edit" variant="outline" disabled={busy} onClick={() => setDraft({
            id: selected.id, name: selected.name, shared: selected.shared, layout: selected.layout,
          })}><SlidersHorizontal className="mr-2 h-4 w-4" />{common('actions.edit')}</Button>}
          <Button id="dashboard-create" disabled={busy || !snapshot.available.length}
            onClick={() => setDraft({ name: '', layout, shared: false })}>
            <Plus className="mr-1 h-4 w-4" />{t('newView')}
          </Button>
        </div>}
        {draft && <div className="flex gap-2">
          {draft.id && <Button id="dashboard-delete" variant="ghost" disabled={busy} onClick={() => setConfirming(true)}>
            <Trash2 className="mr-1 h-4 w-4" />{common('actions.delete')}
          </Button>}
          <Button id="dashboard-cancel" variant="outline" disabled={busy} onClick={() => { setDraft(undefined); setError(false); }}>
            {common('actions.cancel')}
          </Button>
          <Button id="dashboard-save" disabled={busy || !draft.name.trim() || !draft.layout.widgets.length}
            onClick={() => void persist(() => saveDashboardView(draft))}>{common('actions.save')}</Button>
        </div>}
      </div>
      {error && <div role="alert" className="flex items-center gap-3 text-sm text-destructive">
        {t('error')}
        {!snapshot && <Button id="dashboard-retry" variant="outline" disabled={busy}
          onClick={() => void load(requested.current)}>{common('actions.refresh')}</Button>}
      </div>}
      {!snapshot && busy && <p role="status">{common('status.loading')}</p>}
      {snapshot && !draft && <>
        <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          {selected && <span className="inline-flex items-center gap-1">
            {selected.shared ? <Users className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
            {selected.shared ? t('shared') : t('private')}
          </span>}
          {source.myTickets && <span>{t('mine')}</span>}
          <span>{t('updated', { time: new Date(snapshot.asOf).toLocaleTimeString(i18n.language, { hour: 'numeric', minute: '2-digit' }) })}</span>
        </div>
        {layout.widgets.length ? <WidgetGrid layout={layout} data={snapshot.data} /> : <p>{t('noAccess')}</p>}
      </>}
      {snapshot && draft && <fieldset disabled={busy} className="min-w-0">
        <Suspense fallback={<p role="status">{common('status.loading')}</p>}>
          <LayoutEditor draft={draft} onChange={setDraft} available={snapshot.available}
            preview={source.days === draft.layout.days && source.myTickets === draft.layout.myTickets ? snapshot.data : undefined} />
        </Suspense>
      </fieldset>}
      {draft?.id && <ConfirmationDialog id="delete-dashboard-view" isOpen={confirming}
        title={t('deleteTitle')} message={t('deleteMessage', { name: selected?.name })}
        confirmLabel={common('actions.delete')} isConfirming={busy} onClose={() => setConfirming(false)}
        onConfirm={() => persist(async () => { await deleteDashboardView(draft.id!); return ''; })} />}
    </div>
  );
}
