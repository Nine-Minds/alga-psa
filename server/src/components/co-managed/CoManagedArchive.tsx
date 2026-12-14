'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Archive, ArrowLeft, Ticket } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition } from '@alga-psa/types';
import { getCoManagedArchive, listCoManagedArchiveSummaries } from '@/lib/actions/coManagedArchiveActions';
import type { CoManagedArchiveEntry, CoManagedArchiveHistory, CoManagedArchiveSummary } from '@alga-psa/co-managed';
import { useSetPageBreadcrumbLeaf } from '@/components/layout/pageBreadcrumbLeaf';

const RECORD_PARAM = 'record';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The MSP's read-only archive of what it took part in. Rows are named by client, never by id.
 * An open record lives in the URL (`?record=<operation>`), so it can be linked to and browser
 * Back returns to the list.
 */
export default function CoManagedArchive() {
  const { t } = useTranslation('msp/co-managed-lifecycle');
  const { formatDate } = useFormatters();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const requested = searchParams?.get(RECORD_PARAM) ?? null;
  const recordId = requested && UUID.test(requested) ? requested : null;

  const [items, setItems] = useState<CoManagedArchiveSummary[] | null>(null);
  const [nextPage, setNextPage] = useState<number | null>(null);
  const [denied, setDenied] = useState(false);
  /** The requested record could not be read although the list could: it does not exist (or is not this workspace's). */
  const [missing, setMissing] = useState(false);
  const [open, setOpen] = useState<CoManagedArchiveHistory | null>(null);
  const [openOperation, setOpenOperation] = useState<string | null>(null);
  const [entries, setEntries] = useState<CoManagedArchiveEntry[]>([]);
  const [opening, setOpening] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  /** A read threw (network, server error): shown as a load failure rather than an endless spinner. */
  const [failed, setFailed] = useState(false);
  /** A later page of the open record failed: reported beside Load more, keeping what was already read. */
  const [moreFailed, setMoreFailed] = useState(false);
  const generation = useRef(0);

  const loadList = useCallback(async (page: number) => {
    setListLoading(true);
    try {
      const result = await listCoManagedArchiveSummaries(page);
      if (!result.ok) { setDenied(true); return; }
      setItems(previous => page === 0 ? result.items : [...(previous ?? []), ...result.items]);
      setNextPage(result.nextPage);
    } catch (error) {
      console.error('[CoManagedArchive] archive list failed to load', error);
      setFailed(true);
    } finally { setListLoading(false); }
  }, []);
  useEffect(() => { void loadList(0); }, [loadList]);

  const load = useCallback(async (operationId: string, page = 0) => {
    const current = ++generation.current;
    setOpening(page === 0 ? operationId : `${operationId}:more`);
    setMoreFailed(false);
    try {
      const result = await getCoManagedArchive({ operationId, page });
      if (generation.current !== current) return;
      // The reader answers 'denied' alike for a record that does not exist and one this workspace may not
      // read (it does not disclose which), and the list itself was readable: report it as not found.
      if (!result.ok) { setMissing(true); return; }
      setMissing(false); setOpenOperation(operationId); setOpen(result.history);
      setEntries(previous => page === 0 ? result.history.entries : [...previous, ...result.history.entries]);
    } catch (error) {
      if (generation.current !== current) return;
      console.error('[CoManagedArchive] archive record failed to load', error);
      if (page > 0) setMoreFailed(true); else setFailed(true);
    } finally { if (generation.current === current) setOpening(null); }
  }, []);

  // The URL is the source of truth for which record is open. The effect runs only when `?record=` changes,
  // so whatever was shown belongs to another record (or the list): drop it first, so a previous record never
  // renders under the new URL while it loads or after it fails, and supersede any read still in flight.
  useEffect(() => {
    generation.current++;
    setOpen(null); setOpenOperation(null); setEntries([]); setOpening(null); setMissing(false); setFailed(false); setMoreFailed(false);
    if (recordId) void load(recordId);
  }, [recordId, load]);

  const openRecord = (operationId: string) => router.push(`${pathname}?${RECORD_PARAM}=${encodeURIComponent(operationId)}`);
  const listHref = pathname ?? '/msp/co-managed/archive';

  const date = (value: string) => formatDate(new Date(value), { dateStyle: 'medium' });
  const reasonLabel = (reason: string) => ({
    class_not_allowlisted: t('archive.reason.class', { defaultValue: 'Not part of the retained record' }),
    audience_not_allowlisted: t('archive.reason.audience', { defaultValue: 'Private to the customer' }),
    after_cutoff: t('archive.reason.afterCutoff', { defaultValue: 'After the relationship ended' }),
    source_download_failed: t('archive.reason.downloadFailed', { defaultValue: 'Source attachment could not be downloaded' }),
    source_integrity_failed: t('archive.reason.integrityFailed', { defaultValue: 'Source attachment failed integrity verification' }),
  }[reason] ?? reason);
  const kindLabel = (kind: string) => ({
    conversation: t('archive.kind.conversation', { defaultValue: 'Comment' }),
    private_conversation: t('archive.kind.privateConversation', { defaultValue: 'Private comment' }),
    ticket_handoff: t('archive.kind.handoff', { defaultValue: 'Escalation' }),
    time_entry: t('archive.kind.time', { defaultValue: 'Time entry' }),
    work_audit: t('archive.kind.workAudit', { defaultValue: 'Change' }),
    work_snapshot: t('archive.kind.workSnapshot', { defaultValue: 'Snapshot' }),
  }[kind] ?? kind);
  const clientName = (name: string | null) => name ?? t('archive.unknownClient', { defaultValue: 'Unnamed client' });

  const columns: ColumnDefinition<CoManagedArchiveSummary>[] = [
    { title: t('archive.columns.client', { defaultValue: 'Client' }), dataIndex: 'clientName', id: 'client',
      render: (_v, row) => <span className="font-semibold text-[rgb(var(--color-text-900))]">{clientName(row.clientName)}</span> },
    { title: t('archive.columns.sealed', { defaultValue: 'Archived' }), dataIndex: 'sealedAt', id: 'sealed', width: '12rem', render: (_v, row) => date(row.sealedAt) },
    { title: t('archive.columns.evidence', { defaultValue: 'Records' }), dataIndex: 'evidenceCount', id: 'evidence', width: '8rem' },
    { title: t('archive.columns.files', { defaultValue: 'Files' }), dataIndex: 'fileCount', id: 'files', width: '8rem' },
    { title: t('archive.columns.actions', { defaultValue: 'Actions' }), dataIndex: 'operationId', id: 'actions', sortable: false, width: '9rem',
      render: (_v, row) => <Button id={`co-managed-archive-open-${row.operationId}`} variant="outline" size="xs"
        disabled={opening !== null} aria-busy={opening === row.operationId}
        onClick={(event) => { event.stopPropagation(); openRecord(row.operationId); }}>
        {opening === row.operationId ? t('archive.opening', { defaultValue: 'Opening…' }) : t('archive.open', { defaultValue: 'Open' })}</Button> },
  ];

  // Records grouped by the ticket or task they belong to, newest group first (entries arrive newest first).
  const groups = useMemo(() => {
    const byResource = new Map<string, { key: string; number: string | null; title: string | null; entries: CoManagedArchiveEntry[] }>();
    for (const entry of entries) {
      const key = entry.resource?.id ?? 'unknown';
      const group = byResource.get(key) ?? { key, number: entry.resource?.ticketNumber ?? null, title: entry.resource?.title ?? null, entries: [] };
      group.entries.push(entry);
      byResource.set(key, group);
    }
    // Within a ticket, read the conversation in order (oldest first); tickets stay newest-activity first.
    return [...byResource.values()].map(group => ({ ...group, entries: [...group.entries].reverse() }));
  }, [entries]);

  const recordName = recordId && open ? clientName(open.archive.clientName) : null;
  useSetPageBreadcrumbLeaf(pathname, recordName);
  // The tab title follows the record through the page's generateMetadata (it reads `?record=`).

  const showingRecord = Boolean(recordId);
  const header = <header className="space-y-1">
    {showingRecord
      ? <Link id="co-managed-archive-back" href={listHref} className="inline-flex items-center gap-1 text-sm text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-text-900))]">
          <ArrowLeft className="h-4 w-4" aria-hidden />{t('archive.backToList', { defaultValue: 'All archives' })}
        </Link>
      : <Link id="co-managed-archive-overview" href="/msp/co-managed" className="inline-flex items-center gap-1 text-sm text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-text-900))]">
          <ArrowLeft className="h-4 w-4" aria-hidden />{t('archive.backToOverview', { defaultValue: 'Co-managed IT' })}
        </Link>}
    {showingRecord && !open
      ? <div aria-hidden className="space-y-2 pt-1"><div className="h-8 w-64 animate-pulse rounded bg-[rgb(var(--color-border-200))]" />
          <div className="h-4 w-80 animate-pulse rounded bg-[rgb(var(--color-border-100))]" /></div>
      : <>
        <h1 className="text-3xl font-bold text-[rgb(var(--color-text-900))]">
          {showingRecord && open ? clientName(open.archive.clientName) : t('archive.title', { defaultValue: 'Co-managed archive' })}</h1>
        <p className="max-w-3xl text-sm text-[rgb(var(--color-text-500))]">
          {showingRecord && open
            ? (date(open.archive.sealedAt) === date(open.archive.cutoffAt)
              ? t('archive.recordSubtitleSameDay', { defaultValue: 'Archived {{sealed}} · Read-only', sealed: date(open.archive.sealedAt) })
              : t('archive.recordSubtitle', { defaultValue: 'Archived {{sealed}} · Records up to {{date}} · Read-only', sealed: date(open.archive.sealedAt), date: date(open.archive.cutoffAt) }))
            : t('archive.description', { defaultValue: 'A read-only record of co-managed relationships that have ended: what was shared with each client, kept after access closes.' })}</p>
      </>}
  </header>;
  const failureCounts = new Map<string, number>();
  for (const failure of open?.retentionFailures ?? []) failureCounts.set(failure.reason, (failureCounts.get(failure.reason) ?? 0) + 1);
  const notRetained = open ? [
    ...[...failureCounts].map(([reason, total]) => ({ key: `failure-${reason}`,
      text: t('archive.notRetained.records', { total, defaultValue: '{{reason}} ({{total}})', reason: reasonLabel(reason) }) })),
    ...open.exclusions.map(e => ({ key: `${e.evidenceClass}-${e.reason}`,
      text: t('archive.notRetained.records', { total: e.count, defaultValue: '{{reason}} ({{total}})', reason: reasonLabel(e.reason) }) })),
  ] : [];
  const loading = (text: string) => <LoadingIndicator className="py-8" text={text} textClassName="text-sm text-[rgb(var(--color-text-500))]" spinnerProps={{ size: 'sm' }} />;

  if (failed) return <div id="co-managed-archive" className="min-w-0 space-y-5">{header}<Alert variant="destructive"><AlertDescription id="co-managed-archive-load-error">
    {t('archive.loadError', { defaultValue: 'The archive could not be loaded. Reload the page to try again.' })}</AlertDescription></Alert></div>;

  if (denied) return <div id="co-managed-archive" className="min-w-0 space-y-5">{header}<Alert variant="destructive"><AlertDescription id="co-managed-archive-denied">
    {t('archive.denied', { defaultValue: 'You do not have permission to view this archive.' })}</AlertDescription></Alert></div>;

  if (showingRecord && missing) return <div id="co-managed-archive" className="min-w-0 space-y-5">
    {header}
    <Card id="co-managed-archive-missing"><EmptyState icon={<Archive className="h-6 w-6" />}
      title={t('archive.missingTitle', { defaultValue: 'Archive record not found' })}
      description={t('archive.missing', { defaultValue: 'This archive record does not exist or is not available to this workspace.' })}
      action={<Button id="co-managed-archive-missing-list" variant="outline" asChild><Link href={listHref}>{t('archive.backToList', { defaultValue: 'All archives' })}</Link></Button>} /></Card>
  </div>;

  if (showingRecord) return <div id="co-managed-archive" className="min-w-0 space-y-5">
    {header}
    {!open ? loading(t('archive.opening', { defaultValue: 'Opening…' })) : <>
      {groups.length ? <div id="co-managed-archive-entries" className="space-y-4">
        {groups.map(group => <Card key={group.key} className="overflow-hidden">
          <div className="flex items-center gap-2 border-b border-[rgb(var(--color-border-200))] px-4 py-3">
            <Ticket className="h-4 w-4 shrink-0 text-[rgb(var(--color-text-400))]" aria-hidden />
            {group.number && <span className="text-sm font-medium text-[rgb(var(--color-text-500))]">{group.number}</span>}
            <h2 className="min-w-0 truncate text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {group.title ?? t('archive.untitledTicket', { defaultValue: 'Ticket' })}</h2>
            <span className="ml-auto shrink-0 text-xs text-[rgb(var(--color-text-500))]">
              {t('archive.groupCount', { count: group.entries.length, defaultValue: '{{count}} records' })}</span>
          </div>
          <ol className="divide-y divide-[rgb(var(--color-border-200))]">
            {group.entries.map(entry => <li key={entry.id} className="grid gap-x-6 gap-y-1 px-4 py-3 sm:grid-cols-[13rem_1fr]">
              <div className="text-sm leading-snug">
                <div className="font-medium text-[rgb(var(--color-text-900))]">{entry.author?.name ?? kindLabel(entry.kind)}</div>
                {entry.author && <div className="text-xs text-[rgb(var(--color-text-500))]">{entry.author.organization}</div>}
              </div>
              <div className="min-w-0 space-y-1 text-sm">
                <div className="flex flex-wrap items-center gap-2 text-xs text-[rgb(var(--color-text-500))]">
                  <Badge variant="default-muted" size="sm">{kindLabel(entry.kind)}</Badge>
                  <time dateTime={entry.occurredAt}>{formatDate(new Date(entry.occurredAt), { dateStyle: 'medium', timeStyle: 'short' })}</time>
                </div>
                {entry.deleted
                  ? <p className="italic text-[rgb(var(--color-text-400))]">{t('archive.entry.deleted', { defaultValue: 'Removed by its author' })}</p>
                  : <p className="whitespace-pre-wrap break-words text-[rgb(var(--color-text-800))]">{entry.markdown ?? entry.note ?? ''}</p>}
              </div>
            </li>)}
          </ol>
        </Card>)}
      </div>
        : <Card><EmptyState title={t('archive.entry.empty', { defaultValue: 'No records were retained.' })} /></Card>}
      {open.nextPage !== null && openOperation && <Button id="co-managed-archive-more" variant="outline" disabled={opening !== null} onClick={() => void load(openOperation, open.nextPage!)}>
        {opening ? t('archive.loadingMore', { defaultValue: 'Loading…' }) : t('archive.more', { defaultValue: 'Load more' })}</Button>}
      {moreFailed && <Alert variant="destructive"><AlertDescription id="co-managed-archive-more-error">
        {t('archive.loadError', { defaultValue: 'The archive could not be loaded. Reload the page to try again.' })}</AlertDescription></Alert>}
      {open.files.length > 0 && <Card id="co-managed-archive-files"><CardContent className="space-y-1 pt-4">
        <h2 className="font-medium">{t('archive.filesHeading', { defaultValue: 'Files' })}</h2>
        {open.files.map(file => <p key={file.archiveFileId}>
          <a className="text-[rgb(var(--color-primary-500))] underline" href={`/api/co-management/archive-files/${file.archiveFileId}`}>
            {file.fileName ?? t('archive.fileUnnamed', { defaultValue: 'Download file' })}</a></p>)}
      </CardContent></Card>}
      {notRetained.length > 0 && <div id="co-managed-archive-not-retained" className="space-y-1 rounded-lg border border-dashed border-[rgb(var(--color-border-300))] p-4">
        <h2 className="text-sm font-medium text-[rgb(var(--color-text-700))]">{t('archive.notRetainedHeading', { defaultValue: 'Not included in this archive' })}</h2>
        <ul className="list-disc space-y-0.5 pl-5 text-sm text-[rgb(var(--color-text-600))]">{notRetained.map(item => <li key={item.key}>{item.text}</li>)}</ul>
      </div>}
    </>}
  </div>;

  return <div id="co-managed-archive" className="min-w-0 space-y-5">
    {header}
    {!items ? loading(t('archive.loading', { defaultValue: 'Loading archives…' }))
    : items.length ? <div className={opening ? 'pointer-events-none opacity-60 transition-opacity' : 'transition-opacity'} aria-busy={opening !== null}>
        <DataTable id="co-managed-archives" data={items} columns={columns} pagination={false}
          onRowClick={(row) => { if (!opening) openRecord(row.operationId); }} />
        {nextPage !== null && <Button id="co-managed-archive-list-more" className="mt-3" variant="outline" disabled={listLoading} onClick={() => void loadList(nextPage)}>
          {listLoading ? t('archive.loadingMore', { defaultValue: 'Loading…' }) : t('archive.more', { defaultValue: 'Load more' })}</Button>}
      </div>
    : <Card id="co-managed-archive-empty"><EmptyState icon={<Archive className="h-6 w-6" />}
        title={t('archive.emptyTitle', { defaultValue: 'No archives yet' })}
        description={t('archive.empty', { defaultValue: 'No archives yet. One is created when a relationship ends.' })} /></Card>}
  </div>;
}
