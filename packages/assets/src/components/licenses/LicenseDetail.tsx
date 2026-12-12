'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import useSWR, { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { ArrowLeft, KeyRound, Pencil } from 'lucide-react';
import type { ColumnDefinition, SoftwareLicenseSeat } from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { unwrapAssetActionResult } from '../../actions/assetActionErrors';
import {
  checkInLicenseSeat,
  checkOutLicenseSeat,
  getLicense,
  listLicenseSeats,
  revealLicenseProductKey,
} from '../../actions/licenseActions';
import { CheckOutDialog, type CheckOutConfirmPayload } from '../checkouts/CheckOutDialog';
import { CheckoutHolderChip } from '../checkouts/CheckoutHolderChip';
import { LicenseExpiry, LicenseSeatUsage } from './LicenseDisplay';
import { LicenseFormDialog } from './LicenseFormDialog';
import { LicenseSeatCheckInDialog } from './LicenseSeatCheckInDialog';
import {
  LICENSE_SEAT_HOLDER_KINDS,
  canCheckInSeat,
  formatLicenseDate,
  licenseDetailCacheKey,
  licenseSeatsCacheKey,
  revalidateLicenseCaches,
} from './licenseUiUtils';
import { useLicensePermissions } from './useLicensePermissions';

function formatInstant(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString();
}

