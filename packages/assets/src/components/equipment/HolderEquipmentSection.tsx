'use client';

import React from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { Cpu, HardDrive, KeyRound, Package, Printer } from 'lucide-react';
import type {
  EquipmentHolderKind,
  HolderEquipmentResult,
  HolderHeldAsset,
} from '@alga-psa/types';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { BentoTile, BentoTileEmpty, BentoTileEmptyScope } from '@alga-psa/ui/components/bento';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getHolderEquipment } from '../../actions/holderEquipmentActions';
import { HolderEquipmentSheet } from './HolderEquipmentSheet';
import { AssetDetailDrawerClient } from '../AssetDetailDrawerClient';
import { useAssetDetailDrawer } from '../shared/useAssetDetailDrawer';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { useAssetStatusRegistry } from '../shared/useAssetStatusOptions';
import { useAssetTypeLabel } from '../shared/useAssetTypeOptions';
import { assetStatusLabel } from '../../lib/assetStatus';
import { CheckoutHolderChip } from '../checkouts/CheckoutHolderChip';
import { formatLicenseDate, licenseDetailHref } from '../licenses/licenseUiUtils';
import {
  acceptanceBadgeVariant,
  acceptanceStateLabel,
  formatExpectedCheckinDate,
} from '../checkouts/checkoutUiUtils';

export interface HolderEquipmentSectionProps {
  holderKind: EquipmentHolderKind;
  holderId: string;
  id?: string;
  title?: string;
  /** Source-aware loader for a scoped location drawer. */
  scopedSource?: {
    key: string;
    load: () => Promise<HolderEquipmentResult | ActionPermissionError>;
  };
  /** What the list shows, under the title; only the `card` variant has room for it. */
  description?: string;
  /** Visual container variant matching the host surface. */
  variant?: 'tile' | 'card' | 'embedded';
  /** Show the link to the printable equipment-held sheet (default true). */
  showPrintAction?: boolean;
  /** Optional custom status label formatter (defaults to tenant asset status registry). */
  formatAssetStatus?: (row: HolderHeldAsset) => string;
  /** Optional extra footer rendered inside the container (e.g. Contact shared workspaces). */
  extraFooter?: React.ReactNode;
  /** When true, prevents BentoTileEmpty from collapsing the tile (e.g. when extraFooter has content). */
  suppressEmptyCollapse?: boolean;
}

export function buildEquipmentSheetHref(holderKind: EquipmentHolderKind, holderId: string): string {
  return `/msp/assets/equipment-sheet/${encodeURIComponent(holderKind)}/${encodeURIComponent(holderId)}`;
}

