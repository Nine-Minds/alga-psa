'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { FormFieldBoundary } from '@alga-psa/ui/components/FormFieldContext';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useCallback } from 'react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import { Badge } from '@alga-psa/ui/components/Badge';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { LabelPrintDialog } from '@alga-psa/ui/components/labels/LabelPrintDialog';
import { ListPage, ListPageActions, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { usePageCreateShortcut, useDialogSubmitShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import type { ColumnDefinition, IStockTransfer, IStockLocation } from '@alga-psa/types';
import {
  listTransfers,
  getTransfer,
  dispatchTransfer,
  computeLoadList,
  receiveTransfer,
  cancelTransfer,
  listStockLocations,
  type LoadListResult,
  type LoadListRow,
} from '../actions';

interface LineInput {
  service_id: string;
  /** Undefined while the field is empty. */
  quantity: number | undefined;
}

interface FormState {
  from_location_id: string;
  to_location_id: string;
  lines: LineInput[];
}

const emptyForm = (): FormState => ({
  from_location_id: '',
  to_location_id: '',
  lines: [{ service_id: '', quantity: 1 }],
});

function formatDate(value?: string | Date | null): string {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

const STATUS_VARIANT: Record<string, 'secondary' | 'info' | 'warning' | 'success' | 'error'> = {
  dispatched: 'warning',
  received: 'success',
  cancelled: 'error',
};

type ReturnedActionError = ActionMessageError | ActionPermissionError;

function isReturnedActionError(value: unknown): value is ReturnedActionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export function TransfersManager({
  initialTransfers,
  initialLocations,
}: {
  initialTransfers: IStockTransfer[];
  initialLocations: IStockLocation[];
}) {
  const { t } = useTranslation('features/inventory');

  /** Humanize a snake_case enum for display. */
  const humanize = (s?: string | null): string =>
    s ? s.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : t('common.emptyValue', '—');

  // Localized display label per raw transfer status (STATUS_VARIANT and the action guards
  // still key off the raw value). Unknown values fall back to humanize() so nothing regresses.
  const TRANSFER_STATUS_LABELS: Record<string, string> = {
    dispatched: t('transfers.status.dispatched', 'Dispatched'),
    received: t('transfers.status.received', 'Received'),
    cancelled: t('transfers.status.cancelled', 'Cancelled'),
  };
  const statusLabel = (v?: string | null): string => (v && TRANSFER_STATUS_LABELS[v]) || humanize(v);

  const [transfers, setTransfers] = useState<IStockTransfer[]>(initialTransfers || []);
  const [locations, setLocations] = useState<IStockLocation[]>(initialLocations || []);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<FormState>(emptyForm());
  const [saving, setSaving] = useState(false);
  // Product labels for what is on a transfer: the optional "For" line names the destination location.
  const [labelTransfer, setLabelTransfer] = useState<{
    transferId: string;
    quantities: Record<string, number>;
    names: Record<string, string>;
  } | null>(null);
  const [cancelTarget, setCancelTarget] = useState<IStockTransfer | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [loadListOpen, setLoadListOpen] = useState(false);
  const [loadListTo, setLoadListTo] = useState('');
  const [loadListFrom, setLoadListFrom] = useState('');
  const [loadListResult, setLoadListResult] = useState<LoadListResult | null>(null);
  const [loadListOpening, setLoadListOpening] = useState(false);
  const [loadListComputing, setLoadListComputing] = useState(false);
  const [loadListDispatching, setLoadListDispatching] = useState(false);

  const locationName = useCallback(
    (id: string) => locations.find((l) => l.location_id === id)?.name || id,
    [locations],
  );

  const reload = useCallback(async () => {
    try {
      const result = await listTransfers({});
      if (isReturnedActionError(result)) {
        setTransfers([]);
        toast.error(getErrorMessage(result));
        return;
      }
      setTransfers(result);
    } catch (e) {
      console.error(e);
      toast.error(t('transfers.loadFailed', 'Failed to load transfers'));
    }
  }, [t]);

  const openCreate = async () => {
    setForm(emptyForm());
    setDialogOpen(true);
    try {
      const result = await listStockLocations({ includeInactive: false });
      if (isReturnedActionError(result)) {
        setLocations([]);
        toast.error(getErrorMessage(result));
        return;
      }
      setLocations(result);
    } catch (e) {
      console.error(e);
      toast.error(t('transfers.loadLocationsFailed', 'Failed to load locations'));
    }
  };
  usePageCreateShortcut(() => { void openCreate(); });

  const resetLoadList = () => {
    setLoadListTo('');
    setLoadListFrom('');
    setLoadListResult(null);
    setLoadListComputing(false);
    setLoadListDispatching(false);
  };

  const openLoadList = async () => {
    resetLoadList();
    setLoadListOpening(true);
    setLoadListOpen(true);
    try {
      const result = await listStockLocations({ includeInactive: false });
      if (isReturnedActionError(result)) {
        setLocations([]);
        toast.error(getErrorMessage(result));
        return;
      }
      setLocations(result);
    } catch (e) {
      console.error(e);
      toast.error(t('transfers.loadLocationsFailed', 'Failed to load locations'));
    } finally {
      setLoadListOpening(false);
    }
  };

  const setLine = (idx: number, patch: Partial<LineInput>) => {
    setForm((f) => ({
      ...f,
      lines: f.lines.map((l, i) => (i === idx ? { ...l, ...patch } : l)),
    }));
  };

  const addLine = () => setForm((f) => ({ ...f, lines: [...f.lines, { service_id: '', quantity: 1 }] }));

  const removeLine = (idx: number) =>
    setForm((f) => ({ ...f, lines: f.lines.filter((_, i) => i !== idx) }));

  const clampLoadQty = (row: LoadListRow, value: number) => {
    const qty = Number.isFinite(value) ? Math.floor(value) : 0;
    return Math.max(0, Math.min(qty, Math.max(0, row.source_available)));
  };

  const setLoadListQty = (serviceId: string, value: number) => {
    setLoadListResult((result) =>
      result
        ? {
            ...result,
            rows: result.rows.map((row) =>
              row.service_id === serviceId && !row.is_serialized
                ? { ...row, load_qty: clampLoadQty(row, value) }
                : row,
            ),
          }
        : result,
    );
  };

  const computeVanLoadList = async () => {
    setLoadListComputing(true);
    try {
      const result = await computeLoadList(loadListTo, loadListFrom);
      if (isReturnedActionError(result)) {
        setLoadListResult(null);
        toast.error(getErrorMessage(result));
        return;
      }
      setLoadListResult(result);
    } catch (e: any) {
      toast.error(e?.message || t('transfers.computeFailed', 'Failed to compute load list'));
    } finally {
      setLoadListComputing(false);
    }
  };

  const buildLoadListLines = () => {
    if (!loadListResult) return [];
    return loadListResult.rows.flatMap((row) => {
      const qty = Math.floor(Number(row.load_qty) || 0);
      if (qty <= 0) return [];
      if (row.is_serialized) {
        return row.units.slice(0, qty).map((unit) => ({
          service_id: row.service_id,
          quantity: 1,
          unit_id: unit.unit_id,
        }));
      }
      return [{ service_id: row.service_id, quantity: qty }];
    });
  };

  const dispatchLoadList = async () => {
    if (!loadListResult || loadListComputing || loadListDispatching) return;
    const lines = buildLoadListLines();
    if (!lines.length) return;

    setLoadListDispatching(true);
    try {
      const transfer = await dispatchTransfer({
        from_location_id: loadListResult.from_location_id,
        to_location_id: loadListResult.to_location_id,
        notes: t('transfers.vanLoadListReplenishment', 'Van load list replenishment'),
        lines,
      });
      if (isReturnedActionError(transfer)) {
        toast.error(getErrorMessage(transfer));
        return;
      }
      const lineCount = transfer.lines?.length ?? lines.length;
      toast.success(
        lineCount === 1
          ? t('transfers.loadDispatchedOne', 'Load dispatched ({{n}} line)', { n: lineCount })
          : t('transfers.loadDispatchedMany', 'Load dispatched ({{n}} lines)', { n: lineCount }),
      );
      setLoadListOpen(false);
      await reload();
    } catch (e: any) {
      toast.error(e?.message || t('transfers.dispatchFailed', 'Dispatch failed'));
    } finally {
      setLoadListDispatching(false);
    }
  };

  const save = async () => {
    if (saving) return;
    const lines = form.lines
      .filter((l) => l.service_id.trim())
      .map((l) => ({ service_id: l.service_id.trim(), quantity: l.quantity ?? 0 }));
    setSaving(true);
    try {
      const result = await dispatchTransfer({
        from_location_id: form.from_location_id,
        to_location_id: form.to_location_id,
        lines,
      });
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('transfers.dispatched', 'Transfer dispatched'));
      setDialogOpen(false);
      await reload();
    } catch (e: any) {
      toast.error(e?.message || t('transfers.dispatchFailed', 'Dispatch failed'));
    } finally {
      setSaving(false);
    }
  };
  useDialogSubmitShortcut(
    () => document.querySelector<HTMLFormElement>('#transfers-manager-form')?.requestSubmit(),
    { active: dialogOpen, enabled: dialogOpen && !saving },
  );

  const receive = async (rec: IStockTransfer) => {
    try {
      const result = await receiveTransfer(rec.transfer_id);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        await reload();
        return;
      }
      toast.success(t('transfers.received', 'Transfer received'));
      await reload();
    } catch (e: any) {
      toast.error(e?.message || t('transfers.receiveFailed', 'Receive failed'));
    }
  };

  const confirmCancel = async () => {
    if (!cancelTarget) return;
    setCancelling(true);
    try {
      const result = await cancelTransfer(cancelTarget.transfer_id);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        await reload();
        return;
      }
      toast.success(t('transfers.cancelled', 'Transfer cancelled'));
      setCancelTarget(null);
      await reload();
    } catch (e: any) {
      toast.error(e?.message || t('transfers.cancelFailed', 'Cancel failed'));
    } finally {
      setCancelling(false);
    }
  };

  // The list rows carry no lines, so the products on a transfer are loaded when labels are asked for.
  const openTransferLabels = useCallback(
    async (transfer: IStockTransfer) => {
      const full = await getTransfer(transfer.transfer_id);
      if (isActionMessageError(full) || isActionPermissionError(full)) {
        toast.error(getErrorMessage(full));
        return;
      }
      const quantities: Record<string, number> = {};
      // The quantity list names the product, never the raw service_id the transfer line carries.
      const names: Record<string, string> = {};
      for (const line of full?.lines ?? []) {
        quantities[line.service_id] = (quantities[line.service_id] ?? 0) + Math.max(1, Number(line.quantity) || 1);
        names[line.service_id] = line.service_name?.trim() || t('stock.unnamedProduct', 'Unnamed product');
      }
      if (Object.keys(quantities).length === 0) {
        toast.error(t('transfers.labels.noLines', 'This transfer has no lines to label.'));
        return;
      }
      setLabelTransfer({ transferId: transfer.transfer_id, quantities, names });
    },
    [t],
  );

  const locationOptions = locations.map((l) => ({ value: l.location_id, label: l.name }));

  const columns: ColumnDefinition<IStockTransfer>[] = [
    { title: t('transfers.columns.from', 'From'), dataIndex: 'from_location_id', kind: 'text', render: (v: any) => locationName(v) },
    { title: t('transfers.columns.to', 'To'), dataIndex: 'to_location_id', kind: 'text', keep: 1, render: (v: any) => locationName(v) },
    {
      title: t('common.status', 'Status'),
      dataIndex: 'status',
      kind: 'status',
      keep: 2,
      render: (v: any) => (
        <Badge variant={STATUS_VARIANT[v] ?? 'secondary'} size="sm">
          {statusLabel(v)}
        </Badge>
      ),
    },
    { title: t('transfers.columns.dispatched', 'Dispatched'), dataIndex: 'dispatched_at', kind: 'date', keep: 3, render: (v: any) => formatDate(v) },
    { title: t('transfers.columns.received', 'Received'), dataIndex: 'received_at', kind: 'date', keep: 4, render: (v: any) => formatDate(v) },
    {
      title: t('common.actions', 'Actions'),
      dataIndex: 'transfer_id',
      kind: 'actions',
      keep: 'always',
      // Row buttons cannot end in "…": wide enough for them in every language.
      minWidth: '420px',
      render: (_: any, rec: IStockTransfer) => (
        <div className="flex gap-toolbar">
          <Button
            id={`print-transfer-labels-${rec.transfer_id}`}
            variant="ghost"
            size="sm"
            onClick={() => { void openTransferLabels(rec); }}
          >
            {t('transfers.printLabels', 'Print labels')}
          </Button>
          {rec.status === 'dispatched' && (
            <Button
              id={`receive-transfer-${rec.transfer_id}`}
              variant="outline"
              size="sm"
              onClick={() => receive(rec)}
            >
              {t('transfers.receive', 'Receive')}
            </Button>
          )}
          {rec.status === 'dispatched' && (
            <Button
              id={`cancel-transfer-${rec.transfer_id}`}
              variant="ghost"
              size="sm"
              onClick={() => setCancelTarget(rec)}
            >
              {t('common.cancel', 'Cancel')}
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <ListPage edge="shell" id="transfers-page">
      <ListPageHeading
        title={t('transfers.title', 'Transfers')}
        actions={
          <ListPageActions
            id="transfers"
            secondary={[{
              id: 'transfers-load-list-button',
              label: t('transfers.loadList', 'Load list'),
              onSelect: openLoadList,
              disabled: loadListOpening,
            }]}
            primary={
              <Button id="transfers-add-button" onClick={openCreate}>
                {t('transfers.dispatchTransfer', 'Dispatch transfer')}
              </Button>
            }
          />
        }
      />

      <DataTable id="transfers-table" data={transfers} columns={columns} />

      {/* The "For" line is off in every shipped template; a tenant template that shows it gets
          "For {destination}" from the transfer. */}
      {labelTransfer !== null && (
        <LabelPrintDialog
          isOpen
          onClose={() => setLabelTransfer(null)}
          labelClass="product-identity"
          ids={Object.keys(labelTransfer.quantities)}
          defaultQuantities={labelTransfer.quantities}
          recordLabels={labelTransfer.names}
          productContext={{ transferId: labelTransfer.transferId }}
          idPrefix="transfer-label-print"
        />
      )}

      <Dialog
        isOpen={dialogOpen}
        onClose={() => setDialogOpen(false)}
        title={t('transfers.dispatchTransfer', 'Dispatch transfer')}
        id="transfer-dialog"
        footer={
          <FormActions
            id="transfers-manager"
            form="transfers-manager-form"
            mode="create"
            cancelId="transfer-cancel"
            saveId="transfer-save"
            saveLabel={saving ? t('transfers.dispatching', 'Dispatching…') : t('transfers.dispatch', 'Dispatch')}
            onCancel={() => setDialogOpen(false)}
            isSaving={saving}
          />
        }
      >
        <Form id="transfers-manager-form" onSubmit={save}>
          <FormField label={t('transfers.fromLocation', 'From location')} required error={String((form.from_location_id) ?? '').trim() ? null : t('common:form.missing.enterValue')}>
            <CustomSelect
            id="transfer-from-location"
            placeholder={t('transfers.selectLocation', 'Select a location…')}
            value={form.from_location_id}
            onValueChange={(value) => setForm({ ...form, from_location_id: value })}
            options={locationOptions}
          />
          </FormField>
          <FormField
            label={t('transfers.toLocation', 'To location')}
            required
            error={!form.to_location_id.trim()
              ? t('common:form.missing.enterValue')
              : form.from_location_id === form.to_location_id
                ? t('transfers.locationsMustDiffer', 'Source and destination must differ')
                : null}
          >
            <CustomSelect
            id="transfer-to-location"
            placeholder={t('transfers.selectLocation', 'Select a location…')}
            value={form.to_location_id}
            onValueChange={(value) => setForm({ ...form, to_location_id: value })}
            options={locationOptions}
          />
          </FormField>

          <FormField
            label={t('transfers.linesLabel', 'Lines')}
            required
            error={form.lines.some(line => line.service_id.trim())
              ? null
              : t('transfers.lineRequired', 'At least one line with a service is required')}
          >
            <div className="space-y-field">
              {form.lines.map((line, idx) => (
                <div key={idx} className="flex items-end gap-field">
                  <div className="flex-1">
                    <FormField label={t('transfers.serviceId', 'Service ID')}>
                      <Input
                      id={`transfer-line-service-${idx}`}
                      value={line.service_id}
                      onChange={(e) => setLine(idx, { service_id: e.target.value })}
                    />
                    </FormField>
                  </div>
                  <div className="w-28">
                    <FormField label={t('common.quantity', 'Quantity')}>
                      <NumericInput
                      id={`transfer-line-quantity-${idx}`}
                      maxDecimals={0}
                      min={1}
                      value={line.quantity}
                      onChange={(quantity) => setLine(idx, { quantity })}
                    />
                    </FormField>
                  </div>
                  <Button
                    id={`transfer-line-remove-${idx}`}
                    variant="ghost"
                    size="sm"
                    onClick={() => removeLine(idx)}
                    disabled={form.lines.length <= 1}
                  >
                    {t('common.remove', 'Remove')}
                  </Button>
                </div>
              ))}
              <CreateButton id="transfer-add-line" variant="outline" size="sm" onClick={addLine} label={t('transfers.addLine', 'Add line')} />
            </div>
          </FormField>
        </Form>
      </Dialog>

      <Dialog
        isOpen={loadListOpen}
        onClose={() => setLoadListOpen(false)}
        title={t('transfers.vanLoadList', 'Van load list')}
        id="load-list-dialog"
        footer={
          <FormActions
            id="transfers-manager-2"
            form="transfers-manager-2-form"
            mode="create"
            cancelId="load-list-cancel"
            saveId="load-list-dispatch"
            saveLabel={loadListDispatching ? t('transfers.dispatchingLoad', 'Dispatching...') : t('transfers.dispatchLoad', 'Dispatch load')}
            onCancel={() => setLoadListOpen(false)}
            isSaving={loadListDispatching}
            saveDisabled={loadListComputing || !loadListResult?.rows.length}
          />
        }
      >
        <Form id="transfers-manager-2-form" onSubmit={() => void (dispatchLoadList)()}>
          <FormRow>
            <FormField label={t('transfers.loadDestination', 'Load (destination)')}>
              <CustomSelect
              id="load-list-to"
              placeholder={t('transfers.selectDestination', 'Select destination...')}
              value={loadListTo}
              onValueChange={(value) => {
                setLoadListTo(value);
                setLoadListResult(null);
              }}
              options={locationOptions}
            />
            </FormField>
            <FormField label={t('transfers.fromSource', 'From (source shelf)')}>
              <CustomSelect
              id="load-list-from"
              placeholder={t('transfers.selectSource', 'Select source...')}
              value={loadListFrom}
              onValueChange={(value) => {
                setLoadListFrom(value);
                setLoadListResult(null);
              }}
              options={locationOptions}
            />
            </FormField>
          </FormRow>

          <div className="flex justify-end">
            <Button
              id="load-list-compute"
              variant="outline"
              onClick={computeVanLoadList}
              disabled={loadListComputing || loadListDispatching}
            >
              {loadListComputing ? t('transfers.computing', 'Computing...') : t('transfers.compute', 'Compute')}
            </Button>
          </div>

          {loadListResult && (
            <div className="space-y-head">
              {loadListResult.rows.length === 0 ? (
                <p id="load-list-empty" className="text-sm text-gray-500">
                  {t('transfers.noLowStock', 'No low-stock lines found for this destination.')}
                </p>
              ) : (
                <FormField
                  label={t('transfers.columns.loadQty', 'Load qty')}
                  required
                  error={buildLoadListLines().length ? null : t('transfers.loadQtyRequired', 'At least one load quantity is required')}
                >
                  <FormFieldBoundary>
                    <div className="overflow-x-auto rounded border" id="load-list-results">
                      <table className="min-w-full divide-y divide-gray-200 text-sm">
                        <thead className="bg-gray-50">
                          <tr>
                            <th className="px-3 py-list-row text-left font-medium text-gray-600">{t('transfers.columns.product', 'Product')}</th>
                            <th className="px-3 py-list-row text-right font-medium text-gray-600">{t('transfers.columns.needed', 'Needed')}</th>
                            <th className="px-3 py-list-row text-right font-medium text-gray-600">{t('transfers.columns.atSource', 'At source')}</th>
                            <th className="px-3 py-list-row text-right font-medium text-gray-600">{t('transfers.columns.loadQty', 'Load qty')}</th>
                            <th className="px-3 py-list-row text-left font-medium text-gray-600">{t('transfers.columns.serials', 'Serials')}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100 bg-white">
                          {loadListResult.rows.map((row) => (
                            <tr key={row.service_id}>
                              <td className="px-3 py-list-row align-top">
                                <div className="font-medium text-gray-900">{row.service_name || row.service_id}</div>
                                {row.sku && <div className="text-xs text-gray-500">{row.sku}</div>}
                              </td>
                              <td className="px-3 py-list-row text-right align-top">{row.needed}</td>
                              <td className="px-3 py-list-row text-right align-top">
                                <div>{row.source_available}</div>
                                {row.short_at_source > 0 && (
                                  <div className="text-xs text-amber-700">{t('transfers.shortAtSource', 'short {{n}} at source', { n: row.short_at_source })}</div>
                                )}
                              </td>
                              <td className="px-3 py-list-row text-right align-top">
                                {row.is_serialized ? (
                                  <div>
                                    <div>{row.load_qty}</div>
                                    {row.load_qty > 0 && <div className="text-xs text-gray-500">{t('transfers.fifoPicked', 'FIFO picked')}</div>}
                                  </div>
                                ) : (
                                  <NumericInput
                                    id={`load-list-qty-${row.service_id}`}
                                    className="ml-auto w-24 text-right"
                                    maxDecimals={0}
                                    min={0}
                                    max={Math.max(0, row.source_available)}
                                    value={row.load_qty}
                                    onChange={(value) => setLoadListQty(row.service_id, value ?? 0)}
                                  />
                                )}
                              </td>
                              <td className="px-3 py-list-row align-top">
                                {row.is_serialized ? (
                                  row.units.length > 0 ? (
                                    <div className="space-y-fact">
                                      {row.units.map((unit) => (
                                        <div key={unit.unit_id} className="font-identifier text-xs text-gray-700">
                                          {unit.serial_number}
                                        </div>
                                      ))}
                                    </div>
                                  ) : (
                                    <span className="text-xs text-gray-500">{t('transfers.noSerials', 'No serials')}</span>
                                  )
                                ) : (
                                  <span className="text-xs text-gray-500">{t('transfers.dash', '-')}</span>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </FormFieldBoundary>
                </FormField>
              )}
            </div>
          )}

        </Form>
      </Dialog>

      <ConfirmationDialog
        id="cancel-transfer-dialog"
        isOpen={cancelTarget !== null}
        onClose={() => setCancelTarget(null)}
        onConfirm={confirmCancel}
        isConfirming={cancelling}
        title={t('transfers.cancelTitle', 'Cancel transfer')}
        message={t('transfers.cancelConfirm', 'Are you sure you want to cancel this transfer? This cannot be undone.')}
        confirmLabel={t('transfers.cancelTitle', 'Cancel transfer')}
        cancelLabel={t('transfers.keepTransfer', 'Keep transfer')}
      />
    </ListPage>
  );
}
