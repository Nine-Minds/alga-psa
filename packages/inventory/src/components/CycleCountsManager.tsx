'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useCallback } from 'react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { usePageCreateShortcut, useDialogSubmitShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import type { ColumnDefinition, ICountSession, IStockLocation } from '@alga-psa/types';
import {
  listCountSessions,
  startCountSession,
  getCountSession,
  recordCount,
  submitCountForReview,
  approveCountSession,
  cancelCountSession,
  type CountSessionView,
  type CountLineView,
  type UnexpectedSerialDisposition,
} from '../actions';

type SessionRow = ICountSession & { location_name: string | null; line_count: number; counted_count: number };

const isReturnedActionError = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);

export function CycleCountsManager({
  initialSessions,
  locations,
  defaultCurrencyCode = 'USD',
}: {
  initialSessions: SessionRow[];
  locations: IStockLocation[];
  defaultCurrencyCode?: string;
}) {
  const { t } = useTranslation('features/inventory');
  const { money } = useCurrencyFormat();
  const [sessions, setSessions] = useState<SessionRow[]>(initialSessions || []);
  const [startOpen, setStartOpen] = useState(false);
  const [startLocation, setStartLocation] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const [detail, setDetail] = useState<CountSessionView | null>(null);
  // Per-line draft entries (qty text or serial textarea), keyed by service_id.
  const [entries, setEntries] = useState<Record<string, string>>({});
  // Approver dispositions for unexpected serials, keyed by serial.
  const [dispositions, setDispositions] = useState<Record<string, 'add' | 'exclude'>>({});

  const STATUS_BADGES: Record<string, { label: string; variant: BadgeVariant }> = {
    draft: { label: t('counts.status.draft', 'Draft'), variant: 'secondary' },
    in_progress: { label: t('counts.status.counting', 'Counting'), variant: 'warning' },
    review: { label: t('counts.status.inReview', 'In review'), variant: 'info' },
    approved: { label: t('counts.status.approved', 'Approved'), variant: 'success' },
    cancelled: { label: t('counts.status.cancelled', 'Cancelled'), variant: 'error' },
  };

  const reload = useCallback(async () => {
    try {
      const result = await listCountSessions();
      if (isReturnedActionError(result)) {
        setSessions([]);
        toast.error(getErrorMessage(result));
        return;
      }
      setSessions(result);
    } catch (e: any) {
      toast.error(e?.message || t('counts.loadSessionsFailed', "Couldn't load count sessions."));
    }
  }, [t]);

  const openDetail = async (sessionId: string) => {
    try {
      const view = await getCountSession(sessionId);
      if (isReturnedActionError(view)) {
        setDetail(null);
        toast.error(getErrorMessage(view));
        return;
      }
      setDetail(view);
      const draft: Record<string, string> = {};
      for (const l of view.lines) {
        draft[l.service_id] = l.is_serialized
          ? (l.counted_serials ?? []).join('\n')
          : l.counted_qty != null
            ? String(l.counted_qty)
            : '';
      }
      setEntries(draft);
      // Prune dispositions to serials that are still unexpected — never wipe them:
      // submit-for-review reloads the session, and the approver's picks must survive it.
      const stillUnexpected = new Set<string>();
      if (view.can_review) {
        for (const l of view.lines) {
          if (!l.is_serialized) continue;
          const expected = new Set(l.expected_serials_visible ?? []);
          for (const s of l.counted_serials ?? []) if (!expected.has(s)) stillUnexpected.add(s);
        }
      }
      setDispositions((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([serial]) => stillUnexpected.has(serial))),
      );
    } catch (e: any) {
      toast.error(e?.message || t('counts.loadSessionFailed', "Couldn't load the session."));
    }
  };

  const openStart = () => setStartOpen(true);
  usePageCreateShortcut(openStart);

  const start = async () => {
    if (busy !== null) return;
    if (!startLocation) {
      toast.error(t('counts.pickLocation', 'Pick a location to count.'));
      return;
    }
    setBusy('start');
    try {
      const session = await startCountSession(startLocation);
      if (isReturnedActionError(session)) {
        toast.error(getErrorMessage(session));
        return;
      }
      toast.success(t('counts.started', 'Count started — expected quantities were snapshotted.'));
      setStartOpen(false);
      setStartLocation('');
      await reload();
      await openDetail(session.session_id);
    } catch (e: any) {
      toast.error(e?.message || t('counts.startFailed', "Couldn't start the count."));
    } finally {
      setBusy(null);
    }
  };
  useDialogSubmitShortcut(
    () => document.querySelector<HTMLFormElement>('#cycle-counts-manager-form')?.requestSubmit(),
    { active: startOpen, enabled: startOpen && busy === null },
  );

  const saveLine = async (line: CountLineView) => {
    if (!detail) return;
    const raw = entries[line.service_id] ?? '';
    setBusy(`line:${line.service_id}`);
    try {
      let result;
      if (line.is_serialized) {
        const serials = raw.split('\n').map((s) => s.trim()).filter(Boolean);
        result = await recordCount(detail.session_id, line.service_id, { serials });
      } else {
        const qty = Number(raw);
        result = await recordCount(detail.session_id, line.service_id, { counted_qty: qty });
      }
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('counts.recorded', 'Count recorded.'));
      await openDetail(detail.session_id);
    } catch (e: any) {
      toast.error(e?.message || t('counts.recordFailed', "Couldn't record the count."));
    } finally {
      setBusy(null);
    }
  };

  const submit = async () => {
    if (!detail) return;
    setBusy('submit');
    try {
      const result = await submitCountForReview(detail.session_id);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('counts.submitted', 'Submitted for review.'));
      await reload();
      await openDetail(detail.session_id);
    } catch (e: any) {
      toast.error(e?.message || t('counts.submitFailed', "Couldn't submit the session."));
    } finally {
      setBusy(null);
    }
  };

  const approve = async () => {
    if (!detail) return;
    const dispositionList: UnexpectedSerialDisposition[] = Object.entries(dispositions).map(
      ([serial_number, action]) => ({ serial_number, action }),
    );
    setBusy('approve');
    try {
      const result = await approveCountSession(detail.session_id, dispositionList);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      const parts = [
        t('counts.adjustments', '{{count}} adjustment(s)', { count: result.adjustments.length }),
        result.retired_serials.length ? t('counts.unitsRetired', '{{count}} unit(s) retired', { count: result.retired_serials.length }) : null,
        result.added_serials.length ? t('counts.unitsAdded', '{{count}} unit(s) added', { count: result.added_serials.length }) : null,
      ].filter(Boolean);
      toast.success(t('counts.approved', 'Count approved — {{summary}}.', { summary: parts.join(', ') }));
      if (result.stale_service_ids.length > 0) {
        toast(t('counts.staleLines', '{{count}} line(s) were stale (stock moved mid-count) and were skipped — recount them.', { count: result.stale_service_ids.length }), { icon: '⚠️' });
      }
      if (result.uncounted_service_ids.length > 0) {
        toast(t('counts.uncountedLines', '{{count}} line(s) were never counted and were left untouched.', { count: result.uncounted_service_ids.length }), { icon: 'ℹ️' });
      }
      await reload();
      await openDetail(detail.session_id);
    } catch (e: any) {
      toast.error(e?.message || t('counts.approveFailed', "Couldn't approve the session."));
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    if (!detail) return;
    setBusy('cancel');
    try {
      const result = await cancelCountSession(detail.session_id);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('counts.cancelledDone', 'Count cancelled — no stock was touched.'));
      setDetail(null);
      await reload();
    } catch (e: any) {
      toast.error(e?.message || t('counts.cancelFailed', "Couldn't cancel the session."));
    } finally {
      setBusy(null);
    }
  };

  /** Unexpected serials for a serialized line (approver view only). */
  const unexpectedSerials = (line: CountLineView): string[] => {
    if (!detail?.can_review || !line.is_serialized) return [];
    const expected = new Set(line.expected_serials_visible ?? []);
    return (line.counted_serials ?? []).filter((s) => !expected.has(s));
  };

  const columns: ColumnDefinition<SessionRow>[] = [
    { title: t('counts.fields.location', 'Location'), dataIndex: 'location_name', kind: 'name', render: (v: any, rec) => v || rec.location_id },
    {
      title: t('common.status', 'Status'),
      dataIndex: 'status',
      kind: 'status',
      keep: 1,
      render: (v: any) => {
        const meta = STATUS_BADGES[v] ?? { label: String(v), variant: 'secondary' as BadgeVariant };
        return (
          <Badge variant={meta.variant} size="sm">
            {meta.label}
          </Badge>
        );
      },
    },
    {
      title: t('counts.columns.progress', 'Progress'),
      dataIndex: 'line_count',
      kind: 'number',
      keep: 2,
      render: (_: any, rec) => t('counts.progressValue', '{{counted}} of {{total}} counted', { counted: rec.counted_count, total: rec.line_count }),
    },
    {
      title: t('counts.columns.started', 'Started'),
      dataIndex: 'started_at',
      kind: 'date',
      keep: 3,
      render: (v: any) => (v ? new Date(v).toLocaleDateString() : t('common.emptyValue', '—')),
    },
    {
      title: t('common.actions', 'Actions'),
      dataIndex: 'session_id',
      kind: 'actions',
      keep: 'always',
      render: (_: any, rec) => (
        <Button id={`open-count-${rec.session_id}`} variant="outline" size="sm" onClick={() => openDetail(rec.session_id)}>
          {t('counts.open', 'Open')}
        </Button>
      ),
    },
  ];

  const editable = detail?.status === 'in_progress';

  return (
    <ListPage edge="shell" id="cycle-counts-page">
      <ListPageHeading
        title={t('counts.title', 'Cycle counts')}
        subtitle={t('counts.subtitle', 'Blind per-location stock takes — variances apply through the movement ledger on approval.')}
        actions={
          <Button id="cycle-counts-start-button" onClick={openStart}>
            {t('counts.startCount', 'Start count')}
          </Button>
        }
      />

      <DataTable id="cycle-counts-table" data={sessions} columns={columns} />

      {/* ---- Start dialog ---- */}
      <Dialog isOpen={startOpen} onClose={() => setStartOpen(false)} title={t('counts.startDialogTitle', 'Start a cycle count')} id="start-count-dialog"  footer={
          <FormActions
            id="cycle-counts-manager"
            form="cycle-counts-manager-form"
            mode="create"
            cancelId="start-count-cancel"
            saveId="start-count-submit"
            saveLabel={busy === 'start' ? t('counts.starting', 'Starting…') : t('counts.startCount', 'Start count')}
            onCancel={() => setStartOpen(false)}
            isSaving={busy !== null}
          />
        }
      >
        <Form id="cycle-counts-manager-form" onSubmit={start}>
          <FormField label={t('counts.fields.location', 'Location')} required
            error={startLocation ? null : t('counts.pickLocation', 'Pick a location to count.')}>
            <CustomSelect
            id="start-count-location"
            placeholder={t('counts.fields.locationPlaceholder', 'Select a location…')}
            value={startLocation}
            onValueChange={setStartLocation}
            options={locations.map((l) => ({ value: l.location_id, label: l.name }))}
          />
          </FormField>
          <p className="text-xs text-gray-500">
            {t('counts.blindCountHint', 'Expected quantities are snapshotted now and hidden during counting (blind count).')}
          </p>
        </Form>
      </Dialog>

      {/* ---- Session detail ---- */}
      <Dialog
        isOpen={detail !== null}
        onClose={() => setDetail(null)}
        title={detail ? t('counts.detailTitle', 'Count — {{location}}', { location: detail.location_name || detail.location_id }) : t('counts.count', 'Count')}
        id="count-session-dialog"
        className="max-w-4xl"
      >
        {detail && (
          <div className="space-y-field">
            <div className="flex items-center justify-between">
              <Badge variant={(STATUS_BADGES[detail.status] ?? { variant: 'secondary' }).variant as BadgeVariant} size="sm">
                {(STATUS_BADGES[detail.status] ?? { label: detail.status }).label}
              </Badge>
              <div className="flex gap-toolbar">
                {detail.status === 'in_progress' && (
                  <Button id="count-submit-review" size="sm" disabled={busy !== null} onClick={submit}>
                    {busy === 'submit' ? t('counts.submitting', 'Submitting…') : t('counts.submitForReview', 'Submit for review')}
                  </Button>
                )}
                {detail.can_review && (detail.status === 'review' || detail.status === 'in_progress') && (
                  <Button id="count-approve" size="sm" disabled={busy !== null} onClick={approve}>
                    {busy === 'approve' ? t('counts.approving', 'Approving…') : t('counts.approveApply', 'Approve & apply')}
                  </Button>
                )}
                {(detail.status === 'in_progress' || detail.status === 'review') && (
                  <Button id="count-cancel-session" variant="ghost" size="sm" disabled={busy !== null} onClick={cancel}>
                    {t('counts.cancelCount', 'Cancel count')}
                  </Button>
                )}
              </div>
            </div>

            {detail.lines.length === 0 ? (
              <p className="text-sm text-gray-500">{t('counts.noProducts', 'No tracked products at this location.')}</p>
            ) : (
              <div className="space-y-field">
                {detail.lines.map((line) => {
                  const unexpected = unexpectedSerials(line);
                  const quantity = Number(entries[line.service_id]?.trim() || NaN);
                  return (
                    <div key={line.service_id} className="border rounded p-tile space-y-field" id={`count-line-${line.service_id}`}>
                      <div className="flex items-center gap-toolbar">
                        <span className="text-sm font-medium">{line.service_name || line.service_id}</span>
                        {line.sku && <span className="text-xs text-gray-500">{line.sku}</span>}
                        {line.stale && (
                          <Badge variant="warning" size="sm">
                            {t('counts.staleBadge', 'Stale — stock moved, recount')}
                          </Badge>
                        )}
                        {detail.can_review && (
                          <span className="ml-auto text-sm text-gray-600 tabular-nums">
                            {t('counts.expected', 'Expected {{qty}}', { qty: line.expected_qty_visible })}
                            {line.variance != null && (
                              <span className={line.variance === 0 ? 'text-gray-500' : line.variance > 0 ? 'text-green-700' : 'text-red-700'}>
                                {' '}{t('counts.varianceLabel', '· variance')} {line.variance > 0 ? '+' : ''}
                                {line.variance}
                                {line.variance_value_cents != null && line.variance !== 0 && ` (${money(line.variance_value_cents, line.cost_currency ?? defaultCurrencyCode)})`}
                              </span>
                            )}
                          </span>
                        )}
                        {!detail.can_review && line.counted_qty != null && (
                          <span className="ml-auto text-sm text-gray-600 tabular-nums">{t('counts.counted', 'Counted {{qty}}', { qty: line.counted_qty })}</span>
                        )}
                      </div>

                      <Form
                        id={`count-line-form-${line.service_id}`}
                        onSubmit={() => { if (editable && busy === null) void saveLine(line); }}
                      >
                        {line.is_serialized ? (
                          <FormField label={t('counts.fields.serialsLabel', 'Serials present (one per line)')}>
                            <TextArea
                              id={`count-serials-${line.service_id}`}
                              rows={3}
                              disabled={!editable}
                              value={entries[line.service_id] ?? ''}
                              onChange={(e) => setEntries((prev) => ({ ...prev, [line.service_id]: e.target.value }))}
                            />
                          </FormField>
                        ) : (
                          <FormField
                            label={t('counts.fields.countedQty', 'Counted quantity')}
                            required={editable}
                            error={Number.isInteger(quantity) && quantity >= 0
                              ? null : t('counts.qtyInvalid', 'Count must be a non-negative whole number.')}
                          >
                            <NumericInput
                              id={`count-qty-${line.service_id}`}
                              disabled={!editable}
                              maxDecimals={0}
                              min={0}
                              value={textToNumber(entries[line.service_id])}
                              onChange={(value) => setEntries((prev) => ({ ...prev, [line.service_id]: numberToText(value) }))}
                            />
                          </FormField>
                        )}
                        {editable && (
                          <FormActions
                            id={`count-actions-${line.service_id}`}
                            mode={line.counted_qty == null ? 'create' : 'edit'}
                            saveId={`count-save-${line.service_id}`}
                            isSaving={busy === `line:${line.service_id}`}
                            saveDisabled={busy !== null}
                          />
                        )}
                      </Form>

                      {/* Unexpected serials need an explicit disposition before approval (F066). */}
                      {unexpected.length > 0 && (
                        <div className="space-y-fact border-t pt-2">
                          <p className="text-xs font-medium text-amber-700">
                            {t('counts.unexpectedPrompt', 'Unexpected serial(s) — choose what to do before approving:')}
                          </p>
                          {unexpected.map((serial) => (
                            <div key={serial} className="flex items-center gap-toolbar text-sm">
                              <span className="font-identifier">{serial}</span>
                              <CustomSelect
                                id={`disposition-${line.service_id}-${serial}`}
                                value={dispositions[serial] ?? ''}
                                placeholder={t('counts.dispositionPlaceholder', 'Disposition…')}
                                onValueChange={(value) =>
                                  setDispositions((prev) => ({ ...prev, [serial]: value as 'add' | 'exclude' }))
                                }
                                options={[
                                  { value: 'add', label: t('counts.dispositionAdd', 'Add to stock (found unit)') },
                                  { value: 'exclude', label: t('counts.dispositionExclude', 'Exclude from this count') },
                                ]}
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}


          </div>
        )}
      </Dialog>
    </ListPage>
  );
}
