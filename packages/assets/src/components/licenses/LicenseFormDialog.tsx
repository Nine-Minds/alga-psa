'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { toast } from 'react-hot-toast';
import type {
  CreateSoftwareLicenseInput,
  SoftwareLicenseView,
  UpdateSoftwareLicenseInput,
} from '@alga-psa/types';
import { fromMinorUnits, supportedCurrencyCodes, toCalendarDateString, toMinorUnits } from '@alga-psa/core';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import { useOptionalI18n, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  assetActionErrorMessage,
  isAssetActionError,
} from '../../actions/assetActionErrors';
import { getVendorOptionsForAssets } from '../../actions/clientLookupActions';
import { createLicense, revealLicenseProductKey, updateLicense } from '../../actions/licenseActions';
import { calendarDateToLocalDate } from '../../lib/calendarDate';

export interface LicenseFormDialogProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  /** Present when editing. */
  license?: SoftwareLicenseView | null;
  canReveal: boolean;
  onSaved: (license: SoftwareLicenseView) => void;
}

const NO_VENDOR = '__none__';

/**
 * Create/edit form for a software license. Purchase cost is entered in major
 * units through `CurrencyInput` and stored in minor units with its currency.
 * The product key is write-only: editing shows the masked value, and a new key
 * replaces it. Plaintext is only ever fetched through `revealLicenseProductKey`.
 */
