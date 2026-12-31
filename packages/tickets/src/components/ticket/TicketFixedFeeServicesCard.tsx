'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Minus, Plus, Receipt, Trash2, Pencil } from 'lucide-react';
import type { ITicketFixedFeeService } from '@alga-psa/types';
import { ContentCard } from '@alga-psa/ui/components';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import AsyncSearchableSelect from '@alga-psa/ui/components/AsyncSearchableSelect';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { useTicketDataSource, useTicketScreenReadOnly } from './TicketDataSourceContext';
import TicketChargeEditDialog from './TicketChargeEditDialog';
import TicketChargeTable from './TicketChargeTable';
import TicketCatalogCategoryFilter from './TicketCatalogCategoryFilter';
import type { TicketFixedFeeServicePrice } from '../../actions/ticketFixedFeeActions';

const isActionError = (value: unknown) => isActionMessageError(value) || isActionPermissionError(value);

export default function TicketFixedFeeServicesCard({
  id = 'ticket-fixed-fee-services',
  ticketId,
}: { id?: string; ticketId: string }) {
  const { t } = useTranslation('features/tickets');
  const { money, currencyCode } = useCurrencyFormat();
  const readOnly = useTicketScreenReadOnly();
  const { fixedFees } = useTicketDataSource();
  const [entries, setEntries] = useState<ITicketFixedFeeService[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [serviceId, setServiceId] = useState('');
  const [serviceLabel, setServiceLabel] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [prices, setPrices] = useState<TicketFixedFeeServicePrice[]>([]);
  const [currency, setCurrency] = useState('');
  const [quantity, setQuantity] = useState<number | undefined>(1);
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [deleteEntry, setDeleteEntry] = useState<ITicketFixedFeeService | null>(null);
  const [editingEntry, setEditingEntry] = useState<ITicketFixedFeeService | null>(null);
  const priceRequest = useRef(0);
  const activeTicket = useRef(ticketId);
  activeTicket.current = ticketId;
  const price = prices.find((row) => row.currency_code === currency);
  const validQuantity = quantity !== undefined && quantity >= 1 && quantity <= 2147483647;

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const result = await fixedFees.listTicketFixedFeeServices(ticketId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        throw result;
      }
      if (activeTicket.current === ticketId) setEntries(result);
    } catch (cause) {
      handleError(cause, t('fixedFeeServices.errors.load'));
      if (activeTicket.current === ticketId) setError(t('fixedFeeServices.errors.load'));
    } finally {
      if (activeTicket.current === ticketId) setLoading(false);
    }
  }, [fixedFees, ticketId, t]);

  useEffect(() => {
    setEntries([]);
    setShowForm(false);
    setEditingEntry(null);
    setDeleteEntry(null);
    setServiceId('');
    setServiceLabel('');
    setCategoryId('');
    setPrices([]);
    setCurrency('');
    setQuantity(1);
    setDescription('');
    setSaving(false);
    setError(null);
    priceRequest.current += 1;
    void reload();
    return () => { priceRequest.current += 1; };
  }, [reload]);

  // Quick invoice bills entries outside this card; reload when it reports a change.
  useEffect(() => {
    const onChargesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ ticketId?: string }>).detail;
      if (!detail?.ticketId || detail.ticketId === ticketId) void reload();
    };
    window.addEventListener('alga:ticket-charges-changed', onChargesChanged);
    return () => window.removeEventListener('alga:ticket-charges-changed', onChargesChanged);
  }, [reload, ticketId]);

  const loadOptions = useCallback(async ({ search, page, limit }: { search: string; page: number; limit: number }) => {
    const result = await fixedFees.searchTicketFixedFeeServiceCatalog({
      search, page, limit, ...(categoryId ? { category_id: categoryId } : {}),
    });
    if (isActionError(result)) throw result;
    return {
      options: result.items.map((service) => ({ value: service.service_id, label: service.service_name })),
      total: result.totalCount,
    };
  }, [fixedFees, categoryId]);

  const loadCategories = useCallback(async () => {
    const result = await fixedFees.getTicketFixedFeeCatalogCategories();
    if (isActionError(result)) throw result;
    return result;
  }, [fixedFees]);

  const selectService = async (value: string, label?: string) => {
    const request = ++priceRequest.current;
    setServiceId(value);
    setServiceLabel(label ?? '');
    setPrices([]);
    setCurrency('');
    setError(null);
    if (!value) return;
    try {
      const result = await fixedFees.getTicketFixedFeeServicePrices(value);
      if (request !== priceRequest.current) return;
      if (isActionError(result)) throw result;
      setPrices(result);
      setCurrency(result.find((row) => row.currency_code === currencyCode)?.currency_code ?? result[0]?.currency_code ?? '');
      if (result.length === 0) setError(t('fixedFeeServices.errors.priceInvalid'));
    } catch (cause) {
      if (request !== priceRequest.current) return;
      handleError(cause, t('fixedFeeServices.errors.prices'));
      setError(t('fixedFeeServices.errors.prices'));
    }
  };

  const reset = () => {
    priceRequest.current += 1;
    setShowForm(false);
    setServiceId('');
    setServiceLabel('');
    setPrices([]);
    setCurrency('');
    setQuantity(1);
    setDescription('');
    setError(null);
  };

  const save = async () => {
    if (readOnly || saving || !price || !validQuantity) return;
    setSaving(true);
    setError(null);
    try {
      const result = await fixedFees.addTicketFixedFeeService({
        ticket_id: ticketId, service_id: serviceId, quantity,
        currency_code: currency, description,
      });
      if (activeTicket.current !== ticketId) return;
      if (isActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      reset();
      await reload();
    } catch (cause) {
      handleError(cause, t('fixedFeeServices.errors.add'));
      if (activeTicket.current === ticketId) setError(t('fixedFeeServices.errors.add'));
    } finally {
      if (activeTicket.current === ticketId) setSaving(false);
    }
  };

  const remove = async () => {
    if (!deleteEntry || readOnly || saving) return;
    setSaving(true);
    try {
      const result = await fixedFees.deleteTicketFixedFeeService(deleteEntry.entry_id);
      if (activeTicket.current !== ticketId) return;
      if (isActionError(result)) {
        handleError(result, t('fixedFeeServices.errors.remove'));
        return;
      }
      setDeleteEntry(null);
      await reload();
    } catch (cause) {
      handleError(cause, t('fixedFeeServices.errors.remove'));
    } finally {
      if (activeTicket.current === ticketId) setSaving(false);
    }
  };

  return (
    <ContentCard id={id} collapsible title={t('fixedFeeServices.title')} headerIcon={<Receipt className="h-4 w-4" />}
      count={entries.length} defaultExpanded={entries.length > 0}
      addButton={readOnly || showForm ? undefined : { id: `${id}-add-button`, label: t('fixedFeeServices.add'), onClick: () => setShowForm(true) }}>
      {showForm && !readOnly && (
        <div className="mb-field space-y-field rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile">
          <div className="space-y-label">
            <Label htmlFor={`${id}-service-select-trigger`}>{t('fixedFeeServices.service')}</Label>
            <AsyncSearchableSelect id={`${id}-service-select`} value={serviceId} selectedLabel={serviceLabel || undefined}
              triggerId={`${id}-service-select-trigger`}
              onChange={(value, option) => void selectService(value, option?.label)}
              loadOptions={loadOptions} placeholder={t('fixedFeeServices.selectService')} dropdownMode="overlay" disabled={saving}
              headerContent={loadCategories && <TicketCatalogCategoryFilter
                id={`${id}-category-filter`} value={categoryId} onChange={setCategoryId}
                loadCategories={loadCategories} />} />
          </div>
          <div className="space-y-label">
            <Label htmlFor={`${id}-currency-select`}>{t('fixedFeeServices.currency')}</Label>
            <CustomSelect id={`${id}-currency-select`} value={currency} onValueChange={setCurrency}
              options={prices.map((row) => ({ value: row.currency_code, label: `${row.currency_code} - ${money(Number(row.rate), row.currency_code)}` }))}
              disabled={saving || prices.length === 0} />
          </div>
          <div className="space-y-label">
            <Label htmlFor={`${id}-quantity-input`}>{t('fixedFeeServices.quantity')}</Label>
            <div className="flex items-center gap-toolbar">
              <Button id={`${id}-decrease-button`} variant="outline" className="h-control w-control shrink-0 p-0" aria-label={t('fixedFeeServices.decreaseQuantity')}
                disabled={saving || !validQuantity || quantity <= 1} onClick={() => setQuantity((quantity ?? 1) - 1)}><Minus className="h-4 w-4" /></Button>
              <NumericInput id={`${id}-quantity-input`} className="min-w-0" maxDecimals={0} min={1} max={2147483647} value={quantity}
                disabled={saving} onChange={setQuantity} />
              <Button id={`${id}-increase-button`} variant="outline" className="h-control w-control shrink-0 p-0" aria-label={t('fixedFeeServices.increaseQuantity')}
                disabled={saving || !validQuantity || quantity >= 2147483647} onClick={() => setQuantity((quantity ?? 0) + 1)}><Plus className="h-4 w-4" /></Button>
            </div>
          </div>
          <div className="space-y-label">
            <Label>{t('fixedFeeServices.total')}</Label>
            <div className="flex h-control items-center rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-3 text-sm text-[rgb(var(--color-text-700))]">
              {price && validQuantity ? money(Number(price.rate) * quantity, currency) : '-'}
            </div>
          </div>
          <div className="space-y-label">
            <Label htmlFor={`${id}-description-input`}>{t('fixedFeeServices.description')}</Label>
            <Input id={`${id}-description-input`} value={description} maxLength={2000}
              disabled={saving} onChange={(event) => setDescription(event.target.value)} />
          </div>
          <div className="flex justify-end gap-toolbar">
            <Button id={`${id}-cancel-button`} size="sm" variant="outline" disabled={saving} onClick={reset}>{t('actions.cancel')}</Button>
            <Button id={`${id}-save-button`} size="sm" disabled={saving || !serviceId || !price || !validQuantity} onClick={() => void save()}>{t('fixedFeeServices.add')}</Button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="rounded border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] p-2 text-sm text-[rgb(var(--badge-error-text))]">{error}</p>}
      {loading ? <p role="status" className="animate-pulse rounded bg-[rgb(var(--color-border-100))] py-empty text-center text-sm">{t('fixedFeeServices.loading')}</p> : entries.length === 0 ? (
        <p className="py-empty text-center text-sm text-[rgb(var(--color-text-500))]">{t('fixedFeeServices.empty')}</p>
      ) : (
        <TicketChargeTable itemLabel={t('fixedFeeServices.service')} money={money}
          rows={entries.map((entry) => ({
            id: entry.entry_id, name: entry.service_name || t('fixedFeeServices.service'), description: entry.description,
            quantity: entry.quantity, rate: Number(entry.rate), currency: entry.currency_code, billed: entry.is_billed,
            actions: !readOnly && !entry.is_billed ? <>
                <Button {...withDataAutomationId({ id: `ticket-fixed-fee-${entry.entry_id}-edit-button` })}
                  variant="ghost" size="sm" className="h-control w-control shrink-0 p-0" disabled={saving}
                  aria-label={t('chargeEdit.edit')} data-entry-id={entry.entry_id}
                  onClick={() => setEditingEntry(entry)}><Pencil className="h-4 w-4" /></Button>
                <Button {...withDataAutomationId({ id: `ticket-fixed-fee-${entry.entry_id}-remove-button` })}
                  variant="ghost" size="sm"
                  className="h-control w-control shrink-0 p-0 text-[rgb(var(--badge-error-text))] hover:bg-[rgb(var(--badge-error-bg))] hover:text-[rgb(var(--badge-error-text))]"
                  disabled={saving} data-entry-id={entry.entry_id} aria-label={t('fixedFeeServices.remove')}
                  onClick={() => setDeleteEntry(entry)}><Trash2 className="h-4 w-4" /></Button>
              </> : undefined,
          }))} />
      )}
      {editingEntry && !readOnly && (
        <TicketChargeEditDialog key={editingEntry.entry_id} id={`${id}-edit-dialog`}
          quantity={editingEntry.quantity} description={editingEntry.description} onClose={() => setEditingEntry(null)}
          onSave={async (input) => {
            const result = await fixedFees.updateTicketFixedFeeService(editingEntry.entry_id, input);
            if (!isActionError(result)) await reload();
            return result;
          }} />
      )}
      <ConfirmationDialog id={`${id}-remove-dialog`} isOpen={Boolean(deleteEntry)} onClose={() => setDeleteEntry(null)}
        onConfirm={remove} title={t('fixedFeeServices.remove')} message={t('fixedFeeServices.confirmRemove')}
        confirmLabel={t('fixedFeeServices.remove')} isConfirming={saving} />
    </ContentCard>
  );
}
