'use client';

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { AlertTriangle, LockKeyhole, Pencil, Trash2 } from 'lucide-react';
import { toast } from 'react-hot-toast';
import type { IProjectBillingConfig, IProjectPhase } from '@alga-psa/types';
import type {
  ProjectBillingRollup,
  ScheduleEntryView,
} from '@alga-psa/types';
import {
  approveScheduleEntry,
  approveAndInvoiceNow,
  cancelScheduleEntry,
  deleteScheduleEntry,
  holdScheduleEntry,
  markEntryReady,
  releaseScheduleEntryHold,
  unapproveScheduleEntry,
} from '../../actions/projectBillingScheduleActions';
import StatusChip from './StatusChip';
import ScheduleEntryDialog from './ScheduleEntryDialog';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { getEntryDisplayPercentage } from './billingViewHelpers';
import { recalculateProjectTotalFromSchedule } from '../../actions/projectBillingConfigActions';
import { getCurrentDateInUserTimeZone, isPhaseBillingOverdue } from '@alga-psa/core';

interface ScheduleTableProps {
  config: IProjectBillingConfig;
  entries: ScheduleEntryView[];
  rollup: ProjectBillingRollup | null;
  phases: IProjectPhase[];
  canManage: boolean;
  /** Entry to visually highlight after a phase-completion deep link (F139). */
  highlightEntryId?: string | null;
  onChanged: () => void;
  onOpenInvoice: (invoiceId: string, invoiceNumber: string) => void;
}