export function HolderEquipmentSection({
  holderKind,
  holderId,
  id = `holder-equipment-${holderKind}`,
  title,
  scopedSource,
  description,
  variant = 'tile',
  showPrintAction = true,
  formatAssetStatus,
  extraFooter,
  suppressEmptyCollapse = false,
}: HolderEquipmentSectionProps) {
  const { t } = useTranslation('msp/assets');
  const { statuses: assetStatuses } = useAssetStatusRegistry();
  const { openAsset, drawerProps } = useAssetDetailDrawer();
  // S37 / F025: with `asset-checkout` on, held-asset rows show the shared holder chip.
  // useFeatureFlag returns { enabled, loading, ... }; the object itself is always truthy.
  const assetCheckoutFlagState = useFeatureFlag('asset-checkout', { defaultValue: false });
  const assetCheckoutFlag = !assetCheckoutFlagState.loading && assetCheckoutFlagState.enabled;

  const [isScopedSheetOpen, setScopedSheetOpen] = React.useState(false);
  const scopeInstance = React.useId();
  const { data, error, isLoading, isValidating } = useSWR(
    holderId ? ['holder-equipment', holderKind, holderId, scopedSource ? [scopedSource.key, scopeInstance] : null] : null,
    () => scopedSource ? scopedSource.load() : getHolderEquipment(holderKind, holderId),
    scopedSource ? { revalidateOnMount: true, dedupingInterval: 0 } : undefined,
  );
  // Scoped panels must wait for the current authorization check, even when SWR has a cached result.
  const result = error || (scopedSource && isValidating) ? undefined : data;

  const permissionDenied = result ? isActionPermissionError(result) : false;
  const actionError = error ? t('holderEquipment.errors.load', { defaultValue: 'Could not load equipment.' })
    : result && !permissionDenied && isActionMessageError(result) ? getErrorMessage(result) : null;
  const equipment: HolderEquipmentResult | null =
    result && !permissionDenied && !actionError ? (result as HolderEquipmentResult) : null;

  const assets = equipment?.assets ?? [];
  const typeLabel = useAssetTypeLabel(assets.map((row) => row.asset_type));
  const licenseSeats = equipment?.license_seats ?? [];
  const accessories = equipment?.accessories ?? [];
  const components = equipment?.components ?? [];

  const hasAssets = assets.length > 0;
  const hasLicenseSeats = licenseSeats.length > 0;
  const hasAccessories = accessories.length > 0;
  const hasComponents = components.length > 0;
  const hasAnyEquipment = hasAssets || hasLicenseSeats || hasAccessories || hasComponents;

  const resolvedTitle = title ?? t('holderEquipment.title', { defaultValue: 'Equipment' });
  const sheetHref = buildEquipmentSheetHref(holderKind, holderId);

  const emptyMessage = holderKind === 'contact'
    ? t('holderEquipment.empty.contact', { defaultValue: 'No equipment currently held by this contact.' })
    : holderKind === 'user'
      ? t('holderEquipment.empty.user', { defaultValue: 'No equipment currently held by this user.' })
      : t('holderEquipment.empty.location', { defaultValue: 'No equipment currently held at this location.' });

  const renderAssetStatus = (row: HolderHeldAsset): string =>
    formatAssetStatus ? formatAssetStatus(row) : assetStatusLabel(t, row.asset_status, assetStatuses);

  const printLabel = t('holderEquipment.actions.printSheet', { defaultValue: 'Print equipment sheet' });
  const printAction = showPrintAction && !permissionDenied && !actionError && holderId ? (
    scopedSource ? equipment && (
      <Button
        id={`${id}-print-sheet`}
        variant={variant === 'card' ? 'outline' : 'ghost'}
        size={variant === 'card' ? 'default' : 'xs'}
        className={variant === 'card'
          ? undefined
          : 'text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))]'}
        onClick={() => setScopedSheetOpen(true)}
      >
        <Printer className="h-3.5 w-3.5" />
        {printLabel}
      </Button>
    ) : (
      <Button
        id={`${id}-print-sheet`}
        variant={variant === 'card' ? 'outline' : 'ghost'}
        size={variant === 'card' ? 'default' : 'xs'}
        asChild
        className={variant === 'card'
          ? undefined
          : 'text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))]'}
      >
        <Link href={sheetHref} id={`${id}-print-sheet-link`}>
          <Printer className="h-3.5 w-3.5" />
          {printLabel}
        </Link>
      </Button>
    )
  ) : null;

  const content = (
    <>
      {isLoading || (scopedSource && isValidating) ? (
        <p id={`${id}-loading`} className="text-xs text-[rgb(var(--color-text-400))] py-fact">
          {t('holderEquipment.loading', { defaultValue: 'Loading equipment...' })}
        </p>
      ) : permissionDenied ? (
        <p id={`${id}-permission-denied`} className="text-xs text-[rgb(var(--color-text-400))] py-fact">
          {t('holderEquipment.errors.permissionDenied', {
            defaultValue: 'You do not have permission to view held equipment.',
          })}
        </p>
      ) : actionError ? (
        <p id={`${id}-error`} className="text-xs text-[rgb(var(--badge-error-text))] py-fact">
          {actionError}
        </p>
      ) : !hasAnyEquipment ? (
        variant === 'tile' ? (
          suppressEmptyCollapse ? (
            <BentoTileEmptyScope>
              <BentoTileEmpty id={`${id}-empty`}>{emptyMessage}</BentoTileEmpty>
            </BentoTileEmptyScope>
          ) : (
            <BentoTileEmpty id={`${id}-empty`}>{emptyMessage}</BentoTileEmpty>
          )
        ) : (
          <p id={`${id}-empty`} className="text-sm text-[rgb(var(--color-text-400))] py-fact">
            {emptyMessage}
          </p>
        )
      ) : (
        <div className="space-y-block">
          {hasAssets && (
            <div id={`${id}-assets-group`}>
              <div className="flex items-center gap-toolbar text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] mb-label">
                <HardDrive className="h-3 w-3" />
                <span>
                  {t('holderEquipment.sections.assets', { defaultValue: 'Assets' })} ({assets.length})
                </span>
              </div>
              <div className="divide-y divide-[rgb(var(--color-border-100))]">
                {assets.map((row) => {
                  const dueDate = formatExpectedCheckinDate(row.expected_checkin_at);
                  const acceptanceVariant = row.acceptance_state && acceptanceBadgeVariant(row.acceptance_state);
                  const statusLabel = renderAssetStatus(row);

                  if (assetCheckoutFlag && row.holder_kind && row.holder_id) {
                    // Flag on: the chip is a link/button itself, so the row cannot be one button.
                    return (
                      <div
                        key={row.checkout_id}
                        id={`${id}-asset-${row.asset_id}`}
                        className="flex w-full items-start justify-between gap-toolbar py-list-row text-sm"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-toolbar">
                            <button
                              id={`${id}-asset-${row.asset_id}-open`}
                              type="button"
                              onClick={() => openAsset(row.asset_id)}
                              className="truncate text-left font-medium text-[rgb(var(--color-text-800))] hover:underline"
                            >
                              {row.asset_name}
                            </button>
                            {row.is_overdue && (
                              <Badge variant="error" size="sm">
                                {t('holderEquipment.badges.overdue', { defaultValue: 'Overdue' })}
                              </Badge>
                            )}
                            {acceptanceVariant && row.acceptance_state && (
                              <Badge variant={acceptanceVariant} size="sm">
                                {acceptanceStateLabel(t, row.acceptance_state)}
                              </Badge>
                            )}
                          </div>
                          <div className="mt-title flex flex-wrap items-center gap-toolbar text-xs text-[rgb(var(--color-text-500))]">
                            <span>{t('holderEquipment.heldBy', { defaultValue: 'Held by' })}</span>
                            <CheckoutHolderChip
                              id={`${id}-asset-${row.asset_id}-holder`}
                              holderKind={row.holder_kind}
                              holderId={row.holder_id}
                              holderName={row.holder_name}
                              holderClientId={row.holder_client_id}
                            />
                            {dueDate && (
                              <span>
                                {t('holderEquipment.dueDate', { defaultValue: 'Due {{date}}', date: dueDate })}
                              </span>
                            )}
                          </div>
                        </div>
                        <span className="flex-shrink-0 text-xs text-[rgb(var(--color-text-500))]">
                          {[typeLabel(row.asset_type), row.asset_tag, statusLabel].filter(Boolean).join(' · ')}
                        </span>
                      </div>
                    );
                  }

                  return (
                    <button
                      key={row.checkout_id}
                      id={`${id}-asset-${row.asset_id}`}
                      type="button"
                      onClick={() => openAsset(row.asset_id)}
                      className="flex w-full items-start justify-between gap-toolbar py-list-row text-left text-sm hover:underline"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-toolbar">
                          <span className="truncate font-medium text-[rgb(var(--color-text-800))]">
                            {row.asset_name}
                          </span>
                          {row.held_via_asset_name && (
                            <Badge variant="default" size="sm">
                              {t('holderEquipment.viaAsset', {
                                defaultValue: 'Via {{asset}}',
                                asset: row.held_via_asset_name,
                              })}
                            </Badge>
                          )}
                          {row.is_overdue && (
                            <Badge variant="error" size="sm">
                              {t('holderEquipment.badges.overdue', { defaultValue: 'Overdue' })}
                            </Badge>
                          )}
                          {acceptanceVariant && row.acceptance_state && (
                            <Badge variant={acceptanceVariant} size="sm">
                              {acceptanceStateLabel(t, row.acceptance_state)}
                            </Badge>
                          )}
                        </div>
                        {dueDate && (
                          <div className="text-xs text-[rgb(var(--color-text-500))] mt-title">
                            {t('holderEquipment.dueDate', {
                              defaultValue: 'Due {{date}}',
                              date: dueDate,
                            })}
                          </div>
                        )}
                      </div>
                      <span className="flex-shrink-0 text-xs text-[rgb(var(--color-text-500))]">
                        {[typeLabel(row.asset_type), row.asset_tag, statusLabel].filter(Boolean).join(' · ')}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {hasLicenseSeats && (
            <div
              id={`${id}-licenses-group`}
              className={hasAssets ? 'border-t border-[rgb(var(--color-border-100))] pt-block' : undefined}
            >
              <div className="flex items-center gap-toolbar text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] mb-label">
                <KeyRound className="h-3 w-3" />
                <span>
                  {t('holderEquipment.sections.licenseSeats', { defaultValue: 'License seats' })} ({licenseSeats.length})
                </span>
              </div>
              <div className="divide-y divide-[rgb(var(--color-border-100))]">
                {licenseSeats.map((seat) => {
                  const expirationDate = formatLicenseDate(seat.expiration_date);
                  return (
                    <div
                      key={seat.checkout_id}
                      id={`${id}-license-${seat.checkout_id}`}
                      className="flex items-start justify-between gap-toolbar py-list-row text-sm"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-toolbar">
                          <Link
                            id={`${id}-license-link-${seat.checkout_id}`}
                            href={licenseDetailHref(seat.license_id)}
                            className="truncate font-medium text-[rgb(var(--color-primary-600))] hover:underline"
                          >
                            {seat.license_name}
                          </Link>
                          {seat.held_via_asset_name && (
                            <Badge variant="default" size="sm">
                              {t('holderEquipment.viaAsset', {
                                defaultValue: 'Via {{asset}}',
                                asset: seat.held_via_asset_name,
                              })}
                            </Badge>
                          )}
                        </div>
                      </div>
                      <span className="flex-shrink-0 text-xs text-[rgb(var(--color-text-500))]">
                        {[
                          seat.manufacturer,
                          expirationDate
                            ? t('holderEquipment.expiresOn', {
                                defaultValue: 'Expires {{date}}',
                                date: expirationDate,
                              })
                            : null,
                        ].filter(Boolean).join(' · ')}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {hasAccessories && (
            <div
              id={`${id}-accessories-group`}
              className={hasAssets || hasLicenseSeats ? 'border-t border-[rgb(var(--color-border-100))] pt-block' : undefined}
            >
              <div className="flex items-center gap-toolbar text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] mb-label">
                <Package className="h-3 w-3" />
                <span>
                  {t('holderEquipment.sections.accessories', { defaultValue: 'Accessories' })} ({accessories.length})
                </span>
              </div>
              <div className="divide-y divide-[rgb(var(--color-border-100))]">
                {accessories.map((item) => {
                  const dueDate = formatExpectedCheckinDate(item.expected_checkin_at);
                  return (
                    <div
                      key={item.checkout_id}
                      id={`${id}-accessory-${item.checkout_id}`}
                      className="flex items-start justify-between gap-toolbar py-list-row text-sm"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-toolbar">
                          <span className="truncate font-medium text-[rgb(var(--color-text-800))]">
                            {item.product_name}
                          </span>
                          <Badge variant="info" size="sm">
                            {t('holderEquipment.quantityBadge', {
                              defaultValue: 'Qty {{quantity}}',
                              quantity: item.quantity,
                            })}
                          </Badge>
                          {item.is_overdue && (
                            <Badge variant="error" size="sm">
                              {t('holderEquipment.badges.overdue', { defaultValue: 'Overdue' })}
                            </Badge>
                          )}
                        </div>
                      </div>
                      <span className="flex-shrink-0 text-xs text-[rgb(var(--color-text-500))]">
                        {[
                          item.origin_stock_location_name,
                          dueDate
                            ? t('holderEquipment.dueDate', {
                                defaultValue: 'Due {{date}}',
                                date: dueDate,
                              })
                            : null,
                        ].filter(Boolean).join(' · ')}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {hasComponents && (
            <div
              id={`${id}-components-group`}
              className={
                hasAssets || hasLicenseSeats || hasAccessories
                  ? 'border-t border-[rgb(var(--color-border-100))] pt-block'
                  : undefined
              }
            >
              <div className="flex items-center gap-toolbar text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))] mb-label">
                <Cpu className="h-3 w-3" />
                <span>
                  {t('holderEquipment.sections.components', { defaultValue: 'Components' })} ({components.length})
                </span>
              </div>
              <div className="divide-y divide-[rgb(var(--color-border-100))]">
                {components.map((component) => (
                  <div
                    key={component.checkout_id}
                    id={`${id}-component-${component.checkout_id}`}
                    className="flex items-start justify-between gap-toolbar py-list-row text-sm"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-toolbar">
                        <span className="truncate font-medium text-[rgb(var(--color-text-800))]">
                          {component.product_name}
                        </span>
                        <Badge variant="info" size="sm">
                          {t('holderEquipment.quantityBadge', {
                            defaultValue: 'Qty {{quantity}}',
                            quantity: component.quantity,
                          })}
                        </Badge>
                      </div>
                    </div>
                    <span className="flex-shrink-0 text-xs text-[rgb(var(--color-text-500))]">
                      {t('holderEquipment.installedIn', {
                        defaultValue: 'In {{asset}}',
                        asset: component.parent_asset_name,
                      })}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {extraFooter}

      {(!scopedSource || assets.some((row) => row.asset_id === drawerProps.selectedAssetId)) && (
        <AssetDetailDrawerClient {...drawerProps} />
      )}
      {scopedSource && isScopedSheetOpen && equipment && (
        <Dialog title={printLabel} isOpen onClose={() => setScopedSheetOpen(false)}>
          <DialogContent>
            <HolderEquipmentSheet equipment={equipment} />
          </DialogContent>
        </Dialog>
      )}
    </>
  );

  if (variant === 'card') {
    return (
      <SettingsSection id={`${id}-card`} title={resolvedTitle} description={description} actions={printAction}>
        {content}
      </SettingsSection>
    );
  }

  if (variant === 'embedded') {
    return (
      <div
        id={`${id}-embedded`}
        className="mt-head rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-tile"
      >
        <div className="flex items-center justify-between gap-toolbar mb-head">
          <div className="flex items-center gap-toolbar text-xs font-semibold text-[rgb(var(--color-text-700))]">
            <HardDrive className="h-3.5 w-3.5 text-[rgb(var(--color-primary-500))]" />
            <span>{resolvedTitle}</span>
          </div>
          {printAction}
        </div>
        {content}
      </div>
    );
  }

  return (
    <BentoTile
      id={`${id}-tile`}
      title={resolvedTitle}
      icon={<HardDrive className="h-4 w-4" />}
      action={printAction}
    >
      {content}
    </BentoTile>
  );
}

export default HolderEquipmentSection;
