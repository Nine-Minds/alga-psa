'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Dialog, DialogFooter } from '@alga-psa/ui/components/Dialog';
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
import { pickVendorCurrency } from '../lib/vendorCurrency';

type OfferRow = IVendorProduct & { service_name: string | null; sku: string | null; vendor_name: string | null };

interface OfferForm {
  service_id: string;
  vendor_sku: string;
  unit_cost: string; // major units, converted to integer minor units on save
  cost_currency: string; // only what the user picked; '' follows the price list rule
  lead_time_days: string;
  is_preferred: boolean;
}

const EMPTY_OFFER: OfferForm = {
  service_id: '',
  vendor_sku: '',
  unit_cost: '',
  cost_currency: '',
  lead_time_days: '',
  is_preferred: false,
};

/** ISO 4217 "no currency": keeps the cost field from showing a symbol nobody chose. */
const NO_CURRENCY = 'XXX';

/**
 * Per-vendor price list (F054): the distributor's part numbers and contract costs.
 * PO lines and reorder suggestions price from these rows; the preferred offer also
 * drives which vendor auto-suggested POs group under.
 */
export function VendorPriceList({
  vendor,
  onClose,
  defaultCurrencyCode = null,
}: {
  vendor: IVendor | null;
  onClose: () => void;
  /** The tenant's configured currency; null when none is configured. */
  defaultCurrencyCode?: string | null;
}) {
  const { t } = useTranslation('features/inventory');
  const { money, fractionDigits } = useCurrencyFormat();
  // null until this vendor's price list has loaded (still loading, or it failed).
  const [priceList, setPriceList] = useState<{ vendorId: string; offers: OfferRow[] } | null>(null);
  const [products, setProducts] = useState<Array<{ service_id: string; service_name: string | null; sku: string | null }>>([]);
  const [form, setForm] = useState<OfferForm>(EMPTY_OFFER);
  const [saving, setSaving] = useState(false);

  const vendorId = vendor?.vendor_id;
  const currentVendorId = useRef(vendorId);
  currentVendorId.current = vendorId;

  const loaded = priceList !== null && priceList.vendorId === vendorId;
  const offers = loaded ? priceList.offers : [];
  // Same order as the server: the user's pick, this product's entry, the vendor's
  // currency, the tenant's. Without the price list there is nothing safe to assume.
  const currency = form.cost_currency || (loaded
    ? offers.find((o) => o.service_id === form.service_id)?.cost_currency
      ?? pickVendorCurrency(offers)
      ?? defaultCurrencyCode
      ?? ''
    : '');

  const load = useCallback(async () => {
    if (!vendor) return;
    try {
      const result = await listVendorProducts({ vendor_id: vendor.vendor_id });
      // A slow answer for a vendor the dialog has left must not replace this one's.
      if (currentVendorId.current !== vendor.vendor_id) return;
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setPriceList(null);
        toast.error(getErrorMessage(result));
        return;
      }
      setPriceList({ vendorId: vendor.vendor_id, offers: result });
    } catch (e: any) {
      if (currentVendorId.current !== vendor.vendor_id) return;
      setPriceList(null);
      toast.error(e?.message || t('vendorPriceList.loadError', "Couldn't load the price list."));
    }
  }, [vendor, t]);

  // Keyed on the vendor alone, so a reload never discards what the user entered.
  useEffect(() => {
    setForm(EMPTY_OFFER);
    setPriceList(null);
  }, [vendorId]);

  useEffect(() => {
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
  }, [vendor, load]);

  const save = async () => {
    if (!vendor) return;
    if (!form.service_id) {
      toast.error(t('vendorPriceList.pickProduct', 'Pick a product.'));
      return;
    }
    if (!currency) {
      toast.error(t('errors.vendorProducts.currencyRequired', 'Choose a currency for this price list entry.'));
      return;
    }
    const dollars = form.unit_cost.trim() === '' ? null : Number(form.unit_cost);
    if (dollars != null && (!Number.isFinite(dollars) || dollars < 0)) {
      toast.error(t('vendorPriceList.costNegative', "Cost can't be negative."));
      return;
    }
    const leadDays = form.lead_time_days.trim() === '' ? null : Number(form.lead_time_days);
    setSaving(true);
    try {
      const result = await upsertVendorProduct({
        vendor_id: vendor.vendor_id,
        service_id: form.service_id,
        vendor_sku: form.vendor_sku.trim() || null,
        unit_cost: dollars == null ? null : toMinorUnits(dollars, undefined, currency),
        cost_currency: currency,
        lead_time_days: leadDays,
        is_preferred: form.is_preferred,
      });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('vendorPriceList.offerSaved', 'Offer saved.'));
      setForm(EMPTY_OFFER);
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
    const digits = fractionDigits(offer.cost_currency);
    setForm({
      service_id: offer.service_id,
      vendor_sku: offer.vendor_sku ?? '',
      unit_cost: offer.unit_cost != null ? (Number(offer.unit_cost) / Math.pow(10, digits)).toFixed(digits) : '',
      // Editing reloads the whole form; the entry's own currency applies again.
      cost_currency: '',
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
      className="max-w-3xl"
    >
      <div className="space-y-field">
        {offers.length === 0 ? (
          <p className="text-sm text-gray-500">{t('vendorPriceList.emptyState', "No offers yet — add the vendor's part numbers and contract costs below.")}</p>
        ) : (
          <table className="w-full text-sm" id="vendor-price-list-table">
            <thead>
              <tr className="text-left text-gray-500 border-b">
                <th className="py-list-row pr-cell-x font-medium">{t('vendorPriceList.columns.product', 'Product')}</th>
                <th className="py-list-row px-cell-x font-medium">{t('vendorPriceList.columns.vendorSku', 'Vendor SKU')}</th>
                <th className="py-list-row px-cell-x font-medium text-right">{t('vendorPriceList.columns.cost', 'Cost')}</th>
                <th className="py-list-row px-cell-x font-medium text-right">{t('vendorPriceList.columns.leadTime', 'Lead time')}</th>
                <th className="py-list-row px-cell-x" />
                <th className="py-list-row pl-cell-x" />
              </tr>
            </thead>
            <tbody>
              {offers.map((o) => (
                <tr key={o.service_id} className="border-b last:border-0">
                  <td className="py-list-row pr-cell-x">
                    <span className="font-medium">{o.service_name || o.service_id}</span>
                    {o.sku && <span className="ml-toolbar text-xs text-gray-500">{o.sku}</span>}
                  </td>
                  <td className="py-list-row px-cell-x font-identifier text-xs">{o.vendor_sku || t('common.emptyValue', '—')}</td>
                  <td className="py-list-row px-cell-x text-right tabular-nums">
                    {o.unit_cost != null ? money(Number(o.unit_cost), o.cost_currency) : t('common.emptyValue', '—')}
                  </td>
                  <td className="py-list-row px-cell-x text-right tabular-nums">
                    {o.lead_time_days != null ? t('vendorPriceList.leadTimeDays', '{{days}}d', { days: o.lead_time_days }) : t('common.emptyValue', '—')}
                  </td>
                  <td className="py-list-row px-cell-x">
                    {o.is_preferred && (
                      <Badge variant="success" size="sm">
                        {t('vendorPriceList.preferred', 'Preferred')}
                      </Badge>
                    )}
                  </td>
                  <td className="py-list-row pl-cell-x text-right whitespace-nowrap space-x-toolbar">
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

        <div className="border rounded p-tile space-y-field">
          <CustomSelect
            id="vendor-offer-product"
            label={t('vendorPriceList.fields.product', 'Product')}
            placeholder={t('vendorPriceList.fields.productPlaceholder', 'Select a product…')}
            value={form.service_id}
            onValueChange={(value) => setForm({ ...form, service_id: value })}
            options={products.map((p) => ({
              value: p.service_id,
              label: `${p.service_name || t('vendorPriceList.unnamedProduct', 'Unnamed product')}${p.sku ? ` — ${p.sku}` : ''}`,
            }))}
          />
          <div className="grid grid-cols-4 gap-field">
            <Input
              id="vendor-offer-sku"
              label={t('vendorPriceList.fields.vendorSku', 'Vendor SKU')}
              value={form.vendor_sku}
              onChange={(e) => setForm({ ...form, vendor_sku: e.target.value })}
            />
            <CurrencyInput
              id="vendor-offer-cost"
              label={t('vendorPriceList.fields.cost', 'Cost')}
              currencyCode={currency || NO_CURRENCY}
              value={form.unit_cost ? Number(form.unit_cost) : undefined}
              onChange={(value) => setForm({ ...form, unit_cost: value == null ? '' : String(value) })}
            />
            <CurrencyPicker
              id="vendor-offer-currency"
              label={t('vendorPriceList.fields.currency', 'Currency')}
              value={currency}
              onValueChange={(value) => setForm({ ...form, cost_currency: value })}
            />
            <NumericInput
              id="vendor-offer-lead-time"
              label={t('vendorPriceList.fields.leadTime', 'Lead time (days)')}
              maxDecimals={0}
              value={textToNumber(form.lead_time_days)}
              onChange={(value) => setForm({ ...form, lead_time_days: numberToText(value) })}
            />
          </div>
          <Checkbox
            id="vendor-offer-preferred"
            label={t('vendorPriceList.fields.preferred', 'Preferred vendor for this product (drives reorder suggestions)')}
            checked={form.is_preferred}
            onChange={(e: any) => setForm({ ...form, is_preferred: Boolean(e?.target?.checked ?? !form.is_preferred) })}
          />
          <div className="flex justify-end">
            <Button id="vendor-offer-save" onClick={save} disabled={saving}>
              {saving ? t('common:actions.saving') : t('vendorPriceList.saveOffer', 'Save offer')}
            </Button>
          </div>
        </div>

        <DialogFooter>
          <Button id="vendor-price-list-close" variant="outline" onClick={onClose}>
            {t('common.close', 'Close')}
          </Button>
        </DialogFooter>
      </div>
    </Dialog>
  );
}