function triggerDate(value: Date | string | null): Date | null {
  if (!value) return null;
  if (value instanceof Date) {
    return value;
  }
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  const date = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * F117/F118/F120/F121/F126/F128 — fixed-price payment schedule. Renders the
 * entries table (deposits distinguished, deleted-phase entries flagged as manual
 * fallback), the sum-to-total allocation footer, and the per-row lifecycle
 * actions gated on the caller's manage permission.
 */
export default function ScheduleTable({
  config,
  entries,
  rollup,
  phases,
  canManage,
  highlightEntryId,
  onChanged,
  onOpenInvoice,
}: ScheduleTableProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const { formatDate } = useFormatters();
  const { money } = useCurrencyFormat();
  const currency = config.currency;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dialogEntry, setDialogEntry] = useState<ScheduleEntryView | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [holdTarget, setHoldTarget] = useState<ScheduleEntryView | null>(null);
  const [holdReason, setHoldReason] = useState('');
  const [recalculateOpen, setRecalculateOpen] = useState(false);
  const [recalculating, setRecalculating] = useState(false);
  const [today, setToday] = useState<string | null>(null);

  useEffect(() => {
    setToday(getCurrentDateInUserTimeZone());
  }, []);

  const allocation = useMemo(() => {
    const total = config.total_price ?? 0;
    const sum = entries
      .filter((entry) => entry.status !== 'canceled')
      .reduce((acc, entry) => acc + entry.computed_amount, 0);
    const delta = total - sum;
    return { total, sum, delta, pct: rollup?.allocated_pct ?? (total > 0 ? (sum / total) * 100 : 0) };
  }, [config.total_price, entries, rollup]);

  const run = async <T,>(
    id: string,
    action: () => Promise<T>,
    successKey: string,
    fallback: string,
    onResult?: (result: T) => void,
  ) => {
    setBusyId(id);
    try {
      const result = await action();
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t(successKey, fallback));
      onResult?.(result);
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const openAdd = () => { setDialogEntry(null); setDialogOpen(true); };
  const openEdit = (entry: ScheduleEntryView) => { setDialogEntry(entry); setDialogOpen(true); };

  const submitHold = async () => {
    if (busyId !== null) return;
    if (!holdTarget) return;
    const target = holdTarget;
    setHoldTarget(null);
    await run(
      target.schedule_entry_id,
      () => holdScheduleEntry(target.schedule_entry_id, holdReason.trim()),
      'billing.schedule.held', 'Entry held',
    );
    setHoldReason('');
  };

  const renderTriggerCell = (entry: ScheduleEntryView) => {
    if (entry.phase_deleted) {
      return <span className="text-amber-600 dark:text-amber-400">{t('billing.schedule.phaseRemoved', 'Manual · phase removed')}</span>;
    }
    if (entry.trigger_type === 'phase') {
      return entry.phase_name ?? t('billing.schedule.phaseTrigger', 'Phase completion');
    }
    if (entry.trigger_type === 'date') {
      const date = triggerDate(entry.trigger_date);
      return date ? formatDate(date, { dateStyle: 'medium' }) : '';
    }
    return t('billing.entry.triggerManual', 'Manual');
  };

  const renderSubLine = (entry: ScheduleEntryView) => {
    if (entry.entry_type === 'deposit') {
      return config.deposit_treatment === 'credit'
        ? t('billing.schedule.depositCredit', 'Deposit · applied as credit')
        : t('billing.schedule.depositDeduct', 'Deposit · deducted from final');
    }
    if (entry.status === 'held' && entry.hold_reason) {
      return t('billing.schedule.heldReason', 'On hold: {{reason}}', { reason: entry.hold_reason });
    }
    if (entry.trigger_type === 'phase' && entry.phase_name) {
      return t('billing.schedule.phaseSub', 'Phase: {{name}}', { name: entry.phase_name });
    }
    if (entry.trigger_type === 'date') {
      const date = triggerDate(entry.trigger_date);
      return t('billing.schedule.dateSub', 'On {{date}}', {
        date: date ? formatDate(date, { dateStyle: 'medium' }) : '',
      });
    }
    return t('billing.schedule.manualSub', 'Manual trigger');
  };

  const renderActions = (entry: ScheduleEntryView) => {
    if (!canManage) return null;
    const busy = busyId === entry.schedule_entry_id;
    const isManualPending = entry.status === 'pending'
      && (entry.trigger_type === 'manual' || entry.phase_deleted);

    return (
      <div className="flex items-center justify-end gap-1.5 whitespace-nowrap">
        {entry.status === 'ready' && (
          <>
            {config.invoice_mode === 'standalone' ? (
              <Button
                id={`billing-approve-invoice-${entry.schedule_entry_id}`}
                size="xs"
                disabled={busy}
                onClick={() => run(
                  entry.schedule_entry_id,
                  () => approveAndInvoiceNow(entry.schedule_entry_id),
                  'billing.schedule.invoiced',
                  'Invoice generated',
                  (result) => {
                    result.warnings.forEach((warning) => toast(warning, { icon: '⚠️' }));
                    onOpenInvoice(result.invoice_id, result.entry.invoice_number ?? result.invoice_id);
                  },
                )}
              >
                {t('billing.schedule.approveInvoice', 'Approve & invoice')}
              </Button>
            ) : (
              <Button
                id={`billing-approve-${entry.schedule_entry_id}`}
                size="xs"
                disabled={busy}
                onClick={() => run(
                  entry.schedule_entry_id,
                  () => approveScheduleEntry(entry.schedule_entry_id),
                  'billing.schedule.approved', 'Entry approved',
                  (result) => { if (result.allocation_warning) toast(result.allocation_warning, { icon: '⚠️' }); },
                )}
              >
                {t('billing.schedule.approve', 'Approve')}
              </Button>
            )}
            <Button
              id={`billing-hold-${entry.schedule_entry_id}`}
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => { setHoldTarget(entry); setHoldReason(''); }}
            >
              {t('billing.schedule.hold', 'Hold')}
            </Button>
          </>
        )}
        {isManualPending && (
          <Button
            id={`billing-mark-ready-${entry.schedule_entry_id}`}
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => run(entry.schedule_entry_id, () => markEntryReady(entry.schedule_entry_id), 'billing.schedule.markedReady', 'Marked ready')}
          >
            {t('billing.schedule.markReady', 'Mark ready')}
          </Button>
        )}
        {entry.status === 'approved' && (
          <>
            <Button
              id={`billing-unapprove-${entry.schedule_entry_id}`}
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => run(
                entry.schedule_entry_id,
                () => unapproveScheduleEntry(entry.schedule_entry_id),
                'billing.schedule.unapproved',
                'Approval removed',
              )}
            >
              {t('billing.schedule.unapprove', 'Unapprove')}
            </Button>
            <Button
              id={`billing-cancel-${entry.schedule_entry_id}`}
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => run(
                entry.schedule_entry_id,
                () => cancelScheduleEntry(entry.schedule_entry_id),
                'billing.schedule.canceled',
                'Entry canceled',
                (result) => {
                  if (result.products_moved_to_hold > 0) {
                    toast(t('billing.schedule.productsMovedToHold', '{{count}} linked product(s) moved to On hold', {
                      count: result.products_moved_to_hold,
                    }), { icon: '⚠️' });
                  }
                },
              )}
            >
              {t('common:actions.cancel', 'Cancel')}
            </Button>
          </>
        )}
        {entry.status === 'held' && (
          <Button
            id={`billing-release-hold-${entry.schedule_entry_id}`}
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => run(
              entry.schedule_entry_id,
              () => releaseScheduleEntryHold(entry.schedule_entry_id),
              'billing.schedule.holdReleased',
              'Hold released',
            )}
          >
            {t('billing.schedule.releaseHold', 'Release hold')}
          </Button>
        )}
        {entry.status === 'pending' && (
          <>
            <button
              id={`billing-edit-${entry.schedule_entry_id}`}
              type="button"
              disabled={busy}
              onClick={() => openEdit(entry)}
              className="rounded p-1 text-[rgb(var(--color-text-500))] hover:bg-[rgb(var(--color-border-100))]"
              title={t('common:actions.edit', 'Edit')}
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
            <button
              id={`billing-delete-${entry.schedule_entry_id}`}
              type="button"
              disabled={busy}
              onClick={() => run(
                entry.schedule_entry_id,
                () => deleteScheduleEntry(entry.schedule_entry_id),
                'billing.schedule.deleted',
                'Entry deleted',
                (result) => {
                  if (result.products_moved_to_hold > 0) {
                    toast(t('billing.schedule.productsMovedToHold', '{{count}} linked product(s) moved to On hold', {
                      count: result.products_moved_to_hold,
                    }), { icon: '⚠️' });
                  }
                },
              )}
              className="rounded p-1 text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10"
              title={t('common:actions.delete', 'Delete')}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      </div>
    );
  };

  const confirmRecalculation = async () => {
    if (recalculating) return;
    setRecalculating(true);
    try {
      const result = await recalculateProjectTotalFromSchedule(config.config_id, allocation.delta);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('billing.schedule.totalRecalculated', 'Project total updated from the schedule'));
      setRecalculateOpen(false);
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setRecalculating(false);
    }
  };

  const allocationTone = allocation.delta === 0
    ? 'text-green-700 dark:text-green-400'
    : allocation.delta > 0
      ? 'text-amber-700 dark:text-amber-400'
      : 'text-red-600 dark:text-red-400';
  const allocationMessage = allocation.delta === 0
    ? t('billing.schedule.allocatedFull', '✓ Schedule allocates 100% of contract value')
    : allocation.delta > 0
      ? t('billing.schedule.allocatedUnder', 'Under-allocated by {{amount}} ({{pct}}%)', {
        amount: money(allocation.delta, currency ?? undefined),
        pct: allocation.pct.toFixed(0),
      })
      : t('billing.schedule.allocatedOver', 'Over-allocated by {{amount}}', {
        amount: money(-allocation.delta, currency ?? undefined),
      });

  return (
    <div className="overflow-hidden rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
      <table className="w-full border-collapse">
        <thead>
          <tr className="bg-[rgb(var(--color-border-100))] text-left text-[11px] font-semibold uppercase tracking-wide text-[rgb(var(--color-text-500))]">
            <th className="px-3.5 py-list-row" style={{ width: '34%' }}>{t('billing.schedule.milestone', 'Milestone')}</th>
            <th className="px-3.5 py-list-row">{t('billing.schedule.trigger', 'Trigger')}</th>
            <th className="px-3.5 py-list-row text-right">%</th>
            <th className="px-3.5 py-list-row text-right">{t('billing.schedule.amount', 'Amount')}</th>
            <th className="px-3.5 py-list-row">{t('billing.schedule.status', 'Status')}</th>
            <th className="px-3.5 py-list-row">{t('billing.schedule.invoice', 'Invoice')}</th>
            <th className="px-3.5 py-list-row" />
          </tr>
        </thead>
        <tbody>
          {entries.length === 0 ? (
            <tr>
              <td colSpan={7} className="px-3.5 py-list-row text-center text-sm text-[rgb(var(--color-text-500))]">
                {t('billing.schedule.empty', 'No milestones or deposits yet.')}
              </td>
            </tr>
          ) : (
            entries.map((entry) => {
              const isDeposit = entry.entry_type === 'deposit';
              const highlighted = highlightEntryId === entry.schedule_entry_id;
              return (
                <tr
                  key={entry.schedule_entry_id}
                  id={`billing-schedule-row-${entry.schedule_entry_id}`}
                  className={`border-t border-[rgb(var(--color-border-100))] align-middle text-[13px] ${
                    highlighted ? 'bg-amber-50 dark:bg-amber-500/10' : entry.status === 'ready' ? 'bg-amber-50/40 dark:bg-amber-500/5' : ''
                  }`}
                >
                  <td className={`px-3.5 py-list-row ${isDeposit ? 'border-l-2 border-l-blue-400' : ''}`}>
                    <div className="flex items-center gap-toolbar">
                      <span className="font-semibold text-[rgb(var(--color-text-900))]">{entry.description}</span>
                      {isDeposit && (
                        <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-blue-700 dark:bg-blue-500/10 dark:text-blue-300">
                          {t('billing.schedule.deposit', 'Deposit')}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-[rgb(var(--color-text-500))]">{renderSubLine(entry)}</div>
                  </td>
                  <td className="px-3.5 py-list-row text-[rgb(var(--color-text-700))]">{renderTriggerCell(entry)}</td>
                  <td className="px-3.5 py-list-row text-right tabular-nums text-[rgb(var(--color-text-700))]">
                    {getEntryDisplayPercentage(entry, config.total_price) != null ? (
                      <span className="inline-flex items-center justify-end gap-1">
                        {Number(getEntryDisplayPercentage(entry, config.total_price)!.toFixed(2))}%
                        {entry.frozen_amount !== null && (
                          <Tooltip content={t('billing.schedule.amountLocked', 'Amount locked at approval')}>
                            <LockKeyhole
                              className="h-3 w-3 text-[rgb(var(--color-text-400))]"
                              aria-label={t('billing.schedule.amountLocked', 'Amount locked at approval')}
                            />
                          </Tooltip>
                        )}
                      </span>
                    ) : '—'}
                  </td>
                  <td className="px-3.5 py-list-row text-right font-semibold tabular-nums text-[rgb(var(--color-text-900))]">
                    {money(entry.computed_amount, currency ?? undefined)}
                  </td>
                  <td className="px-3.5 py-list-row">
                    <span className="inline-flex items-center gap-1.5">
                      <StatusChip status={entry.status} />
                      {isPhaseBillingOverdue(entry, today) && (
                        <Tooltip content={t(
                          'billing.schedule.phaseOverdue',
                          'Phase end date has passed — mark the phase complete to make this entry ready',
                        )}>
                          <AlertTriangle
                            className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400"
                            aria-label={t(
                              'billing.schedule.phaseOverdue',
                              'Phase end date has passed — mark the phase complete to make this entry ready',
                            )}
                          />
                        </Tooltip>
                      )}
                    </span>
                  </td>
                  <td className="px-3.5 py-list-row">
                    {entry.invoice_number && entry.invoice_id ? (
                      <button
                        id={`billing-invoice-link-${entry.schedule_entry_id}`}
                        type="button"
                        data-invoice-id={entry.invoice_id}
                        onClick={() => onOpenInvoice(entry.invoice_id!, entry.invoice_number!)}
                        className="font-identifier text-xs text-primary-600 hover:underline"
                      >
                        {entry.invoice_number}
                      </button>
                    ) : (
                      <span className="text-[rgb(var(--color-text-400))]">—</span>
                    )}
                  </td>
                  <td className="px-3.5 py-list-row">{renderActions(entry)}</td>
                </tr>
              );
            })
          )}
        </tbody>
        <tfoot>
          <tr className="border-t border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-100))] text-[12px]">
            <td colSpan={3} className={`px-3.5 py-list-row font-semibold ${allocationTone}`}>{allocationMessage}</td>
            <td className="px-3.5 py-list-row text-right font-semibold tabular-nums text-[rgb(var(--color-text-900))]">
              {money(allocation.total, currency ?? undefined)}
            </td>
            <td colSpan={3} className="px-3.5 py-list-row text-right">
              {canManage && allocation.delta > 0 && (
                <Button
                  id="billing-recalculate-project-total"
                  variant="outline"
                  size="xs"
                  onClick={() => setRecalculateOpen(true)}
                >
                  {t('billing.schedule.setProjectTotal', 'Set project total to {{amount}}', {
                    amount: money(allocation.sum, currency ?? undefined),
                  })}
                </Button>
              )}
              {canManage && (
                <CreateButton id="billing-add-entry" variant="ghost" size="xs" onClick={openAdd} label={t('billing.schedule.addEntry', 'Add milestone or deposit')} />
              )}
            </td>
          </tr>
        </tfoot>
      </table>

      {dialogOpen && (
        <ScheduleEntryDialog
          configId={config.config_id}
          currency={currency}
          phases={phases}
          entry={dialogEntry}
          onClose={() => setDialogOpen(false)}
          onSaved={() => { setDialogOpen(false); onChanged(); }}
        />
      )}

      {recalculateOpen && (
        <Dialog
          isOpen
          onClose={() => setRecalculateOpen(false)}
          id="billing-recalculate-project-total-dialog"
          title={t('billing.schedule.recalculateTitle', 'Recalculate project total')}
          footer={
            <FormActions
              id="billing-recalculate-project-total"
              cancelId="billing-recalculate-total-cancel"
              saveId="billing-recalculate-total-confirm"
              mode="create"
              saveLabel={t('billing.schedule.confirmSetProjectTotal', 'Set project total')}
              isSaving={recalculating}
              onCancel={() => setRecalculateOpen(false)}
              form="billing-recalculate-project-total-form"
            />
          }
        >
          <Form id="billing-recalculate-project-total-form" onSubmit={() => void confirmRecalculation()}>
            <dl className="grid grid-cols-2 gap-block text-sm">
              <dt className="text-[rgb(var(--color-text-500))]">{t('billing.schedule.currentProjectTotal', 'Current project total')}</dt>
              <dd className="text-right font-medium">{money(allocation.total, currency ?? undefined)}</dd>
              <dt className="text-[rgb(var(--color-text-500))]">{t('billing.schedule.currentScheduleSum', 'Current schedule sum')}</dt>
              <dd className="text-right font-medium">{money(allocation.sum, currency ?? undefined)}</dd>
              <dt className="text-[rgb(var(--color-text-500))]">{t('billing.schedule.resultingProjectTotal', 'Resulting project total')}</dt>
              <dd className="text-right font-semibold">{money(allocation.sum, currency ?? undefined)}</dd>
            </dl>
            <p className="rounded-md bg-amber-50 p-tile text-sm text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
              {t('billing.schedule.recalculateWarning', 'Editable percentage entries will become fixed-dollar entries so the displayed amounts do not move.')}
            </p>
          </Form>
        </Dialog>
      )}

      {holdTarget && (
        <Dialog
          isOpen
          onClose={() => setHoldTarget(null)}
          id="billing-hold-dialog"
          title={t('billing.schedule.holdTitle', 'Hold entry')}
          footer={
            <FormActions
              id="billing-hold"
              saveId="billing-hold-confirm"
              mode="create"
              saveLabel={t('billing.schedule.hold', 'Hold')}
              onCancel={() => setHoldTarget(null)}
              form="billing-hold-form"
            />
          }
        >
          <Form id="billing-hold-form" onSubmit={() => void submitHold()}>
            <FormField
              label={t('billing.schedule.holdReason', 'Reason')}
              required
              error={holdReason.trim() ? null : t('billing.schedule.holdReasonRequired', 'A hold reason is required')}
            >
              <Input
                id="billing-hold-reason"
                value={holdReason}
                onChange={(e) => setHoldReason(e.target.value)}
                placeholder={t('billing.schedule.holdReasonPlaceholder', 'Why is this entry being held?')}
              />
            </FormField>
          </Form>
        </Dialog>
      )}
    </div>
  );
}
