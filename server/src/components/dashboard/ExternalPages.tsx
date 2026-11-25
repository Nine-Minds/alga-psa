'use client';

import React, { useEffect, useState } from 'react';
import { ExternalLink, Pencil, Plus, Trash2 } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { saveDashboardExternalPages } from '@/lib/actions/dashboardExternalPagesActions';
import { dashboardExternalPageSchema, type DashboardExternalPage } from '@/lib/dashboard/externalPages';

export default function ExternalPages({ initialPages }: { initialPages: DashboardExternalPage[] }) {
  const { t } = useTranslation('msp/dashboard');
  const [pages, setPages] = useState(initialPages);
  const [draft, setDraft] = useState<DashboardExternalPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [origin, setOrigin] = useState<string | null>(null);
  useEffect(() => { setOrigin(window.location.origin); }, []);
  const label = (key: string, defaultValue: string) => t(`externalPages.${key}`, { defaultValue });
  const save = async (next: DashboardExternalPage[]) => {
    setBusy(true); setError(null);
    try {
      const result = await saveDashboardExternalPages(next);
      if (!result.success) { setError(label('invalid', 'Enter a title and an HTTPS URL without credentials. You can add up to five pages.')); return; }
      setPages(result.pages); setDraft(null);
    } catch { setError(label('saveFailed', 'Could not save your dashboard pages. Please try again.')); }
    finally { setBusy(false); }
  };
  const valid = draft ? dashboardExternalPageSchema.safeParse(draft) : null;
  const sameOrigin = valid?.success && origin && new URL(valid.data.url).origin === origin;
  return <section aria-label={label('title', 'My dashboard pages')} className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-xl font-semibold">{label('title', 'My dashboard pages')}</h2>
      <Button id="dashboard-add-page" variant="outline" disabled={busy || pages.length >= 5} onClick={() => {
        setError(null); setDraft({ id: crypto.randomUUID(), title: '', url: '', height: 600 });
      }}><Plus className="mr-2 h-4 w-4" />{label('add', 'Add page')}</Button>
    </div>
    <p className="text-sm text-muted-foreground">{label('help', 'Add an HTTPS dashboard, such as your backup console. Pages are saved for your account. Some sites require a separate sign-in or do not allow embedding; use Open in new tab for those sites.')}</p>
    {error && !draft && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    {pages.map(page => <Card key={page.id}>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle>{page.title}</CardTitle>
        <div className="flex items-center gap-2">
          <a href={page.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm text-primary underline">
            <ExternalLink className="h-4 w-4" />{label('open', 'Open in new tab')}</a>
          <Button id={`dashboard-edit-page-${page.id}`} variant="ghost" size="sm" disabled={busy} aria-label={`${label('edit', 'Edit page')}: ${page.title}`}
            onClick={() => { setError(null); setDraft({ ...page }); }}><Pencil className="h-4 w-4" /></Button>
          <Button id={`dashboard-remove-page-${page.id}`} variant="ghost" size="sm" disabled={busy} aria-label={`${label('remove', 'Remove page')}: ${page.title}`}
            onClick={() => void save(pages.filter(item => item.id !== page.id))}><Trash2 className="h-4 w-4" /></Button>
        </div>
      </CardHeader>
      <CardContent>
        {origin && new URL(page.url).origin !== origin && <iframe src={page.url} title={page.title} loading="lazy"
          referrerPolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          className="w-full rounded-md border" style={{ height: page.height }} />}
      </CardContent>
    </Card>)}
    <Dialog id="dashboard-page-dialog" isOpen={Boolean(draft)} onClose={() => { if (!busy) setDraft(null); }} title={label('configure', 'Dashboard page')}>
      <DialogContent>
        {draft && <div className="space-y-4">
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          <div className="space-y-2"><Label htmlFor="dashboard-page-title">{label('name', 'Title')}</Label>
            <Input id="dashboard-page-title" value={draft.title} maxLength={80} disabled={busy} onChange={e => setDraft({ ...draft, title: e.target.value })} /></div>
          <div className="space-y-2"><Label htmlFor="dashboard-page-url">{label('url', 'HTTPS URL')}</Label>
            <Input id="dashboard-page-url" type="url" value={draft.url} maxLength={2048} placeholder="https://" disabled={busy} onChange={e => setDraft({ ...draft, url: e.target.value })} /></div>
          <div className="space-y-2"><Label htmlFor="dashboard-page-height">{label('height', 'Height (pixels)')}</Label>
            <Input id="dashboard-page-height" type="number" min={300} max={1200} value={draft.height} disabled={busy} onChange={e => setDraft({ ...draft, height: Number(e.target.value) })} /></div>
          {sameOrigin && <p role="alert">{label('externalOnly', 'Choose a page outside AlgaPSA.')}</p>}
          <DialogFooter>
            <Button id="dashboard-page-cancel" variant="outline" disabled={busy} onClick={() => setDraft(null)}>{label('cancel', 'Cancel')}</Button>
            <Button id="dashboard-page-save" disabled={busy || !valid?.success || Boolean(sameOrigin)} onClick={() => {
              if (!valid?.success) return;
              const exists = pages.some(page => page.id === draft.id);
              void save(exists ? pages.map(page => page.id === draft.id ? valid.data : page) : [...pages, valid.data]);
            }}>{label('save', 'Save page')}</Button>
          </DialogFooter>
        </div>}
      </DialogContent>
    </Dialog>
  </section>;
}