/** License detail: fields, masked product key, and the seat-holder table with check out / check in. */
export function LicenseDetail({ licenseId }: { licenseId: string }) {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const { money } = useCurrencyFormat();
  const { canUpdate } = useLicensePermissions();

  const [checkOutOpen, setCheckOutOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [checkInSeat, setCheckInSeat] = useState<SoftwareLicenseSeat | null>(null);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);

  const { data: license, error: licenseError } = useSWR(licenseDetailCacheKey(licenseId), async () =>
    unwrapAssetActionResult(await getLicense(licenseId)),
  );
  const { data: seats, error: seatsError } = useSWR(licenseSeatsCacheKey(licenseId), async () =>
    unwrapAssetActionResult(await listLicenseSeats(licenseId, { status: 'open' })),
  );

  const refresh = () => revalidateLicenseCaches(mutate);

  const handleReveal = async () => {
    try {
      const result = unwrapAssetActionResult(await revealLicenseProductKey(licenseId));
      setRevealedKey(result.product_key ?? '');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('licenses.productKey.revealFailed', { defaultValue: 'Unable to reveal the product key.' }));
    }
  };

  const handleCheckOut = async ({ holder, expectedCheckinAt, note }: CheckOutConfirmPayload) => {
    if (holder.kind !== 'contact' && holder.kind !== 'user' && holder.kind !== 'asset') {
      throw new Error(t('licenses.checkOut.errors.holderKind', { defaultValue: 'Seats can only be checked out to a contact, user or asset.' }));
    }
    // Throws on engine refusals (e.g. no seats left), which the dialog displays.
    unwrapAssetActionResult(
      await checkOutLicenseSeat(licenseId, {
        holder: { kind: holder.kind, id: holder.id },
        expected_checkin_at: expectedCheckinAt,
        checkout_note: note,
      }),
    );
    toast.success(t('licenses.toast.seatCheckedOut', { defaultValue: 'Seat checked out' }));
    refresh();
  };

  const handleCheckIn = async (note: string | null) => {
    if (!checkInSeat) return;
    unwrapAssetActionResult(
      await checkInLicenseSeat(licenseId, checkInSeat.checkout_id, note ? { checkin_note: note } : undefined),
    );
    toast.success(t('licenses.toast.seatCheckedIn', { defaultValue: 'Seat checked in' }));
    refresh();
  };

  if (licenseError) {
    return (
      <div id="license-detail-error" role="alert" className="p-6 text-sm text-[rgb(var(--badge-error-text))]">
        {licenseError instanceof Error ? licenseError.message : t('licenses.errors.loadFailed', { defaultValue: 'Unable to load license.' })}
      </div>
    );
  }
  if (!license) {
    return (
      <div id="license-detail-loading" className="p-6 text-sm text-[rgb(var(--color-text-500))]">
        {t('licenses.loading', { defaultValue: 'Loading license...' })}
      </div>
    );
  }

  const noSeatsLeft = license.seats_available === 0;
  const checkInAllowed = canCheckInSeat(license);
  const seatRows = seats ?? [];

  const columns: ColumnDefinition<SoftwareLicenseSeat>[] = [
    {
      title: t('licenses.seatTable.holder', { defaultValue: 'Holder' }),
      dataIndex: 'holder_name',
      render: (_v: unknown, seat: SoftwareLicenseSeat) => (
        <CheckoutHolderChip
          id={`license-seat-holder-${seat.checkout_id}`}
          holderKind={seat.holder_kind}
          holderId={seat.holder_id}
          holderName={seat.holder_name}
          holderClientId={seat.client_id}
        />
      ),
    },
    {
      title: t('licenses.seatTable.checkedOut', { defaultValue: 'Checked out' }),
      dataIndex: 'checked_out_at',
      render: (_v: unknown, seat: SoftwareLicenseSeat) => (
        <div className="text-sm">
          <div>{formatInstant(seat.checked_out_at) ?? '—'}</div>
          {seat.checked_out_by_name ? (
            <div className="text-xs text-[rgb(var(--color-text-500))]">{seat.checked_out_by_name}</div>
          ) : null}
        </div>
      ),
    },
    {
      title: t('licenses.seatTable.expectedCheckin', { defaultValue: 'Expected check-in' }),
      dataIndex: 'expected_checkin_at',
      render: (_v: unknown, seat: SoftwareLicenseSeat) => formatLicenseDate(seat.expected_checkin_at) ?? '—',
    },
    {
      title: t('licenses.seatTable.note', { defaultValue: 'Note' }),
      dataIndex: 'checkout_note',
      render: (_v: unknown, seat: SoftwareLicenseSeat) => seat.checkout_note || '—',
    },
  ];
  if (canUpdate && checkInAllowed) {
    columns.push({
      title: t('licenses.seatTable.actions', { defaultValue: 'Actions' }),
      dataIndex: 'checkout_id',
      headerClassName: 'text-right',
      render: (_v: unknown, seat: SoftwareLicenseSeat) => (
        <div className="flex justify-end">
          <Button
            id={`license-seat-checkin-${seat.checkout_id}`}
            variant="outline"
            size="sm"
            onClick={() => setCheckInSeat(seat)}
          >
            {t('licenses.actions.checkInSeat', { defaultValue: 'Check in' })}
          </Button>
        </div>
      ),
    });
  }

  const cost = license.purchase_cost == null
    ? null
    : money(license.purchase_cost, license.purchase_cost_currency ?? undefined);

  const checkOutButton = (
    <Button
      id="license-checkout-seat-button"
      disabled={noSeatsLeft}
      onClick={() => setCheckOutOpen(true)}
    >
      {t('licenses.actions.checkOutSeat', { defaultValue: 'Check out seat' })}
    </Button>
  );

  const field = (id: string, label: string, value: React.ReactNode) => (
    <div id={id} className="min-w-0">
      <dt className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">{label}</dt>
      <dd className="mt-0.5 break-words text-sm text-[rgb(var(--color-text-900))]">{value || '—'}</dd>
    </div>
  );

  return (
    <div id="license-detail" className="space-y-6 p-6">
      <Link
        id="license-detail-back"
        href="/msp/assets/licenses"
        className="inline-flex items-center gap-1 text-sm text-[rgb(var(--color-primary-600))] hover:underline"
      >
        <ArrowLeft className="h-4 w-4" />
        {t('licenses.backToList', { defaultValue: 'All licenses' })}
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 id="license-detail-name" className="text-2xl font-semibold text-[rgb(var(--color-text-900))]">
            {license.name}
          </h1>
          <p className="text-sm text-[rgb(var(--color-text-600))]">
            {license.client_name || t('licenses.mspInternal', { defaultValue: 'MSP-internal' })}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canUpdate ? (
            <Button id="license-detail-edit" variant="outline" onClick={() => setEditOpen(true)}>
              <Pencil className="mr-2 h-4 w-4" />
              {t('licenses.actions.edit', { defaultValue: 'Edit' })}
            </Button>
          ) : null}
        </div>
      </div>

      <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-5">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {field('license-detail-seats', t('licenses.fields.seats', { defaultValue: 'Seats' }),
            <LicenseSeatUsage id="license-detail-seat-usage" used={license.seats_used} total={license.seats} />)}
          {field('license-detail-expiry', t('licenses.fields.expires', { defaultValue: 'Expires' }),
            <LicenseExpiry id="license-detail-expiry-value" expirationDate={license.expiration_date} />)}
          {field('license-detail-reassignable', t('licenses.fields.reassignable', { defaultValue: 'Reassignable' }),
            license.reassignable
              ? t('licenses.yes', { defaultValue: 'Yes' })
              : t('licenses.no', { defaultValue: 'No' }))}
          {field('license-detail-cost', t('licenses.fields.purchaseCost', { defaultValue: 'Purchase cost' }), cost)}
          {field('license-detail-manufacturer', t('licenses.fields.manufacturer', { defaultValue: 'Manufacturer' }), license.manufacturer)}
          {field('license-detail-vendor', t('licenses.fields.vendor', { defaultValue: 'Vendor' }), license.vendor_name)}
          {field('license-detail-software', t('licenses.fields.software', { defaultValue: 'Software' }), license.software_name)}
          {field('license-detail-order', t('licenses.fields.orderNumber', { defaultValue: 'Order number' }), license.order_number)}
          {field('license-detail-purchase-date', t('licenses.fields.purchaseDate', { defaultValue: 'Purchase date' }), formatLicenseDate(license.purchase_date))}
          {field('license-detail-licensed-to', t('licenses.fields.licensedTo', { defaultValue: 'Licensed to' }),
            [license.licensed_to_name, license.licensed_to_email].filter(Boolean).join(' · '))}
          <div id="license-detail-key" className="min-w-0 sm:col-span-2">
            <dt className="text-xs font-medium uppercase tracking-wide text-[rgb(var(--color-text-500))]">
              {t('licenses.fields.productKey', { defaultValue: 'Product key' })}
            </dt>
            <dd className="mt-0.5 flex flex-wrap items-center gap-2 text-sm text-[rgb(var(--color-text-900))]">
              {license.has_product_key ? (
                <>
                  <KeyRound className="h-4 w-4 text-[rgb(var(--color-text-500))]" aria-hidden="true" />
                  <code id="license-detail-key-value" className="break-all rounded bg-[rgb(var(--color-border-100))] px-1.5 py-0.5 text-xs">
                    {revealedKey ?? license.product_key_masked ?? '••••'}
                  </code>
                  {canUpdate ? (
                    revealedKey === null ? (
                      <Button id="license-detail-key-reveal" variant="outline" size="sm" onClick={() => void handleReveal()}>
                        {t('licenses.productKey.reveal', { defaultValue: 'Reveal' })}
                      </Button>
                    ) : (
                      <Button id="license-detail-key-hide" variant="outline" size="sm" onClick={() => setRevealedKey(null)}>
                        {t('licenses.productKey.hide', { defaultValue: 'Hide' })}
                      </Button>
                    )
                  ) : null}
                </>
              ) : (
                <span className="text-[rgb(var(--color-text-500))]">
                  {t('licenses.productKey.none', { defaultValue: 'No product key stored' })}
                </span>
              )}
            </dd>
          </div>
          {license.notes ? (
            <div className="sm:col-span-2">{field('license-detail-notes', t('licenses.fields.notes', { defaultValue: 'Notes' }), license.notes)}</div>
          ) : null}
        </dl>
      </div>

      <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[rgb(var(--color-border-200))] px-5 py-4">
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
              {t('licenses.seatTable.title', { defaultValue: 'Seat holders' })}
            </h2>
            <Badge variant="secondary" size="sm">{seatRows.length}</Badge>
          </div>
          {canUpdate ? (
            noSeatsLeft ? (
              <Tooltip content={t('licenses.checkOut.noSeatsTooltip', { defaultValue: 'All seats are checked out. Check a seat in first.' })}>
                <span id="license-checkout-seat-wrapper" tabIndex={0}>{checkOutButton}</span>
              </Tooltip>
            ) : (
              checkOutButton
            )
          ) : null}
        </div>
        {!checkInAllowed ? (
          <p id="license-nonreassignable-note" className="border-b border-[rgb(var(--color-border-200))] px-5 py-2 text-sm text-[rgb(var(--color-text-600))]">
            {t('licenses.seatTable.consumedNote', {
              defaultValue: 'This license is not reassignable: a seat is consumed when it is checked out and cannot be checked in.',
            })}
          </p>
        ) : null}
        {seatsError ? (
          <p id="license-seats-error" role="alert" className="px-5 py-3 text-sm text-[rgb(var(--badge-error-text))]">
            {seatsError instanceof Error ? seatsError.message : t('licenses.errors.seatsLoadFailed', { defaultValue: 'Unable to load seat holders.' })}
          </p>
        ) : null}
        <DataTable
          id="license-seats-table"
          data={seatRows}
          columns={columns}
          pagination={false}
        />
        {seats && seatRows.length === 0 ? (
          <p id="license-seats-empty" className="px-5 py-4 text-sm text-[rgb(var(--color-text-500))]">
            {t('licenses.seatTable.empty', { defaultValue: 'No seats are checked out.' })}
          </p>
        ) : null}
      </div>

      <CheckOutDialog
        id="license-checkout-dialog"
        isOpen={checkOutOpen}
        onClose={() => setCheckOutOpen(false)}
        clientId={license.client_id ?? ''}
        clientName={license.client_name}
        ownership={license.client_id ? 'client' : 'msp'}
        allowedHolderKinds={LICENSE_SEAT_HOLDER_KINDS}
        defaultHolderKind="contact"
        itemSummary={license.name}
        title={t('licenses.checkOut.title', { defaultValue: 'Check out seat' })}
        submitLabel={t('licenses.checkOut.submit', { defaultValue: 'Check out seat' })}
        onConfirm={handleCheckOut}
      />

      <LicenseSeatCheckInDialog
        id="license-checkin-dialog"
        isOpen={checkInSeat !== null}
        onClose={() => setCheckInSeat(null)}
        licenseName={license.name}
        holderName={checkInSeat?.holder_name}
        onConfirm={handleCheckIn}
      />

      <LicenseFormDialog
        isOpen={editOpen}
        onClose={() => setEditOpen(false)}
        license={license}
        canReveal={canUpdate}
        onSaved={refresh}
      />
    </div>
  );
}
