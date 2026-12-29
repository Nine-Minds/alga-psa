'use client';

import Link from 'next/link';
import toast from 'react-hot-toast';
import { parseCustomRecurrence } from '../lib/maintenanceRecurrence';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import useSWR from 'swr';
import { CalendarDays, CheckCircle2, List, Pause, SkipForward } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Label } from '@alga-psa/ui/components/Label';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ListPage, ListPageActions, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useFormatters, useTranslation, translate } from '@alga-psa/ui/lib/i18n/client';
import { interpolateFallback } from '@alga-psa/ui/lib/i18n/interpolateFallback';
import { useAssetCrossFeature } from '../context/AssetCrossFeatureContext';
import { completeOccurrence, createOccurrenceTicket, getMaintenanceAggregates, listAssets, listMaintenanceAssignableUsers, listMaintenanceOccurrences, setOccurrenceTicketAssignee, setSchedulePaused, skipOccurrence } from '../actions/assetActions';
import { unwrapAssetActionResult } from '../actions/assetActionErrors';
import type { Asset, AssetListResponse, AssetMaintenanceOccurrence, AssetMaintenanceOccurrenceStatus, MaintenanceOccurrenceFilters } from '@alga-psa/types';
import { toCalendarDateString, toCalendarDisplayDate } from '@alga-psa/core';
import { MaintenanceCompletionDialog, checklistItems, type MaintenanceCompletionValues } from './MaintenanceCompletionDialog';
import { useAssetTypeLabel } from './shared/useAssetTypeOptions';
import { CreateMaintenanceScheduleDialog } from './tabs/CreateMaintenanceScheduleDialog';

/** The slice of i18next's `t` the exported formatters below need. */
type MaintenanceT = (key: string, options: Record<string, unknown> & { defaultValue: string }) => string;

// The cadence/urgency formatters are exported and run outside a React tree, so
// they fall back to the module-level i18next instance and fill interpolations
// by hand when no namespace has loaded yet.
const fallbackT: MaintenanceT = (key, options) =>
  interpolateFallback(
    translate('msp/assets', key, options),
    options as Record<string, string | number | null | undefined>,
  );

type View = 'queue' | 'plans' | 'history';
type QueueMode = 'list' | 'calendar';
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());

/** Writes a stored calendar date in the app language; unreadable values stay as stored. */
function useDateLabel(): (date: string) => string {
  const { formatCalendarDate } = useFormatters();
  return (date) => toCalendarDisplayDate(date) ? formatCalendarDate(date, { dateStyle: 'medium' }) : date;
}

const maintenanceTypeLabel = (type: string, t: MaintenanceT) => t(`maintenanceSchedulesTab.types.${type}`, { defaultValue: type });

function personName(firstName: string | undefined, lastName: string | undefined, fallback: string | undefined, t: MaintenanceT = fallbackT) {
  return [firstName, lastName].filter(Boolean).join(' ') || fallback || t('maintenanceCommandCenter.system', { defaultValue: 'System' });
}

function checklistEntries(maintenanceData: Record<string, unknown> | undefined, t: MaintenanceT = fallbackT) {
  return Object.entries(maintenanceData ?? {}).map(([key, value]) => ({
    key: key.replaceAll('_', ' '),
    value: typeof value === 'boolean'
      ? (value ? t('maintenanceCommandCenter.checklist.complete', { defaultValue: 'Complete' }) : t('maintenanceCommandCenter.checklist.incomplete', { defaultValue: 'Incomplete' }))
      : String(value),
  }));
}

function tone(occurrence: AssetMaintenanceOccurrence) {
  if (occurrence.status !== 'open') return 'secondary' as const;
  const dueDate = toCalendarDisplayDate(occurrence.due_date);
  if (!dueDate) return 'secondary' as const;
  const due = startOfDay(dueDate); const today = startOfDay(new Date());
  return due < today ? 'error' as const : due.getTime() === today.getTime() ? 'warning' as const : 'info' as const;
}

const FREQUENCY_NOUNS: Record<string, [string, string]> = { daily: ['day', 'days'], weekly: ['week', 'weeks'], monthly: ['month', 'months'], quarterly: ['quarter', 'quarters'], yearly: ['year', 'years'] };
const WEEKDAY_NAME_DEFAULTS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const weekdayName = (day: number, t: MaintenanceT) =>
  t(`maintenanceCommandCenter.weekdays.${day}`, { defaultValue: WEEKDAY_NAME_DEFAULTS[day] });
const englishOrdinal = (day: number) => `${day}${day % 100 >= 11 && day % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][day % 10] ?? 'th'}`;
/** Day of the month inside a sentence: "1st" in English, "1." in German, a plain number elsewhere. */
function dayOfMonthLabel(day: number, locale: string): string {
  if (locale.startsWith('en')) return englishOrdinal(day);
  return locale.startsWith('de') ? `${day}.` : String(day);
}
/** Lower-cases the first letter only, so nouns and weekday names further on keep their capitals. */
const uncapitalize = (text: string, locale: string) => text.charAt(0).toLocaleLowerCase(locale) + text.slice(1);
export function cadenceLabel(frequency: string | undefined, interval: number | undefined, scheduleConfig?: Record<string, unknown>, t: MaintenanceT = fallbackT, locale = 'en'): string {
  if (!frequency) return t('maintenanceCommandCenter.cadence.custom', { defaultValue: 'Custom' });
  const count = interval && interval > 0 ? interval : 1;
  if (frequency === 'custom') {
    try {
      const rule = parseCustomRecurrence(scheduleConfig);
      const base = count === 1
        ? t('maintenanceCommandCenter.cadence.everyUnit', { defaultValue: 'Every {{unit}}', unit: t(`maintenanceSchedulesTab.frequency.customUnits.${rule.unit}`, { count, defaultValue: rule.unit.slice(0, -1) }) })
        : t('maintenanceCommandCenter.cadence.everyCountUnit', { defaultValue: 'Every {{count}} {{unit}}', count, unit: t(`maintenanceSchedulesTab.frequency.customUnits.${rule.unit}`, { count, defaultValue: rule.unit }) })
      if (rule.weekdays) return t('maintenanceCommandCenter.cadence.onDays', { defaultValue: '{{base}} on {{days}}', base, days: [...rule.weekdays].sort((a, b) => a - b).map((day) => weekdayName(day, t)).join(', ') });
      if (rule.days_of_month) return t('maintenanceCommandCenter.cadence.onDatesOfMonth', { defaultValue: '{{base}} on the {{dates}}', base, dates: [...rule.days_of_month].sort((a, b) => a - b).map((day) => dayOfMonthLabel(day, locale)).join(', ') });
      return base;
    } catch {
      return t('maintenanceCommandCenter.cadence.customSchedule', { defaultValue: 'Custom schedule' });
    }
  }
  const nouns = FREQUENCY_NOUNS[frequency];
  if (!nouns) return t('maintenanceCommandCenter.cadence.customSchedule', { defaultValue: 'Custom schedule' });
  if (count === 1) return t(`maintenanceCommandCenter.cadence.frequency.${frequency}`, { defaultValue: frequency.charAt(0).toUpperCase() + frequency.slice(1) });
  return t('maintenanceCommandCenter.cadence.everyCountUnit', { defaultValue: 'Every {{count}} {{unit}}', count, unit: t(`maintenanceSchedulesTab.frequency.units.${frequency}`, { count, defaultValue: nouns[1] }) });
}

function dueDaysDelta(occurrence: AssetMaintenanceOccurrence): number | null {
  const dueDate = toCalendarDisplayDate(occurrence.due_date);
  if (!dueDate) return null;
  return Math.round((startOfDay(dueDate).getTime() - startOfDay(new Date()).getTime()) / 86_400_000);
}

function occurrenceStatusLabel(status: AssetMaintenanceOccurrenceStatus, t: MaintenanceT): string {
  return t(`maintenanceCommandCenter.statuses.${status}`, { defaultValue: status });
}

export function urgencyLabel(occurrence: AssetMaintenanceOccurrence, t: MaintenanceT = fallbackT): string {
  if (occurrence.status !== 'open') return occurrenceStatusLabel(occurrence.status, t);
  const delta = dueDaysDelta(occurrence);
  if (delta === null) return occurrence.due_date;
  if (delta < 0) return t('maintenanceCommandCenter.urgency.overdue', { defaultValue: '{{count}}d overdue', count: -delta });
  if (delta === 0) return t('maintenanceCommandCenter.urgency.dueToday', { defaultValue: 'due today' });
  return t('maintenanceCommandCenter.urgency.inDays', { defaultValue: 'in {{count}}d', count: delta });
}