export function LicenseFormDialog({
  id = 'license-form-dialog',
  isOpen,
  onClose,
  license,
  canReveal,
  onSaved,
}: LicenseFormDialogProps) {
  const { t } = useTranslation('msp/assets');
  const i18n = useOptionalI18n();
  const { currencyCode: defaultCurrency } = useCurrencyFormat();
  const locale = i18n?.locale ?? 'en-US';
  const isEdit = Boolean(license);

  const [name, setName] = useState('');
  const [clientId, setClientId] = useState<string | null>(null);
  const [seats, setSeats] = useState('1');
  const [manufacturer, setManufacturer] = useState('');
  const [vendorId, setVendorId] = useState(NO_VENDOR);
  const [licensedToName, setLicensedToName] = useState('');
  const [licensedToEmail, setLicensedToEmail] = useState('');
  const [purchaseDate, setPurchaseDate] = useState<Date | undefined>();
  const [orderNumber, setOrderNumber] = useState('');
  const [costMajor, setCostMajor] = useState<number | undefined>();
  const [currency, setCurrency] = useState(defaultCurrency);
  const [expirationDate, setExpirationDate] = useState<Date | undefined>();
  const [reassignable, setReassignable] = useState(true);
  const [notes, setNotes] = useState('');
  const [productKey, setProductKey] = useState('');
  const [removeKey, setRemoveKey] = useState(false);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [vendors, setVendors] = useState<Array<{ vendor_id: string; vendor_name: string }>>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setRevealedKey(null);
    setProductKey('');
    setRemoveKey(false);
    setName(license?.name ?? '');
    setClientId(license?.client_id ?? null);
    setSeats(String(license?.seats ?? 1));
    setManufacturer(license?.manufacturer ?? '');
    setVendorId(license?.vendor_id ?? NO_VENDOR);
    setLicensedToName(license?.licensed_to_name ?? '');
    setLicensedToEmail(license?.licensed_to_email ?? '');
    setPurchaseDate(calendarDateToLocalDate(license?.purchase_date));
    setOrderNumber(license?.order_number ?? '');
    const cur = license?.purchase_cost_currency ?? defaultCurrency;
    setCurrency(cur);
    setCostMajor(
      license?.purchase_cost == null ? undefined : fromMinorUnits(license.purchase_cost, locale, cur),
    );
    setExpirationDate(calendarDateToLocalDate(license?.expiration_date));
    setReassignable(license?.reassignable ?? true);
    setNotes(license?.notes ?? '');
  }, [isOpen, license, defaultCurrency, locale]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    getVendorOptionsForAssets(license?.vendor_id ?? null)
      .then((list) => { if (!cancelled) setVendors(list); })
      .catch(() => { if (!cancelled) setVendors([]); });
    return () => { cancelled = true; };
  }, [isOpen, license?.vendor_id]);

  const vendorOptions = useMemo(
    () => [
      { value: NO_VENDOR, label: t('licenses.form.noVendor', { defaultValue: 'No vendor' }) },
      ...vendors.map((v) => ({ value: v.vendor_id, label: v.vendor_name })),
    ],
    [vendors, t],
  );
  const currencyOptions = useMemo(() => {
    const codes = new Set(supportedCurrencyCodes());
    codes.add(currency);
    return Array.from(codes).sort().map((code) => ({ value: code, label: code }));
  }, [currency]);

  const handleReveal = async () => {
    if (!license) return;
    const result = await revealLicenseProductKey(license.license_id);
    if (isAssetActionError(result)) {
      setError(assetActionErrorMessage(result));
      return;
    }
    setRevealedKey(result.product_key ?? '');
  };

  const handleSubmit = async () => {
    const trimmedName = name.trim();
    const seatCount = Number(seats);
    if (!trimmedName) {
      setError(t('licenses.form.errors.nameRequired', { defaultValue: 'Enter a license name.' }));
      return;
    }
    if (!Number.isInteger(seatCount) || seatCount < 1) {
      setError(t('licenses.form.errors.seatsInvalid', { defaultValue: 'Seats must be a whole number of at least 1.' }));
      return;
    }

    const payload: CreateSoftwareLicenseInput = {
      name: trimmedName,
      client_id: clientId,
      seats: seatCount,
      manufacturer: manufacturer.trim() || null,
      vendor_id: vendorId === NO_VENDOR ? null : vendorId,
      licensed_to_name: licensedToName.trim() || null,
      licensed_to_email: licensedToEmail.trim() || null,
      purchase_date: toCalendarDateString(purchaseDate),
      order_number: orderNumber.trim() || null,
      // `purchase_cost` is stored in minor units alongside its currency.
      purchase_cost: costMajor === undefined ? null : toMinorUnits(costMajor, locale, currency),
      purchase_cost_currency: costMajor === undefined ? null : currency,
      expiration_date: toCalendarDateString(expirationDate),
      reassignable,
      notes: notes.trim() || null,
    };

    setSaving(true);
    setError(null);
    try {
      let result;
      if (license) {
        const update: UpdateSoftwareLicenseInput = { ...payload };
        // Omit the key to leave it untouched; null deletes it; a value rotates it.
        if (removeKey) update.product_key = null;
        else if (productKey.trim()) update.product_key = productKey.trim();
        result = await updateLicense(license.license_id, update);
      } else {
        result = await createLicense({ ...payload, product_key: productKey.trim() || null });
      }
      if (isAssetActionError(result)) {
        setError(assetActionErrorMessage(result));
        return;
      }
      toast.success(
        license
          ? t('licenses.toast.updated', { defaultValue: 'License updated' })
          : t('licenses.toast.created', { defaultValue: 'License created' }),
      );
      onSaved(result);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('licenses.form.errors.saveFailed', { defaultValue: 'Failed to save license.' }));
    } finally {
      setSaving(false);
    }
  };

  const footer = (
    <div className="flex justify-end gap-toolbar">
      <Button id={`${id}-cancel`} type="button" variant="ghost" disabled={saving} onClick={onClose}>
        {t('licenses.actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button id={`${id}-submit`} type="button" disabled={saving} onClick={() => void handleSubmit()}>
        {saving
          ? t('common:actions.saving')
          : isEdit
            ? t('common:actions.saveChanges')
            : t('licenses.form.create', { defaultValue: 'Create license' })}
      </Button>
    </div>
  );

  return (
    <Dialog
      id={id}
      isOpen={isOpen}
      onClose={onClose}
      title={isEdit
        ? t('licenses.form.editTitle', { defaultValue: 'Edit license' })
        : t('licenses.form.createTitle', { defaultValue: 'Create license' })}
      className="max-w-2xl"
      allowOverflow
      footer={footer}
    >
      <DialogContent>
        <div className="mt-2 grid grid-cols-1 gap-field md:grid-cols-2">
          <div className="md:col-span-2">
            <Input
              id={`${id}-name`}
              label={t('licenses.form.name', { defaultValue: 'License name' })}
              value={name}
              required
              onChange={(e) => setName(e.target.value)}
              disabled={saving}
            />
          </div>
          <div>
            <label className="mb-label block text-sm font-medium text-[rgb(var(--color-text-700))]">
              {t('licenses.form.client', { defaultValue: 'Client' })}
            </label>
            <ClientPicker
              id={`${id}-client`}
              selectedClientId={clientId}
              onSelect={setClientId}
              placeholder={t('licenses.form.clientPlaceholder', { defaultValue: 'MSP-internal (no client)' })}
              disabled={saving}
              modal
            />
          </div>
          <NumericInput
            id={`${id}-seats`}
            label={t('licenses.form.seats', { defaultValue: 'Seats' })}
            required
            disabled={saving}
            maxDecimals={0}
            min={1}
            value={textToNumber(seats)}
            onChange={(value) => setSeats(numberToText(value))}
          />
          <Input
            id={`${id}-manufacturer`}
            label={t('licenses.form.manufacturer', { defaultValue: 'Manufacturer' })}
            value={manufacturer}
            onChange={(e) => setManufacturer(e.target.value)}
            disabled={saving}
          />
          <CustomSelect
            id={`${id}-vendor`}
            label={t('licenses.form.vendor', { defaultValue: 'Vendor' })}
            options={vendorOptions}
            value={vendorId}
            onValueChange={(v) => setVendorId(v || NO_VENDOR)}
            disabled={saving}
          />
          <Input
            id={`${id}-licensed-to-name`}
            label={t('licenses.form.licensedToName', { defaultValue: 'Licensed to (name)' })}
            value={licensedToName}
            onChange={(e) => setLicensedToName(e.target.value)}
            disabled={saving}
          />
          <Input
            id={`${id}-licensed-to-email`}
            label={t('licenses.form.licensedToEmail', { defaultValue: 'Licensed to (email)' })}
            type="email"
            value={licensedToEmail}
            onChange={(e) => setLicensedToEmail(e.target.value)}
            disabled={saving}
          />
          <div>
            <Label htmlFor={`${id}-purchase-date`} className="mb-label block">
              {t('licenses.form.purchaseDate', { defaultValue: 'Purchase date' })}
            </Label>
            <DatePicker
              id={`${id}-purchase-date`}
              label={t('licenses.form.purchaseDate', { defaultValue: 'Purchase date' })}
              value={purchaseDate}
              onChange={setPurchaseDate}
              clearable
              disabled={saving}
            />
          </div>
          <Input
            id={`${id}-order-number`}
            label={t('licenses.form.orderNumber', { defaultValue: 'Order number' })}
            value={orderNumber}
            onChange={(e) => setOrderNumber(e.target.value)}
            disabled={saving}
          />
          <CurrencyInput
            id={`${id}-purchase-cost`}
            label={t('licenses.form.purchaseCost', { defaultValue: 'Purchase cost' })}
            value={costMajor}
            onChange={setCostMajor}
            currencyCode={currency}
            disabled={saving}
          />
          <CustomSelect
            id={`${id}-currency`}
            label={t('licenses.form.currency', { defaultValue: 'Currency' })}
            options={currencyOptions}
            value={currency}
            onValueChange={(v) => setCurrency(v || defaultCurrency)}
            disabled={saving}
          />
          <div>
            <Label htmlFor={`${id}-expiration-date`} className="mb-label block">
              {t('licenses.form.expirationDate', { defaultValue: 'Expiration date' })}
            </Label>
            <DatePicker
              id={`${id}-expiration-date`}
              label={t('licenses.form.expirationDate', { defaultValue: 'Expiration date' })}
              value={expirationDate}
              onChange={setExpirationDate}
              clearable
              disabled={saving}
            />
          </div>
          <div className="flex items-end pb-2">
            <Checkbox
              id={`${id}-reassignable`}
              label={t('licenses.form.reassignable', { defaultValue: 'Seats can be reassigned (checked in)' })}
              checked={reassignable}
              onChange={(e) => setReassignable(e.target.checked)}
              disabled={saving}
            />
          </div>

          <div className="space-y-field md:col-span-2">
            {isEdit && license?.has_product_key ? (
              <div id={`${id}-key-current`} className="flex flex-wrap items-center gap-toolbar text-sm text-[rgb(var(--color-text-700))]">
                <span>{t('licenses.form.currentKey', { defaultValue: 'Current product key:' })}</span>
                <code className="rounded bg-[rgb(var(--color-border-100))] px-1.5 py-0.5 text-xs">
                  {revealedKey ?? license.product_key_masked ?? '••••'}
                </code>
                {canReveal && revealedKey === null ? (
                  <Button id={`${id}-key-reveal`} type="button" variant="outline" size="sm" onClick={() => void handleReveal()}>
                    {t('licenses.productKey.reveal', { defaultValue: 'Reveal' })}
                  </Button>
                ) : null}
              </div>
            ) : null}
            <Input
              id={`${id}-product-key`}
              label={isEdit
                ? t('licenses.form.newProductKey', { defaultValue: 'Replace product key (leave blank to keep)' })
                : t('licenses.form.productKey', { defaultValue: 'Product key' })}
              type="password"
              autoComplete="off"
              value={productKey}
              onChange={(e) => setProductKey(e.target.value)}
              disabled={saving || removeKey}
            />
            {isEdit && license?.has_product_key ? (
              <Checkbox
                id={`${id}-remove-key`}
                label={t('licenses.form.removeKey', { defaultValue: 'Remove the stored product key' })}
                checked={removeKey}
                onChange={(e) => setRemoveKey(e.target.checked)}
                disabled={saving}
              />
            ) : null}
          </div>

          <div className="md:col-span-2">
            <TextArea
              id={`${id}-notes`}
              label={t('licenses.form.notes', { defaultValue: 'Notes' })}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={3}
              disabled={saving}
            />
          </div>

          {error ? (
            <div
              id={`${id}-error`}
              role="alert"
              className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-error-text))] md:col-span-2"
            >
              {error}
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
