'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState, useEffect, useCallback } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { Badge } from '@alga-psa/ui/components/Badge';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { toMinorUnits } from '@alga-psa/core';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import type { IVendor, IVendorProduct } from '@alga-psa/types';
import { listVendorProducts, upsertVendorProduct, deleteVendorProduct, listInventoryProducts } from '../actions';

type OfferRow = IVendorProduct & { service_name: string | null; sku: string | null; vendor_name: string | null };

interface OfferForm {
  service_id: string;
  vendor_sku: string;
  unit_cost: string; // major units, converted to integer minor units on save
  cost_currency: string;
  lead_time_days: string;
  is_preferred: boolean;
}

const emptyOffer = (currencyCode: string): OfferForm => ({
  service_id: '',
  vendor_sku: '',
  unit_cost: '',
  cost_currency: currencyCode,
  lead_time_days: '',
  is_preferred: false,
});

/**
 * Per-vendor price list (F054): the distributor's part numbers and contract costs.
 * PO lines and reorder suggestions price from these rows; the preferred offer also
 * drives which vendor auto-suggested POs group under.
 */
export function VendorPriceList({
  vendor,
  onClose,
  defaultCurrencyCode = 'USD',
}: {
  vendor: IVendor | null;
  onClose: () => void;
  defaultCurrencyCode?: string;
}) {
  const { t } = useTranslation('features/inventory');
  const { money, fractionDigits } = useCurrencyFormat();
  const [offers, setOffers] = useState<OfferRow[]>([]);
  const [products, setProducts] = useState<Array<{ service_id: string; service_name: string | null; sku: string | null }>>([]);
  const [form, setForm] = useState<OfferForm>(emptyOffer(defaultCurrencyCode));
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!vendor) return;
    try {
      const result = await listVendorProducts({ vendor_id: vendor.vendor_id });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setOffers([]);
        toast.error(getErrorMessage(result));
        return;
      }
      setOffers(result);
    } catch (e: any) {
      toast.error(e?.message || t('vendorPriceList.loadError', "Couldn't load the price list."));
    }
  }, [vendor, t]);

  useEffect(() => {
    setForm(emptyOffer(defaultCurrencyCode));
    setOffers([]);
    load();
    if (vendor) {
      listInventoryProducts()
        .then((rows) => {
          if (isActionMessageError(rows) || isActionPermissionError(rows)) {
            setProducts([]);
            toast.error(getErrorMessage(rows));
            return;
          }
          setProducts(rows.map((r) => ({ service_id: r.service_id, service_name: r.service_name, sku: r.sku })));
        })
        .catch(() => setProducts([]));
    }
  }, [defaultCurrencyCode, vendor, load]);

  const dollars = form.unit_cost.trim() === '' ? null : Number(form.unit_cost);
  const invalidCost = dollars != null && (!Number.isFinite(dollars) || dollars < 0);
  const save = async () => {
    if (saving) return;
    if (!vendor) return;
    const leadDays = form.lead_time_days.trim() === '' ? null : Number(form.lead_time_days);
    setSaving(true);
    try {
      const result = await upsertVendorProduct({
        vendor_id: vendor.vendor_id,
        service_id: form.service_id,
        vendor_sku: form.vendor_sku.trim() || null,
        unit_cost: dollars == null ? null : toMinorUnits(dollars, undefined, form.cost_currency),
        cost_currency: form.cost_currency || defaultCurrencyCode,
        lead_time_days: leadDays,
        is_preferred: form.is_preferred,
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('vendorPriceList.offerSaved', 'Offer saved.'));
      setForm(emptyOffer(defaultCurrencyCode));
      await load();
    } catch (e: any) {
      toast.error(e?.message || t('vendorPriceList.saveError', "Couldn't save the offer."));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (offer: OfferRow) => {
    if (!vendor) return;
    try {
      const result = await deleteVendorProduct(vendor.vendor_id, offer.service_id);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('vendorPriceList.offerRemoved', 'Offer removed.'));
      await load();
    } catch (e: any) {
      toast.error(e?.message || t('vendorPriceList.removeError', "Couldn't remove the offer."));
    }
  };

  const startEdit = (offer: OfferRow) => {
    const currency = offer.cost_currency ?? defaultCurrencyCode;
    const digits = fractionDigits(currency);
    setForm({
      service_id: offer.service_id,
      vendor_sku: offer.vendor_sku ?? '',
      unit_cost: offer.unit_cost != null ? (Number(offer.unit_cost) / Math.pow(10, digits)).toFixed(digits) : '',
      cost_currency: currency,
      lead_time_days: offer.lead_time_days != null ? String(offer.lead_time_days) : '',
      is_preferred: Boolean(offer.is_preferred),
    });
  };

  return (
    <Dialog
      isOpen={vendor !== null}
      onClose={onClose}
      title={vendor ? t('vendorPriceList.dialogTitle', 'Price list — {{name}}', { name: vendor.vendor_name }) : t('vendorPriceList.title', 'Price list')}
      id="vendor-price-list-dialog"
      footer={
        <FormActions
          id="vendor-offer-actions"
          mode={offers.some((offer) => offer.service_id === form.service_id) ? 'edit' : 'create'}
          form="vendor-offer-form"
          saveId="vendor-offer-save"
          isSaving={saving}
          onCancel={onClose}
        />
      }
    >
      <div className="space-y-field">
        {offers.length === 0 ? (
          <p className="text-sm text-gray-500">{t('vendorPriceList.emptyState', "No offers yet — add the vendor's part numbers and contract costs below.")}</p>
        ) : (
          <table className="w-full text-sm" id="vendor-price-list-table">
            <thead>
              <tr className="text-left text-gray-500 border-b">
                <th className="py-list-row pr-2 font-medium">{t('vendorPriceList.columns.product', 'Product')}</th>
                <th className="py-list-row px-2 font-medium">{t('vendorPriceList.columns.vendorSku', 'Vendor SKU')}</th>
                <th className="py-list-row px-2 font-medium text-right">{t('vendorPriceList.columns.cost', 'Cost')}</th>
                <th className="py-list-row px-2 font-medium text-right">{t('vendorPriceList.columns.leadTime', 'Lead time')}</th>
                <th className="py-list-row px-2" />
                <th className="py-list-row pl-2" />
              </tr>
            </thead>
            <tbody>
              {offers.map((o) => (
                <tr key={o.service_id} className="border-b last:border-0">
                  <td className="py-list-row pr-2">
                    <span className="font-medium">{o.service_name || o.service_id}</span>
                    {o.sku && <span className="ml-2 text-xs text-gray-500">{o.sku}</span>}
                  </td>
                  <td className="py-list-row px-2 font-identifier text-xs">{o.vendor_sku || t('common.emptyValue', '—')}</td>
                  <td className="py-list-row px-2 text-right tabular-nums">
                    {o.unit_cost != null ? money(Number(o.unit_cost), o.cost_currency ?? defaultCurrencyCode) : t('common.emptyValue', '—')}
                  </td>
                  <td className="py-list-row px-2 text-right tabular-nums">
                    {o.lead_time_days != null ? t('vendorPriceList.leadTimeDays', '{{days}}d', { days: o.lead_time_days }) : t('common.emptyValue', '—')}
                  </td>
                  <td className="py-list-row px-2">
                    {o.is_preferred && (
                      <Badge variant="success" size="sm">
                        {t('vendorPriceList.preferred', 'Preferred')}
                      </Badge>
                    )}
                  </td>
                  <td className="py-list-row pl-2 text-right whitespace-nowrap space-x-toolbar">
                    <Button
                      id={`vendor-offer-edit-${o.service_id}`}
                      variant="ghost"
                      size="sm"
                      onClick={() => startEdit(o)}
                    >
                      {t('common.edit', 'Edit')}
                    </Button>
                    <Button
                      id={`vendor-offer-remove-${o.service_id}`}
                      variant="ghost"
                      size="sm"
                      onClick={() => remove(o)}
                    >
                      {t('common.remove', 'Remove')}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <Form id="vendor-offer-form" onSubmit={save}>
          <FormField
            label={t('vendorPriceList.fields.product', 'Product')}
            required
            error={form.service_id ? null : t('vendorPriceList.pickProduct', 'Pick a product.')}
          >
            <CustomSelect
              id="vendor-offer-product"
              placeholder={t('vendorPriceList.fields.productPlaceholder', 'Select a product…')}
              value={form.service_id}
              onValueChange={(value) => setForm({ ...form, service_id: value })}
              options={products.map((p) => ({
                value: p.service_id,
                label: `${p.service_name || t('vendorPriceList.unnamedProduct', 'Unnamed product')}${p.sku ? ` — ${p.sku}` : ''}`,
              }))}
            />
          </FormField>
          <FormRow>
            <FormField label={t('vendorPriceList.fields.vendorSku', 'Vendor SKU')}>
              <Input
                id="vendor-offer-sku"
                value={form.vendor_sku}
                onChange={(e) => setForm({ ...form, vendor_sku: e.target.value })}
              />
            </FormField>
            <FormField
              label={t('vendorPriceList.fields.cost', 'Cost')}
              error={invalidCost ? t('vendorPriceList.costNegative', "Cost can't be negative.") : null}
            >
              <CurrencyInput
                id="vendor-offer-cost"
                currencyCode={form.cost_currency}
                value={form.unit_cost ? Number(form.unit_cost) : undefined}
                onChange={(value) => setForm({ ...form, unit_cost: value == null ? '' : String(value) })}
              />
            </FormField>
          </FormRow>
          <FormRow>
            <FormField label={t('vendorPriceList.fields.currency', 'Currency')}>
              <CurrencyPicker
                id="vendor-offer-currency"
                value={form.cost_currency}
                onValueChange={(value) => setForm({ ...form, cost_currency: value })}
              />
            </FormField>
            <FormField label={t('vendorPriceList.fields.leadTime', 'Lead time (days)')}>
              <NumericInput
                id="vendor-offer-lead-time"
                maxDecimals={0}
                value={textToNumber(form.lead_time_days)}
                onChange={(value) => setForm({ ...form, lead_time_days: numberToText(value) })}
              />
            </FormField>
          </FormRow>
          <FormField layout="inline" label={t('vendorPriceList.fields.preferred', 'Preferred vendor for this product (drives reorder suggestions)')}>
            <Checkbox
              id="vendor-offer-preferred"
              checked={form.is_preferred}
              onChange={(e: any) => setForm({ ...form, is_preferred: Boolean(e?.target?.checked ?? !form.is_preferred) })}
            />
          </FormField>
        </Form>
      </div>
    </Dialog>
  );
}