function urgencyClass(occurrence: AssetMaintenanceOccurrence): string {
  const delta = occurrence.status === 'open' ? dueDaysDelta(occurrence) : null;
  if (delta === null) return 'text-[rgb(var(--color-text-500))]';
  if (delta < 0) return 'font-semibold text-[rgb(var(--badge-error-text))]';
  if (delta === 0) return 'font-semibold text-[rgb(var(--badge-warning-text))]';
  return 'text-[rgb(var(--badge-info-text))]';
}

function rowAccentClass(occurrence: AssetMaintenanceOccurrence): string {
  const delta = occurrence.status === 'open' ? dueDaysDelta(occurrence) : null;
  if (delta === null) return 'border-l-[rgb(var(--color-border-200))]';
  if (delta < 0) return 'border-l-[rgb(var(--badge-error-border))]';
  if (delta === 0) return 'border-l-[rgb(var(--badge-warning-border))]';
  return 'border-l-[rgb(var(--badge-info-border))]';
}

function NewMaintenancePlanAssetDialog({ isOpen, onClose, onSelect }: { isOpen: boolean; onClose: () => void; onSelect: (assetId: string) => void }) {
  const { t } = useTranslation('msp/assets');
  // The loader reads the latest translator through a ref so a new `t` (namespace load,
  // language switch) never re-triggers the fetch.
  const tRef = useRef(t);
  tRef.current = t;
  const [assets, setAssets] = useState<Asset[]>([]);
  const [assetTotal, setAssetTotal] = useState(0);
  const assetTypeLabel = useAssetTypeLabel(assets.map((asset) => asset.asset_type));
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const loadAssets = async () => {
      setIsLoading(true);
      setError(null);
      try {
        const response: AssetListResponse = unwrapAssetActionResult(await listAssets({ page: 1, limit: 20, search: search || undefined }));
        if (!cancelled) { setAssets(response.assets); setAssetTotal(response.total); }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : tRef.current('maintenanceCommandCenter.assetPicker.loadFailed', { defaultValue: 'Unable to load assets.' }));
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };
    const timer = window.setTimeout(() => { void loadAssets(); }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [isOpen, search]);

  return <Dialog
    id="maintenance-plan-asset-select-dialog"
    isOpen={isOpen}
    onClose={onClose}
    title={t('maintenanceCommandCenter.assetPicker.title', { defaultValue: 'Select an asset' })}
    footer={<div className="flex justify-end"><Button id="maintenance-plan-asset-select-cancel" variant="secondary" onClick={onClose}>{t('maintenanceCommandCenter.actions.cancel', { defaultValue: 'Cancel' })}</Button></div>}
  >
    <DialogContent>
      <div className="space-y-4">
        <div>
          <Label htmlFor="maintenance-plan-asset-search">{t('maintenanceCommandCenter.fields.asset', { defaultValue: 'Asset' })}</Label>
          <SearchInput id="maintenance-plan-asset-search" value={search} onChange={(event) => setSearch(event.target.value)}
            onClear={() => setSearch('')} placeholder={t('maintenanceCommandCenter.assetPicker.searchPlaceholder', { defaultValue: 'Search by name, tag, or serial number' })} className="mt-1 w-full h-9 text-sm" autoFocus />
        </div>
        <div className="overflow-hidden rounded-md border border-[rgb(var(--color-border-200))]">
          {isLoading ? <div className="p-4 text-sm text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.assetPicker.loading', { defaultValue: 'Loading assets…' })}</div>
            : error ? <div className="p-4 text-sm text-[rgb(var(--badge-error-text))]">{error}</div>
            : assets.length === 0 ? <div className="p-4 text-sm text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.assetPicker.empty', { defaultValue: 'No assets found.' })}</div>
            : <><div className="divide-y divide-[rgb(var(--color-border-100))]">{assets.map((asset) => <Button key={asset.asset_id} id={`maintenance-plan-select-asset-${asset.asset_id}`} variant="ghost" className="h-auto w-full justify-start rounded-none px-4 py-3 text-left" onClick={() => onSelect(asset.asset_id)}><span className="min-w-0"><span className="block truncate font-medium text-[rgb(var(--color-text-900))]">{asset.name}</span><span className="block truncate text-xs text-[rgb(var(--color-text-500))]">{[asset.asset_tag, asset.asset_type && assetTypeLabel(asset.asset_type), asset.client?.client_name].filter(Boolean).join(' · ')}</span></span></Button>)}</div>{assetTotal > assets.length && <p className="border-t border-[rgb(var(--color-border-100))] px-4 py-2 text-xs text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.assetPicker.showingFirst', { defaultValue: 'Showing first {{shown}} of {{total}} — refine your search.', shown: assets.length, total: assetTotal })}</p>}</>}
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}

export function MaintenanceCommandCenter() {
  const { t } = useTranslation('msp/assets');
  const dateLabel = useDateLabel();
  const queueEmptyMessage = t('maintenanceCommandCenter.queue.emptyFiltered', { defaultValue: 'No maintenance occurrences match these filters. Clear a filter or widen the due-date range.' });
  const [tab, setTab] = useState<View>('queue'); const [mode, setMode] = useState<QueueMode>('list');
  const [search, setSearch] = useState(''); const [status, setStatus] = useState<AssetMaintenanceOccurrenceStatus | 'all'>('open');
  const [clientId, setClientId] = useState(''); const [assetType, setAssetType] = useState(''); const [maintenanceType, setMaintenanceType] = useState('');
  const [dueFrom, setDueFrom] = useState(''); const [dueTo, setDueTo] = useState(''); const [dueOpen, setDueOpen] = useState(false);
  const [selected, setSelected] = useState<AssetMaintenanceOccurrence | null>(null);
  const [ticketTarget, setTicketTarget] = useState<AssetMaintenanceOccurrence | null>(null);
  const [completeTarget, setCompleteTarget] = useState<AssetMaintenanceOccurrence | null>(null);
  const [skipTarget, setSkipTarget] = useState<AssetMaintenanceOccurrence | null>(null);
  const [skipReason, setSkipReason] = useState('');
  const [newPlanOpen, setNewPlanOpen] = useState(false);
  const [newPlanAssetId, setNewPlanAssetId] = useState<string | null>(null);
  const { renderQuickAddTicket } = useAssetCrossFeature();
  // Queue filters are intentionally scoped to the work queue. Plans and History do
  // not expose those controls, so their data must never be silently narrowed by them.
  const filters = useMemo<MaintenanceOccurrenceFilters>(() => tab === 'queue'
    ? { status: status === 'all' ? undefined : [status], search: search || undefined, client_id: clientId || undefined, asset_type: assetType || undefined, maintenance_type: maintenanceType as MaintenanceOccurrenceFilters['maintenance_type'] || undefined, due_from: dueFrom || undefined, due_to: dueTo || undefined, limit: 100 }
    : { limit: 100 }, [assetType, clientId, dueFrom, dueTo, maintenanceType, search, status, tab]);
  const { data, mutate, isLoading } = useSWR(['maintenance-occurrences', filters], () => listMaintenanceOccurrences(filters).then(unwrapAssetActionResult));
  const { data: aggregates, mutate: mutateAggregates } = useSWR('maintenance-aggregates', () => getMaintenanceAggregates().then(unwrapAssetActionResult));
  const { data: assignableUsers } = useSWR('maintenance-assignable-users', () => listMaintenanceAssignableUsers().then(unwrapAssetActionResult));
  const occurrences = data?.occurrences ?? [];
  const clientOptions = Array.from(new Map(occurrences.filter((item) => item.client_id && item.client_name).map((item) => [item.client_id!, item.client_name!])).entries());
  const assetTypeLabel = useAssetTypeLabel(occurrences.map((item) => item.asset_type));
  const assetTypeOptions = Array.from(new Set(occurrences.map((item) => item.asset_type).filter(Boolean))) as string[];
  const maintenanceTypeOptions = Array.from(new Set(occurrences.map((item) => item.maintenance_type).filter(Boolean))) as string[];
  const refresh = async () => { await Promise.all([mutate(), mutateAggregates(), mutateCounts()]); setSelected(null); };
  const complete = async ({ performedDate, notes, maintenanceData }: MaintenanceCompletionValues) => { if (!completeTarget) return; await unwrapAssetActionResult(await completeOccurrence({ occurrence_id: completeTarget.occurrence_id, asset_id: completeTarget.asset_id, performed_at: performedDate, notes, maintenance_data: maintenanceData })); setCompleteTarget(null); await refresh(); };
  const skip = async () => { if (!skipTarget || !skipReason.trim()) return; await unwrapAssetActionResult(await skipOccurrence(skipTarget.occurrence_id, skipReason)); setSkipTarget(null); setSkipReason(''); await refresh(); };
  // Plans remains an occurrence-backed plan queue until a schedule-list action is introduced.
  const shown = tab === 'plans' ? occurrences.filter((o) => o.status === 'open') : tab === 'history' ? occurrences.filter((o) => o.status !== 'open') : occurrences;
  // Keep the detail pane populated: dead whitespace next to a list helps nobody.
  useEffect(() => {
    if (!selected && shown.length) setSelected(shown[0]);
    if (selected && !shown.some((o) => o.occurrence_id === selected.occurrence_id)) setSelected(shown[0] ?? null);
  }, [selected, shown]);
  const localIso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const applyKpiFilter = (win:'overdue' | 'today' | 'week' | null) => {
    setTab('queue'); setStatus('open');
    const today = startOfDay(new Date());
    const yesterday = new Date(today.getTime() - 86_400_000);
    const weekOut = new Date(today.getTime() + 7 * 86_400_000);
    setDueFrom(win === 'week' || win === 'today' ? localIso(today) : '');
    setDueTo(win === 'overdue' ? localIso(yesterday) : win === 'today' ? localIso(today) : win === 'week' ? localIso(weekOut) : '');
  };
  const pill = (active: boolean, isSelect = true) => `h-control cursor-pointer rounded-md border text-sm transition-colors ${isSelect ? 'py-0 pl-3 pr-2' : 'px-3'} ${active ? 'chip-primary font-medium' : 'border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] text-[rgb(var(--color-text-700))]'}`;
  const compliance = aggregates?.compliance_90d ?? 0;
  // Tab counts come from an unfiltered fetch so the badges stay truthful while queue filters narrow the list.
  const { data: countsData, mutate: mutateCounts } = useSWR('maintenance-occurrence-counts', () => listMaintenanceOccurrences({ limit: 1000 }).then(unwrapAssetActionResult));
  const allOccurrences = countsData?.occurrences ?? [];
  const openCount = allOccurrences.filter((o) => o.status === 'open').length;
  const closedCount = allOccurrences.filter((o) => o.status === 'completed' || o.status === 'skipped').length;
  return <ListPage data-automation-id="maintenance-command-center">
    <ListPageHeading
      title={t('maintenanceCommandCenter.title', { defaultValue: 'Maintenance' })}
      actions={
        <ListPageActions
          id="maintenance-page"
          secondary={[{
            id: 'maintenance-refresh',
            label: t('maintenanceCommandCenter.actions.refresh', { defaultValue: 'Refresh' }),
            onSelect: () => { void refresh(); },
          }]}
          primary={
            <CreateButton
              id="maintenance-new-plan-btn"
              onClick={() => setNewPlanOpen(true)}
              label={t('maintenanceCommandCenter.actions.newPlan', { defaultValue: 'New maintenance plan' })}
            />
          }
        />
      }
    />
    <div className="mb-block grid gap-block sm:grid-cols-2 xl:grid-cols-5">{([
      { key: 'overdue', label: t('maintenanceCommandCenter.kpi.overdue', { defaultValue: 'Overdue' }), value: aggregates?.overdue ?? 0, accent: aggregates?.overdue ? 'border-[rgb(var(--badge-error-border))]' : 'border-[rgb(var(--badge-success-border))]', num: aggregates?.overdue ? 'font-bold text-[rgb(var(--badge-error-text))]' : 'text-[rgb(var(--badge-success-text))]', hint: aggregates?.overdue ? t('maintenanceCommandCenter.kpi.clickToFilter', { defaultValue: 'click to filter' }) : t('maintenanceCommandCenter.kpi.allClear', { defaultValue: 'all clear' }), win:'overdue' as const },
      { key: 'due-today', label: t('maintenanceCommandCenter.kpi.dueToday', { defaultValue: 'Due today' }), value: aggregates?.due_today ?? 0, accent: aggregates?.due_today ? 'border-[rgb(var(--badge-warning-border))]' : 'border-[rgb(var(--badge-success-border))]', num: aggregates?.due_today ? 'font-bold text-[rgb(var(--badge-warning-text))]' : 'text-[rgb(var(--badge-success-text))]', hint: aggregates?.due_today ? t('maintenanceCommandCenter.kpi.clickToFilter', { defaultValue: 'click to filter' }) : t('maintenanceCommandCenter.kpi.allClear', { defaultValue: 'all clear' }), win:'today' as const },
      { key: 'upcoming-7d', label: t('maintenanceCommandCenter.kpi.upcoming7d', { defaultValue: 'Upcoming 7d' }), value: aggregates?.upcoming_7d ?? 0, accent: aggregates?.upcoming_7d ? 'border-[rgb(var(--badge-info-border))]' : 'border-[rgb(var(--badge-success-border))]', num: aggregates?.upcoming_7d ? 'font-bold text-[rgb(var(--badge-info-text))]' : 'text-[rgb(var(--badge-success-text))]', hint: aggregates?.upcoming_7d ? t('maintenanceCommandCenter.kpi.clickToFilter', { defaultValue: 'click to filter' }) : t('maintenanceCommandCenter.kpi.quietWeek', { defaultValue: 'quiet week ahead' }), win:'week' as const },
      { key: 'open-tickets', label: t('maintenanceCommandCenter.kpi.openTickets', { defaultValue: 'Open tickets' }), value: aggregates?.open_maintenance_tickets ?? 0, accent: 'border-[rgb(var(--color-primary-300))]', num: 'text-[rgb(var(--color-primary-700))]', hint: t('maintenanceCommandCenter.kpi.linkedToOccurrences', { defaultValue: 'linked to occurrences' }), win:null },
      { key: 'compliance-90d', label: t('maintenanceCommandCenter.kpi.compliance90d', { defaultValue: 'Compliance 90d' }), value: `${compliance.toFixed(0)}%`, accent: compliance >= 90 ? 'border-[rgb(var(--badge-success-border))]' : compliance >= 70 ? 'border-[rgb(var(--badge-warning-border))]' : 'border-[rgb(var(--badge-error-border))]', num: compliance >= 90 ? 'text-[rgb(var(--badge-success-text))]' : compliance >= 70 ? 'text-[rgb(var(--badge-warning-text))]' : 'text-[rgb(var(--badge-error-text))]', hint: t('maintenanceCommandCenter.kpi.onTimeCompletion', { defaultValue: 'on-time completion' }), win:null },
    ]).map(({ key, label, value, accent, num, hint, win }) => <button key={key} id={`maintenance-kpi-${key}`} onClick={() => win && applyKpiFilter(win)} className={`rounded-lg border ${accent} bg-[rgb(var(--color-card))] p-tile text-left shadow-sm transition-shadow ${win ? 'cursor-pointer hover:shadow-md' : 'cursor-default'}`}><div className={`text-3xl font-bold leading-tight ${num}`}>{value}</div><div className="text-xs font-medium text-[rgb(var(--color-text-600))]">{label}</div><div className="text-[11px] text-[rgb(var(--color-text-400))]">{hint}</div></button>)}</div>
    <div className="mb-head flex flex-wrap gap-label border-b border-[rgb(var(--color-border-200))]">{(['queue', 'plans', 'history'] as View[]).map((item) => { const count = item === 'history' ? closedCount : openCount; return <button key={item} id={`maintenance-view-${item}`} onClick={() => setTab(item)} className={`-mb-px border-b-2 px-4 pb-2.5 pt-2 text-sm font-medium transition-colors ${tab === item ? 'border-[rgb(var(--color-primary-500))] text-[rgb(var(--color-primary-600))]' : 'border-transparent text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))]'}`}>{item === 'queue' ? t('maintenanceCommandCenter.tabs.queue', { defaultValue: 'Work queue' }) : item === 'plans' ? t('maintenanceCommandCenter.tabs.plans', { defaultValue: 'Plan queue' }) : t('maintenanceCommandCenter.tabs.history', { defaultValue: 'History' })}
      <span className="ml-1.5 rounded-full bg-[rgb(var(--color-border-100))] px-2 py-0.5 text-[11px] text-[rgb(var(--color-text-500))]">{count}</span></button>; })}</div>
    {tab === 'queue' && (() => { const activeAdvanced = [clientId, assetType, maintenanceType, dueFrom || dueTo].filter(Boolean).length; return <div className="relative mb-head flex flex-wrap items-center gap-toolbar"><div className="relative min-w-[220px] flex-1"><SearchInput id="maintenance-search" className="w-full text-sm" placeholder={t('maintenanceCommandCenter.filters.searchPlaceholder', { defaultValue: 'Search plans, assets, or clients' })} value={search} onChange={(event) => setSearch(event.target.value)}
      onClear={() => setSearch('')} /></div><select id="maintenance-status-filter" value={status} onChange={(event) => setStatus(event.target.value as AssetMaintenanceOccurrenceStatus | 'all')} className={pill(status !== 'open')}><option value="open">{t('maintenanceCommandCenter.filters.actionable', { defaultValue: 'Actionable' })}</option><option value="all">{t('maintenanceCommandCenter.filters.allStatuses', { defaultValue: 'All statuses' })}</option><option value="completed">{t('maintenanceCommandCenter.filters.completed', { defaultValue: 'Completed' })}</option><option value="skipped">{t('maintenanceCommandCenter.filters.skipped', { defaultValue: 'Skipped' })}</option></select><button id="maintenance-filters-toggle" onClick={() => setDueOpen((value) => !value)} className={pill(activeAdvanced > 0, false)}>{t('maintenanceCommandCenter.filters.button', { defaultValue: 'Filters' })}{activeAdvanced > 0 ? ` · ${activeAdvanced}` : ''} <span className="text-[10px] text-[rgb(var(--color-text-400))]">▾</span></button>
    {dueOpen && <div id="maintenance-filters-popover" className="absolute left-0 top-[calc(100%+6px)] z-40 flex w-[560px] max-w-full flex-wrap items-center gap-toolbar rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-3 shadow-lg"><select id="maintenance-client-filter" value={clientId} onChange={(event) => setClientId(event.target.value)} className={pill(Boolean(clientId))}><option value="">{t('maintenanceCommandCenter.filters.allClients', { defaultValue: 'All clients' })}</option>{clientOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select><select id="maintenance-asset-type-filter" value={assetType} onChange={(event) => setAssetType(event.target.value)} className={pill(Boolean(assetType))}><option value="">{t('maintenanceCommandCenter.filters.allAssetTypes', { defaultValue: 'All asset types' })}</option>{assetTypeOptions.map((item) => <option key={item} value={item}>{assetTypeLabel(item)}</option>)}</select><select id="maintenance-plan-type-filter" value={maintenanceType} onChange={(event) => setMaintenanceType(event.target.value)} className={pill(Boolean(maintenanceType))}><option value="">{t('maintenanceCommandCenter.filters.allPlanTypes', { defaultValue: 'All plan types' })}</option>{maintenanceTypeOptions.map((item) => <option key={item} value={item}>{maintenanceTypeLabel(item, t)}</option>)}</select><span className="flex items-center gap-1 text-sm text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.filters.due', { defaultValue: 'Due' })} <input id="maintenance-due-from-filter" type="date" value={dueFrom} onChange={(event) => setDueFrom(event.target.value)} className="rounded-md border border-[rgb(var(--color-border-200))] px-2 h-control text-sm text-[rgb(var(--color-text-700))]" /> – <input id="maintenance-due-to-filter" type="date" value={dueTo} onChange={(event) => setDueTo(event.target.value)} className="rounded-md border border-[rgb(var(--color-border-200))] px-2 h-control text-sm text-[rgb(var(--color-text-700))]" /></span><button id="maintenance-filters-clear" onClick={() => { setClientId(''); setAssetType(''); setMaintenanceType(''); setDueFrom(''); setDueTo(''); }} className="text-xs font-medium text-[rgb(var(--color-primary-600))]">{t('maintenanceCommandCenter.filters.clearAll', { defaultValue: 'Clear all' })}</button><button id="maintenance-filters-done" onClick={() => setDueOpen(false)} className="text-xs font-medium text-[rgb(var(--color-text-600))]">{t('maintenanceCommandCenter.filters.done', { defaultValue: 'Done' })}</button></div>}
    {clientId && <button id="maintenance-chip-client" onClick={() => setClientId('')} className="inline-flex h-7 items-center gap-1 rounded-full chip-primary px-2.5 text-xs font-medium">{clientOptions.find(([id]) => id === clientId)?.[1] ?? t('maintenanceCommandCenter.filters.clientChip', { defaultValue: 'Client' })} ×</button>}
    {assetType && <button id="maintenance-chip-asset-type" onClick={() => setAssetType('')} className="inline-flex h-7 items-center gap-1 rounded-full chip-primary px-2.5 text-xs font-medium">{assetTypeLabel(assetType)} ×</button>}
    {maintenanceType && <button id="maintenance-chip-plan-type" onClick={() => setMaintenanceType('')} className="inline-flex h-7 items-center gap-1 rounded-full chip-primary px-2.5 text-xs font-medium">{maintenanceTypeLabel(maintenanceType, t)} ×</button>}
    {(dueFrom || dueTo) && <button id="maintenance-chip-due" onClick={() => { setDueFrom(''); setDueTo(''); }} className="inline-flex h-7 items-center gap-1 rounded-full chip-primary px-2.5 text-xs font-medium">{t('maintenanceCommandCenter.filters.due', { defaultValue: 'Due' })} {dueFrom ? dateLabel(dueFrom) : '…'} – {dueTo ? dateLabel(dueTo) : '…'} ×</button>}
    <div className="ml-auto inline-flex h-control items-center rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-100))] p-0.5">{([['list', t('maintenanceCommandCenter.viewMode.list', { defaultValue: 'List' }), List], ['calendar', t('maintenanceCommandCenter.viewMode.calendar', { defaultValue: 'Calendar' }), CalendarDays]] as const).map(([value, label, Icon]) => <button key={value} id={`maintenance-${value}-toggle`} onClick={() => setMode(value)} className={`inline-flex items-center rounded px-3 py-1 text-sm font-medium transition-colors ${mode === value ? 'bg-[rgb(var(--color-card))] text-[rgb(var(--color-text-900))] shadow-sm' : 'text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-text-700))]'}`}><Icon className="mr-1 h-4 w-4" />{label}</button>)}</div></div>; })()}
    <div className={`grid items-start gap-block ${tab === 'queue' && mode === 'calendar' ?'xl:grid-cols-[minmax(0,58%)_minmax(0,1fr)]' : 'xl:grid-cols-[minmax(0,44%)_minmax(0,1fr)]'}`}><Card className="flex flex-col">{!(tab === 'queue' && mode === 'calendar') && <CardHeader><CardTitle className="text-base">{tab === 'queue' ? t('maintenanceCommandCenter.queue.actionableTitle', { defaultValue: 'Actionable occurrences' }) : tab === 'plans' ? t('maintenanceCommandCenter.queue.plansTitle', { defaultValue: 'Active plan queue (occurrence-backed)' }) : t('maintenanceCommandCenter.tabs.history', { defaultValue: 'History' })}</CardTitle></CardHeader>}<CardContent className="flex min-h-0 flex-1 flex-col overflow-auto">{isLoading ? <p className="text-sm text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.queue.loading', { defaultValue: 'Loading maintenance…' })}</p> : mode === 'calendar' && tab === 'queue' ? shown.length ? <Calendar occurrences={shown} selectedId={selected?.occurrence_id} onSelect={setSelected} /> : <EmptyOccurrenceState message={queueEmptyMessage} /> :<OccurrenceList occurrences={shown} selectedId={selected?.occurrence_id} onSelect={setSelected} emptyMessage={tab === 'history' ? t('maintenanceCommandCenter.queue.emptyHistory', { defaultValue: 'Completed and skipped occurrences will appear here once maintenance is closed out.' }) : tab === 'plans' ? t('maintenanceCommandCenter.queue.emptyPlans', { defaultValue: 'Open plan occurrences will appear here as schedules generate work.' }) : queueEmptyMessage} />}{!isLoading && tab === 'queue' && mode === 'list' && shown.length > 0 && shown.length <= 6 && <p className="mt-3 text-xs text-[rgb(var(--color-text-400))]">{t('maintenanceCommandCenter.queue.clearBeyond', { defaultValue: 'Queue is clear beyond these {{count}} — widen the due range or check the plan queue.', count: shown.length })}</p>}
    {!isLoading && tab === 'queue' && mode === 'list' && shown.length > 0 && <MiniMonth occurrences={shown} onSelect={setSelected} />}
    {!isLoading && shown.length > 0 && <div id="maintenance-queue-summary" className="mt-auto pt-4"><div className="border-t border-[rgb(var(--color-border-200))] pt-3 text-xs text-[rgb(var(--color-text-500))]">{aggregates && !aggregates.overdue && !aggregates.due_today ? <span className="mr-2 font-medium text-[rgb(var(--badge-success-text))]">{t('maintenanceCommandCenter.queue.allCaughtUp', { defaultValue: 'All caught up' })}{(() => { const next = shown.filter((o) => o.status === 'open').map((o) => dueDaysDelta(o)).filter((delta): delta is number => delta !== null && delta > 0).sort((a, b) => a - b)[0]; return next ? ` ${t('maintenanceCommandCenter.queue.nextDueIn', { defaultValue: '— next due in {{count}}d', count: next })}` : ''; })()}.</span> : null}{t('maintenanceCommandCenter.queue.shownCount', { defaultValue: '{{shown}} shown · {{open}} open ·', shown: shown.length, open: openCount })} <button className="font-medium text-[rgb(var(--color-primary-600))] hover:underline" onClick={() => setTab('history')}>{t('maintenanceCommandCenter.queue.inHistory', { defaultValue: '{{count}} in history', count: closedCount })}</button></div></div>}</CardContent></Card><Card><CardContent className="pt-6">{selected ? <Detail occurrence={selected} assignableUsers={assignableUsers ?? []} onAssign={async (userId) => {
      try {
        unwrapAssetActionResult(await setOccurrenceTicketAssignee(selected.occurrence_id, userId));
        await refresh();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('assetListErrors.genericError', { defaultValue: 'An error occurred. Please try again later.' }));
      }
    }} onTicket={() => setTicketTarget(selected)} onComplete={() => setCompleteTarget(selected)} onSkip={() => setSkipTarget(selected)} onPause={async () => { await unwrapAssetActionResult(await setSchedulePaused(selected.schedule_id, true)); await refresh(); }} /> : <div className="flex h-full min-h-[320px] flex-col items-center justify-center gap-2 text-center"><CalendarDays className="h-10 w-10 text-[rgb(var(--color-text-300))]" /><div className="text-sm font-medium text-[rgb(var(--color-text-700))]">{t('maintenanceCommandCenter.detail.noSelection', { defaultValue: 'No occurrence selected' })}</div><p className="max-w-[280px] text-sm text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.detail.noSelectionHint', { defaultValue: 'Select an occurrence from the queue to see its asset, plan, linked ticket, and execution actions — or clear the filters to see more work.' })}</p></div>}</CardContent></Card></div>
    {renderQuickAddTicket({ open: Boolean(ticketTarget), onOpenChange: (open) => !open && setTicketTarget(null), onTicketAdded: async (ticket) => { if (ticketTarget && ticket?.ticket_id) await unwrapAssetActionResult(await createOccurrenceTicket(ticketTarget.occurrence_id, ticket.ticket_id)); setTicketTarget(null); await refresh(); }, prefilledClient: ticketTarget?.client_id && ticketTarget.client_name ? { id: ticketTarget.client_id, name: ticketTarget.client_name } : undefined, assetId: ticketTarget?.asset_id, assetName: ticketTarget?.asset_name, prefilledTitle: ticketTarget ? t('maintenanceCommandCenter.ticket.title', { defaultValue: 'Maintenance: {{plan}}', plan: ticketTarget.schedule_name }) : undefined, prefilledDescription: ticketTarget ? t('maintenanceCommandCenter.ticket.description', { defaultValue: '{{type}} maintenance due {{date}}. Occurrence: {{occurrenceId}}', type: ticketTarget.maintenance_type && maintenanceTypeLabel(ticketTarget.maintenance_type, t), date: dateLabel(ticketTarget.due_date), occurrenceId: ticketTarget.occurrence_id }) : undefined, prefilledDueDate: ticketTarget?.due_date })}
    <MaintenanceCompletionDialog occurrence={completeTarget} isOpen={Boolean(completeTarget)} onClose={() => setCompleteTarget(null)} onComplete={complete} idPrefix="workspace" />
    <Dialog isOpen={Boolean(skipTarget)} onClose={() => setSkipTarget(null)} title={t('maintenanceCommandCenter.skip.title', { defaultValue: 'Skip maintenance' })} id="skip-maintenance-dialog" footer={<div className="flex justify-end gap-2"><Button id="cancel-maintenance-skip" variant="secondary" onClick={() => setSkipTarget(null)}>{t('maintenanceCommandCenter.actions.cancel', { defaultValue: 'Cancel' })}</Button><Button id="confirm-maintenance-skip" onClick={skip} disabled={!skipReason.trim()}>{t('maintenanceCommandCenter.actions.skip', { defaultValue: 'Skip' })}</Button></div>}><DialogContent><Label htmlFor="maintenance-skip-reason">{t('maintenanceCommandCenter.skip.reason', { defaultValue: 'Reason' })}</Label><TextArea id="maintenance-skip-reason" value={skipReason} onChange={(event) => setSkipReason(event.target.value)} rows={3} /></DialogContent></Dialog>
    {newPlanOpen && <NewMaintenancePlanAssetDialog isOpen={newPlanOpen} onClose={() => setNewPlanOpen(false)} onSelect={(assetId) => { setNewPlanOpen(false); setNewPlanAssetId(assetId); }} />}
    {newPlanAssetId && <CreateMaintenanceScheduleDialog isOpen assetId={newPlanAssetId} schedule={undefined} onClose={() => setNewPlanAssetId(null)} onSuccess={refresh} />}
  </ListPage>;
}

function EmptyOccurrenceState({ message }: { message?: string }) { const { t } = useTranslation('msp/assets'); return <div className="flex min-h-[240px] flex-col items-center justify-center gap-2 text-center"><List className="h-8 w-8 text-[rgb(var(--color-text-300))]" /><p className="max-w-[300px] text-sm text-[rgb(var(--color-text-500))]">{message || t('maintenanceCommandCenter.queue.empty', { defaultValue: 'No maintenance occurrences match these filters.' })}</p></div>; }
function OccurrenceList({ occurrences, selectedId, onSelect, emptyMessage }: { occurrences: AssetMaintenanceOccurrence[]; selectedId?: string; onSelect: (occurrence: AssetMaintenanceOccurrence) => void; emptyMessage?: string }) {
  const { t } = useTranslation('msp/assets');
  const dateLabel = useDateLabel();
  const assetTypeLabel = useAssetTypeLabel(occurrences.map((occurrence) => occurrence.asset_type));
  if (!occurrences.length) return <EmptyOccurrenceState message={emptyMessage} />;
  const groups = occurrences.reduce<Map<string, AssetMaintenanceOccurrence[]>>((all, occurrence) => {
    const key = occurrence.client_name || t('maintenanceCommandCenter.detail.unassignedClient', { defaultValue: 'Unassigned client' });
    all.set(key, [...(all.get(key) ?? []), occurrence]);
    return all;
  }, new Map());
  return <div className="space-y-4">{Array.from(groups.entries()).map(([client, items]) => <div key={client}>
    <div className="mb-1.5 flex items-center gap-1.5 rounded-md bg-[rgb(var(--color-border-100))] px-2 py-1 text-xs font-semibold text-[rgb(var(--color-text-700))]">{client}<span className="font-normal text-[rgb(var(--color-text-400))]">{t('maintenanceCommandCenter.queue.itemCount', { defaultValue: '· {{count}} items', count: items.length })}</span>{(() => { const overdue = items.filter((o) => { const delta = o.status === 'open' ? dueDaysDelta(o) : null; return delta !== null && delta < 0; }).length; return overdue > 0 ? <span className="inline-flex items-center gap-1 font-medium text-[rgb(var(--badge-error-text))]"><span className="h-1.5 w-1.5 rounded-full bg-[rgb(var(--badge-error-bg))]" />{t('maintenanceCommandCenter.queue.overdueCount', { defaultValue: '{{count}} overdue', count: overdue })}</span> : null; })()}</div>
    <div className="divide-y divide-[rgb(var(--color-border-100))] overflow-hidden rounded-md border border-[rgb(var(--color-border-100))]">{items.map((occurrence) =><button id={`maintenance-occurrence-${occurrence.occurrence_id}`} key={occurrence.occurrence_id} onClick={() => onSelect(occurrence)} className={`w-full border-l-[3px] px-2.5 py-2 text-left transition-colors ${occurrence.occurrence_id === selectedId ? 'border-l-[rgb(var(--color-primary-400))] bg-[rgb(var(--color-primary-50))]' : `${rowAccentClass(occurrence)} hover:bg-[rgb(var(--color-primary-50))]`}`}><div className="flex items-start justify-between gap-2"><div className="min-w-0"><div className="flex items-center gap-2"><span className="truncate font-medium text-[rgb(var(--color-text-900))]">{occurrence.schedule_name}</span>{occurrence.ticket_id && <span title={occurrence.ticket_title} className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] px-1.5 py-px text-[10px] font-medium text-[rgb(var(--color-text-600))]"><span className={`h-1.5 w-1.5 rounded-full ${occurrence.ticket_closed ? 'bg-[rgb(var(--color-text-300))]' : 'bg-[rgb(var(--badge-success-bg))]'}`} />{occurrence.ticket_number ? `#${occurrence.ticket_number}` : t('maintenanceCommandCenter.queue.ticketChip', { defaultValue: 'ticket' })}</span>}</div><div className="truncate text-xs text-[rgb(var(--color-text-600))]">{occurrence.asset_name}{occurrence.asset_type ? ` · ${assetTypeLabel(occurrence.asset_type)}` : ''}</div></div><div className="flex shrink-0 items-center gap-2"><div className="text-right"><div className="text-xs text-[rgb(var(--color-text-600))]">{dateLabel(occurrence.due_date)}</div><div className={`text-xs ${urgencyClass(occurrence)}`}>{urgencyLabel(occurrence, t)}</div></div>{(occurrence.ticket_assignee_first_name || occurrence.ticket_assignee_last_name) && <span title={[occurrence.ticket_assignee_first_name, occurrence.ticket_assignee_last_name].filter(Boolean).join(' ')} className="flex h-5 w-5 items-center justify-center rounded-full bg-[rgb(var(--color-border-200))] text-[9px] font-semibold text-[rgb(var(--color-text-600))] ring-1 ring-[rgb(var(--color-border-200))]">{(occurrence.ticket_assignee_first_name?.[0] ?? '') + (occurrence.ticket_assignee_last_name?.[0] ?? '')}</span>}</div></div></button>)}</div>
  </div>)}</div>;
}
const WEEKDAY_LABEL_DEFAULTS = WEEKDAY_NAME_DEFAULTS;

function miniDotClass(occurrence: AssetMaintenanceOccurrence): string {
  const delta = occurrence.status === 'open' ? dueDaysDelta(occurrence) : null;
  if (occurrence.status === 'completed') return 'bg-[rgb(var(--badge-success-bg))]';
  if (occurrence.status !== 'open') return 'bg-[rgb(var(--color-text-300))]';
  if (delta !== null && delta < 0) return 'bg-[rgb(var(--badge-error-bg))]';
  if (delta === 0) return 'bg-[rgb(var(--badge-warning-bg))]';
  return 'bg-[rgb(var(--badge-info-bg))]';
}

// Compact month strip that balances the queue column against the tall detail
// pane while giving due-date scent without switching to the calendar mode.
function MiniMonth({ occurrences, onSelect }: { occurrences: AssetMaintenanceOccurrence[]; onSelect: (occurrence: AssetMaintenanceOccurrence) => void }) {
  const { t } = useTranslation('msp/assets');
  const { formatDate } = useFormatters();
  const today = startOfDay(new Date());
  const month = new Date(today.getFullYear(), today.getMonth(), 1);
  const gridStart = new Date(month.getFullYear(), month.getMonth(), 1 - month.getDay());
  const cells = Array.from({ length: 42 }, (_, index) => new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + index));
  const keyOf = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const byDay = occurrences.reduce<Record<string, AssetMaintenanceOccurrence[]>>((all, occurrence) => { const key = toCalendarDateString(occurrence.due_date) ?? occurrence.due_date; (all[key] ||= []).push(occurrence); return all; }, {});
  return <div id="maintenance-mini-month" className="mt-4 rounded-lg border border-[rgb(var(--color-border-100))] bg-[rgb(var(--color-border-50))] p-3">
    <div className="mb-2 flex items-center justify-between"><span className="text-[11px] font-semibold uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.miniMonth.atAGlance', { defaultValue: '{{month}} at a glance', month: formatDate(month, { month: 'long', year: 'numeric' }) })}</span><span className="flex items-center gap-2 text-[10px] text-[rgb(var(--color-text-500))]"><span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[rgb(var(--badge-error-bg))]" />{t('maintenanceCommandCenter.miniMonth.overdue', { defaultValue: 'overdue' })}</span><span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[rgb(var(--badge-warning-bg))]" />{t('maintenanceCommandCenter.miniMonth.today', { defaultValue: 'today' })}</span><span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-[rgb(var(--badge-info-bg))]" />{t('maintenanceCommandCenter.miniMonth.upcoming', { defaultValue: 'upcoming' })}</span></span></div>
    <div className="grid grid-cols-7 gap-px">{WEEKDAY_LABEL_DEFAULTS.map((fallback, day) => <div key={fallback} className="pb-1 text-center text-[10px] font-medium text-[rgb(var(--color-text-400))]">{weekdayName(day, t)[0]}</div>)}{cells.map((date, index) => {
      const inMonth = date.getMonth() === month.getMonth();
      const isToday = date.getTime() === today.getTime();
      const items = byDay[keyOf(date)] ?? [];
      return <button key={index} onClick={() => items[0] && onSelect(items[0])} disabled={!items.length} className={`flex h-9 flex-col items-center justify-center rounded ${isToday ? 'bg-[rgb(var(--color-primary-50))] ring-1 ring-inset ring-[rgb(var(--color-primary-300))]' : ''} ${items.length ? 'cursor-pointer hover:bg-[rgb(var(--color-border-100))]' : 'cursor-default'}`}>
        <span className={`text-[11px] leading-none ${isToday ? 'font-bold text-[rgb(var(--color-primary-700))]' : inMonth ? 'text-[rgb(var(--color-text-600))]' : 'text-[rgb(var(--color-text-300))]'}`}>{date.getDate()}</span>
        <span className="mt-1 flex h-2 items-center gap-0.5">{items.slice(0, 3).map((occurrence) => <span key={occurrence.occurrence_id} className={`h-2 w-2 rounded-full ${miniDotClass(occurrence)}`} />)}</span>
      </button>;
    })}</div>
  </div>;
}
function calendarChipClass(occurrence: AssetMaintenanceOccurrence): string {
  const delta = occurrence.status === 'open' ? dueDaysDelta(occurrence) : null;
  if (occurrence.status === 'completed') return 'bg-[rgb(var(--badge-success-bg))] text-[rgb(var(--badge-success-text))] border-[rgb(var(--badge-success-border))]';
  if (occurrence.status !== 'open') return 'bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-600))] border-[rgb(var(--color-border-200))]';
  if (delta !== null && delta < 0) return 'bg-[rgb(var(--badge-error-bg))] text-[rgb(var(--badge-error-text))] border-[rgb(var(--badge-error-border))]';
  if (delta === 0) return 'bg-[rgb(var(--badge-warning-bg))] text-[rgb(var(--badge-warning-text))] border-[rgb(var(--badge-warning-border))]';
  return 'bg-[rgb(var(--badge-info-bg))] text-[rgb(var(--badge-info-text))] border-[rgb(var(--badge-info-border))]';
}
function Calendar({ occurrences, selectedId, onSelect }: { occurrences: AssetMaintenanceOccurrence[]; selectedId?: string; onSelect: (occurrence: AssetMaintenanceOccurrence) => void }) {
  const { t } = useTranslation('msp/assets');
  const { formatDate } = useFormatters();
  const today = startOfDay(new Date());
  const firstDue = occurrences.map((o) => toCalendarDisplayDate(o.due_date)).filter((d): d is Date => Boolean(d)).sort((a, b) => a.getTime() - b.getTime())[0];
  const [month, setMonth] = useState(() => { const anchor = firstDue && firstDue > today ? firstDue : today; return new Date(anchor.getFullYear(), anchor.getMonth(), 1); });
  const byDay = occurrences.reduce<Record<string, AssetMaintenanceOccurrence[]>>((all, occurrence) => { const key = toCalendarDateString(occurrence.due_date) ?? occurrence.due_date; (all[key] ||= []).push(occurrence); return all; }, {});
  const gridStart = new Date(month.getFullYear(), month.getMonth(), 1 - new Date(month.getFullYear(), month.getMonth(), 1).getDay());
  const cells = Array.from({ length: 42 }, (_, index) => new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + index));
  const keyOf = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const monthCount = occurrences.filter((o) => { const d = toCalendarDisplayDate(o.due_date); return d && d.getMonth() === month.getMonth() && d.getFullYear() === month.getFullYear(); }).length;
  return <div>
    <div className="mb-3 flex items-center justify-between">
      <div className="text-sm font-semibold text-[rgb(var(--color-text-900))]">{formatDate(month, { month: 'long', year: 'numeric' })}<span className="ml-2 rounded-full bg-[rgb(var(--color-border-100))] px-2 py-0.5 text-[11px] font-medium text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.calendar.dueCount', { defaultValue: '{{count}} due', count: monthCount })}</span></div>
      <div className="flex items-center gap-1">
        <button id="maintenance-calendar-prev" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} className="rounded-md border border-[rgb(var(--color-border-200))] px-2 py-1 text-sm text-[rgb(var(--color-text-600))] hover:bg-[rgb(var(--color-border-100))]">‹</button>
        <button id="maintenance-calendar-today" onClick={() => setMonth(new Date(today.getFullYear(), today.getMonth(), 1))} className="rounded-md border border-[rgb(var(--color-border-200))] px-2 py-1 text-xs font-medium text-[rgb(var(--color-text-600))] hover:bg-[rgb(var(--color-border-100))]">{t('maintenanceCommandCenter.calendar.today', { defaultValue: 'Today' })}</button>
        <button id="maintenance-calendar-next" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} className="rounded-md border border-[rgb(var(--color-border-200))] px-2 py-1 text-sm text-[rgb(var(--color-text-600))] hover:bg-[rgb(var(--color-border-100))]">›</button>
      </div>
    </div>
    <div className="grid grid-cols-7 border-b border-[rgb(var(--color-border-200))] pb-1">{WEEKDAY_LABEL_DEFAULTS.map((fallback, day) => <div key={fallback} className="px-1 text-center text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-400))]">{weekdayName(day, t)}</div>)}</div>
    <div className="grid grid-cols-7 overflow-hidden rounded-b-md border-x border-b border-[rgb(var(--color-border-200))]">{cells.map((date, index) => {
      const inMonth = date.getMonth() === month.getMonth();
      const isToday = date.getTime() === today.getTime();
      const items = byDay[keyOf(date)] ?? [];
      const hasSelection = items.some((o) => o.occurrence_id === selectedId);
      return <div key={index} className={`min-h-[88px] border-t border-[rgb(var(--color-border-100))] p-1.5 ${index % 7 !== 0 ? 'border-l' : ''} ${inMonth ? '' : 'bg-[rgb(var(--color-border-50))]'} ${hasSelection ? 'bg-[rgb(var(--color-primary-50))] ring-2 ring-inset ring-[rgb(var(--color-primary-400))]' : ''}`}>
        <div className={`mb-1 flex h-5 w-5 items-center justify-center rounded-full text-[11px] ${isToday
          ? 'chip-primary font-bold'
          : inMonth ? 'text-[rgb(var(--color-text-700))]' : 'text-[rgb(var(--color-text-300))]'}`}>{date.getDate()}</div>
        {items.slice(0, 3).map((occurrence) => <button id={`maintenance-calendar-occurrence-${occurrence.occurrence_id}`} key={occurrence.occurrence_id} onClick={() => onSelect(occurrence)} title={`${occurrence.schedule_name} — ${occurrence.asset_name ?? ''}`} className={`mb-1 block w-full truncate rounded border px-1.5 py-0.5 text-left text-[11px] font-semibold ${calendarChipClass(occurrence)} ${occurrence.occurrence_id === selectedId ? 'ring-2 ring-[rgb(var(--color-primary-400))]' : ''}`}>{occurrence.schedule_name}</button>)}
        {items.length > 3 && <div className="px-1 text-[10px] text-[rgb(var(--color-text-400))]">{t('maintenanceCommandCenter.calendar.moreCount', { defaultValue: '+{{count}} more', count: items.length - 3 })}</div>}
      </div>;
    })}</div>
    <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-[rgb(var(--color-text-500))]"><span className="mr-1 font-medium uppercase tracking-wide text-[rgb(var(--color-text-400))]">{t('maintenanceCommandCenter.calendar.legend', { defaultValue: 'Legend' })}</span><span className="rounded border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-1.5 py-0.5 font-medium text-[rgb(var(--badge-error-text))]">{t('maintenanceCommandCenter.kpi.overdue', { defaultValue: 'Overdue' })}</span><span className="rounded border border-[rgb(var(--badge-warning-border))] bg-[rgb(var(--badge-warning-bg))] px-1.5 py-0.5 font-medium text-[rgb(var(--badge-warning-text))]">{t('maintenanceCommandCenter.kpi.dueToday', { defaultValue: 'Due today' })}</span><span className="rounded border border-[rgb(var(--badge-info-border))] bg-[rgb(var(--badge-info-bg))] px-1.5 py-0.5 font-medium text-[rgb(var(--badge-info-text))]">{t('maintenanceCommandCenter.calendar.scheduled', { defaultValue: 'Scheduled' })}</span><span className="rounded border border-[rgb(var(--badge-success-border))] bg-[rgb(var(--badge-success-bg))] px-1.5 py-0.5 font-medium text-[rgb(var(--badge-success-text))]">{t('maintenanceCommandCenter.filters.completed', { defaultValue: 'Completed' })}</span></div>
  </div>;
}
function Detail({ occurrence, assignableUsers, onAssign, onTicket, onComplete, onSkip, onPause }: { occurrence: AssetMaintenanceOccurrence; assignableUsers: { user_id: string; first_name: string; last_name: string }[]; onAssign: (userId: string | null) => void; onTicket: () => void; onComplete: () => void; onSkip: () => void; onPause: () => void }) { const { t, i18n } = useTranslation('msp/assets'); const locale = i18n?.language ?? 'en'; const dateLabel = useDateLabel(); const checklist = checklistEntries(occurrence.maintenance_data, t); const execution = checklistItems(occurrence.schedule_config); return <div className="flex h-full flex-col gap-5"><div><div className="flex items-center gap-2"><h2 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">{occurrence.schedule_name}</h2><Badge variant={tone(occurrence)}>{urgencyLabel(occurrence, t)}</Badge></div><div className="mt-0.5 text-sm text-[rgb(var(--color-text-600))]">{occurrence.client_id ? <Link id="maintenance-detail-client-link" href={`/msp/clients/${occurrence.client_id}`} className="font-medium text-[rgb(var(--color-primary-600))] hover:underline">{occurrence.client_name}</Link> : occurrence.client_name || t('maintenanceCommandCenter.detail.unassignedClient', { defaultValue: 'Unassigned client' })}{[occurrence.asset_tag, occurrence.asset_location].filter(Boolean).map((token) => <span key={String(token)}> · {token}</span>)} {t('maintenanceCommandCenter.detail.dueSuffix', { defaultValue: '· due {{date}}', date: dateLabel(occurrence.due_date) })}</div></div><div className="grid grid-cols-2 items-start gap-x-4 gap-y-3 text-sm lg:grid-cols-3"><div><div className="text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.fields.asset', { defaultValue: 'Asset' })}</div><Link id="maintenance-detail-asset-link" className="font-medium text-[rgb(var(--color-primary-600))]" href={`/msp/assets/${occurrence.asset_id}`}>{occurrence.asset_name || occurrence.asset_id}</Link></div><div><div className="text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.fields.type', { defaultValue: 'Type' })}</div><div className="font-medium first-letter:uppercase text-[rgb(var(--color-text-900))]">{occurrence.maintenance_type ? maintenanceTypeLabel(occurrence.maintenance_type, t) : null}</div></div><div><div className="text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.fields.cadence', { defaultValue: 'Cadence' })}</div><div className="font-medium text-[rgb(var(--color-text-900))]">{cadenceLabel(occurrence.frequency, occurrence.frequency_interval, occurrence.schedule_config, t, locale)}</div></div><div><div className="text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]" title={t('maintenanceCommandCenter.detail.nextDueTooltip', { defaultValue: 'Next due advances from the actual completion date.' })}>{t('maintenanceCommandCenter.fields.nextDue', { defaultValue: 'Next due' })}</div><div className="font-medium text-[rgb(var(--color-text-900))]">{dateLabel(occurrence.due_date)}</div></div><div><div className="text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.fields.lastDone', { defaultValue: 'Last done' })}</div><div className="font-medium text-[rgb(var(--color-text-900))]">{occurrence.last_maintenance ? dateLabel(occurrence.last_maintenance) : t('maintenanceCommandCenter.detail.never', { defaultValue: 'Never' })}</div></div><div><div className="text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.fields.assignee', { defaultValue: 'Assignee' })}</div>{occurrence.ticket_id && occurrence.status === 'open' ? <select id="maintenance-assignee-select" value={occurrence.ticket_assigned_to ?? ''} onChange={(event) => onAssign(event.target.value || null)} className="mt-0.5 w-full max-w-[200px] rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-2 h-control text-sm font-medium text-[rgb(var(--color-text-900))]"><option value="">{t('maintenanceCommandCenter.detail.unassigned', { defaultValue: 'Unassigned' })}</option>{assignableUsers.map((candidate) => <option key={candidate.user_id} value={candidate.user_id}>{candidate.first_name} {candidate.last_name}</option>)}</select> : <div className="font-medium text-[rgb(var(--color-text-900))]">{[occurrence.ticket_assignee_first_name, occurrence.ticket_assignee_last_name].filter(Boolean).join(' ') || t('maintenanceCommandCenter.detail.assignViaTicket', { defaultValue: 'Assign via ticket' })}</div>}</div><div><div className="text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.fields.createdBy', { defaultValue: 'Created by' })}</div><div className="font-medium text-[rgb(var(--color-text-900))]">{[occurrence.schedule_created_by_first_name, occurrence.schedule_created_by_last_name].filter(Boolean).join(' ') || t('maintenanceCommandCenter.system', { defaultValue: 'System' })}</div></div><div><div className="text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.fields.linkedTicket', { defaultValue: 'Linked ticket' })}</div>{occurrence.ticket_id ? <Link id="maintenance-linked-ticket" href={`/msp/tickets/${occurrence.ticket_id}`} className="mt-0.5 inline-flex items-center gap-1.5 rounded-full border border-[rgb(var(--color-primary-200))] bg-[rgb(var(--color-primary-50))] px-2.5 py-0.5 text-xs font-medium text-[rgb(var(--color-primary-700))]"><span className={`h-1.5 w-1.5 rounded-full ${occurrence.ticket_closed ? 'bg-[rgb(var(--color-text-400))]' : 'bg-[rgb(var(--badge-success-bg))]'}`} />{occurrence.ticket_number ? `#${occurrence.ticket_number}` : occurrence.ticket_title || occurrence.ticket_id} · {occurrence.ticket_closed ? t('maintenanceCommandCenter.detail.ticketClosed', { defaultValue: 'Closed' }) : t('maintenanceCommandCenter.detail.ticketOpen', { defaultValue: 'Open' })}<span aria-hidden>↗</span></Link> : <div className="text-sm text-[rgb(var(--color-text-400))]">{t('maintenanceCommandCenter.detail.noTicketYet', { defaultValue: 'None yet' })}</div>}</div></div>
    {occurrence.status === 'open' && <div><div className="mb-2 text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.detail.execution', { defaultValue: 'Execution' })}{execution.length > 0 ? ` 0/${execution.length}` : ''}</div>{execution.length > 0 ? <><ul className="space-y-1.5">{execution.map((item) => <li key={item.key} className="flex items-center gap-2 text-sm text-[rgb(var(--color-text-700))]"><span className="h-4 w-4 shrink-0 rounded border border-[rgb(var(--color-border-300))]" />{item.label}</li>)}</ul></> : <p className="text-sm text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.detail.noChecklistPrefix', { defaultValue: 'No checklist on this plan —' })} <Link id="maintenance-add-steps-link" href={`/msp/assets/${occurrence.asset_id}`} className="font-medium text-[rgb(var(--color-primary-600))] hover:underline">{t('maintenanceCommandCenter.detail.addStepsLink', { defaultValue: 'add steps on the asset' })}</Link> {t('maintenanceCommandCenter.detail.noChecklistSuffix', { defaultValue: 'to guide technicians.' })}</p>}</div>}
    <div><div className="mb-2 text-[11px] font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.detail.timeline', { defaultValue: 'Timeline' })}</div><ol className="ml-1.5 space-y-2.5 border-l-2 border-[rgb(var(--color-border-200))] pl-5">{[
      { key: 'created', title: t('maintenanceCommandCenter.timeline.created', { defaultValue: 'Occurrence created' }), date: occurrence.created_at, tone: 'border-[rgb(var(--color-text-300))]' },
      ...(occurrence.ticket_id ? [{ key: 'ticket', title: t('maintenanceCommandCenter.timeline.ticketLinked', { defaultValue: 'Ticket linked — {{ticket}}', ticket: occurrence.ticket_title || occurrence.ticket_id }), date: undefined, tone: 'border-[rgb(var(--color-primary-400))]' }] : []),
      ...(occurrence.status === 'open' ? [{ key: 'due', title: t('maintenanceCommandCenter.timeline.dueRepeats', { defaultValue: 'Due — repeats {{cadence}}', cadence: uncapitalize(cadenceLabel(occurrence.frequency, occurrence.frequency_interval, occurrence.schedule_config, t, locale), locale) }), date: occurrence.due_date, tone:dueDaysDelta(occurrence) !== null && dueDaysDelta(occurrence)! < 0 ? 'border-[rgb(var(--badge-error-border))]' : 'border-[rgb(var(--badge-warning-border))]' }] : []),
      ...(occurrence.status === 'completed' ? [{ key: 'done', title: t('maintenanceCommandCenter.timeline.completedBy', { defaultValue: 'Completed by {{name}}{{notes}}', name: personName(occurrence.performed_by_first_name, occurrence.performed_by_last_name, occurrence.performed_by, t), notes: occurrence.completion_notes ? ` — ${occurrence.completion_notes}` : '' }), date: occurrence.performed_at, tone: 'border-[rgb(var(--badge-success-border))]' }] : []),
      ...(occurrence.status === 'skipped' ? [{ key: 'skipped', title: t('maintenanceCommandCenter.timeline.skippedBy', { defaultValue: 'Skipped by {{name}}', name: personName(occurrence.closed_by_first_name, occurrence.closed_by_last_name, occurrence.closed_by, t) }), date: occurrence.closed_at, tone: 'border-[rgb(var(--color-text-400))]' }] : []),
    ].map((event) => <li key={event.key} className="relative"><span className={`absolute -left-[28px] top-0.5 h-3.5 w-3.5 rounded-full border-2 bg-[rgb(var(--color-card))] shadow-sm ${event.tone}`} /><div className="text-sm font-semibold text-[rgb(var(--color-text-800))]">{event.title}</div>{event.date && <div className="text-xs text-[rgb(var(--color-text-500))]">{dateLabel(event.date)}</div>}</li>)}</ol></div>{occurrence.status === 'completed' &&<div id="maintenance-completion-audit" className="space-y-2 rounded-md border border-[rgb(var(--color-border-200))] p-3 text-sm"><div className="font-medium text-[rgb(var(--color-text-900))]">{t('maintenanceCommandCenter.evidence.completionTitle', { defaultValue: 'Completion evidence' })}</div><div><span className="text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.evidence.performed', { defaultValue: 'Performed:' })}</span> {occurrence.performed_at ? dateLabel(occurrence.performed_at) : t('maintenanceCommandCenter.notRecorded', { defaultValue: 'Not recorded' })}</div><div><span className="text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.evidence.performedBy', { defaultValue: 'Performed by:' })}</span> {personName(occurrence.performed_by_first_name, occurrence.performed_by_last_name, occurrence.performed_by, t)}</div>{occurrence.completion_notes && <div><span className="text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.evidence.notes', { defaultValue: 'Notes:' })}</span> {occurrence.completion_notes}</div>}{checklist.length > 0 && <div><div className="text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.evidence.checklist', { defaultValue: 'Checklist:' })}</div><ul className="list-disc pl-5">{checklist.map(({ key, value }) => <li key={key}>{key}: {value}</li>)}</ul></div>}</div>}{occurrence.status === 'skipped' && <div id="maintenance-skip-audit" className="space-y-2 rounded-md border border-[rgb(var(--color-border-200))] p-3 text-sm"><div className="font-medium text-[rgb(var(--color-text-900))]">{t('maintenanceCommandCenter.evidence.skipTitle', { defaultValue: 'Skip evidence' })}</div><div><span className="text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.evidence.reason', { defaultValue: 'Reason:' })}</span> {occurrence.skip_reason || t('maintenanceCommandCenter.notRecorded', { defaultValue: 'Not recorded' })}</div><div><span className="text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.evidence.closedBy', { defaultValue: 'Closed by:' })}</span> {personName(occurrence.closed_by_first_name, occurrence.closed_by_last_name, occurrence.closed_by, t)}</div><div><span className="text-[rgb(var(--color-text-500))]">{t('maintenanceCommandCenter.evidence.closed', { defaultValue: 'Closed:' })}</span> {occurrence.closed_at ? dateLabel(occurrence.closed_at) : t('maintenanceCommandCenter.notRecorded', { defaultValue: 'Not recorded' })}</div></div>}{occurrence.status === 'open' && <div className="flex flex-wrap items-center gap-2 border-t border-[rgb(var(--color-border-200))] pt-4"><Button id="maintenance-complete-occurrence" onClick={onComplete}><CheckCircle2 className="mr-1.5 h-4 w-4" />{t('maintenanceCommandCenter.actions.complete', { defaultValue: 'Complete maintenance' })}</Button>{occurrence.ticket_id ? <Link id="maintenance-open-ticket" href={`/msp/tickets/${occurrence.ticket_id}`} className="inline-flex items-center rounded-md border border-[rgb(var(--color-border-200))] px-3 py-2 text-sm font-medium text-[rgb(var(--color-text-700))] hover:bg-[rgb(var(--color-border-100))]">{t('maintenanceCommandCenter.actions.openTicket', { defaultValue: 'Open ticket ↗' })}</Link> : <CreateButton
      id="maintenance-create-ticket"
      size="sm"
      variant="outline"
      onClick={onTicket}
      label={t('maintenanceCommandCenter.actions.createTicket', { defaultValue: 'Add ticket' })}
    />}<span className="mx-1 h-5 w-px bg-[rgb(var(--color-border-200))]" /><Button id="maintenance-skip-occurrence" size="sm" variant="ghost" onClick={onSkip} title={t('maintenanceCommandCenter.actions.skipTooltip', { defaultValue: 'Skip with a required reason — the plan advances to its next occurrence' })}>{t('maintenanceCommandCenter.actions.skip', { defaultValue: 'Skip' })}</Button><Button id="maintenance-pause-schedule" size="sm" variant="ghost" onClick={onPause}>{t('maintenanceCommandCenter.actions.pausePlan', { defaultValue: 'Pause plan' })}</Button></div>}</div>; }
