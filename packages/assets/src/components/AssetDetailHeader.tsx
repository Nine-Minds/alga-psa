import { useAssetSurfaceControls } from '../context/AssetSurfaceAccessContext';
import React, { useCallback, useEffect, useState, useTransition } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { assetListHref, withReturnFilters } from '../lib/returnFilters';
import { useSWRConfig } from 'swr';
import Link from 'next/link';
import {
  Building2,
  Edit,
  MapPin,
  Power,
  Printer,
  RefreshCw,
  Tag,
  Trash2,
} from 'lucide-react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { usePrintAction } from '@alga-psa/ui/components/PrintButton';
import { PageActions, RecordHeading, type PageAction } from '@alga-psa/ui/components/RecordPage';
import { LabelPrintDialog } from '@alga-psa/ui/components/labels/LabelPrintDialog';
import BackNav from '@alga-psa/ui/components/BackNav';
import { DeleteEntityDialog, useClientDrawer } from '@alga-psa/ui';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { StatusBadge } from './shared/StatusBadge';
import { useAssetTypeLabel } from './shared/useAssetTypeOptions';
import type { Asset, DeletionValidationResult } from '@alga-psa/types';
import { useAssetCrossFeature } from '../context/AssetCrossFeatureContext';
import { RemoteAccessButton } from './RemoteAccessButton';
import { hasRemoteAccessLinks } from '../actions/remoteAccessLinkActions';
import { getRmmProviderDisplayName } from '../lib/rmmProviderDisplay';
import { deleteAsset } from '../actions/assetActions';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface AssetDetailHeaderProps {
  asset: Asset;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  /** Sends a reboot command through the asset's RMM after the user confirms. */
  onReboot?: () => Promise<void> | void;
  isRebooting?: boolean;
  /**
   * Opens the detail page's focus drawer on the Edit view. Falls back to the
   * /msp/assets/[id]/edit route when absent, so the header still works on its
   * own (and that route remains valid for deep links).
   */
  onEdit?: () => void;
}

export const AssetDetailHeader: React.FC<AssetDetailHeaderProps> = ({ 
  asset,
  onRefresh,
  isRefreshing,
  onReboot,
  isRebooting,
  onEdit
}) => {
  const [hasTemplateLinks, setHasTemplateLinks] = useState(false);
  useEffect(() => { void hasRemoteAccessLinks().then((result) => setHasTemplateLinks(result === true)).catch(() => setHasTemplateLinks(false)); }, []);
  const { t } = useTranslation('msp/assets');
  const router = useRouter();
  // The list's state, as the link to this record carried it; handed on to the edit page and back to the list.
  const returnFilters = useSearchParams()?.get('returnFilters') ?? null;
  const [isTicketDialogOpen, setIsTicketDialogOpen] = useState(false);
  const [isPrintLabelOpen, setIsPrintLabelOpen] = useState(false);
  const [isRebootDialogOpen, setIsRebootDialogOpen] = useState(false);
  const { mutate } = useSWRConfig();
  const { renderQuickAddTicket } = useAssetCrossFeature();
  // What the server's seat authority closes for this user: those controls are left out, not disabled.
  const { canUpdate, canDelete, canRemoteAccess, canRunRmmCommands, canRefreshRmm } = useAssetSurfaceControls();
  // Provided by MspClientDrawerProvider on every /msp route; a link where it is absent.
  const clientDrawer = useClientDrawer();
  const typeLabel = useAssetTypeLabel([asset.asset_type]);
  const { triggerPrint, isPreparing: isPreparingPrint } = usePrintAction();
  // Determine badge status
  const badgeStatus = asset.agent_status || 'unknown';

  const handleTicketAdded = () => {
    mutate(['asset', asset.asset_id, 'tickets']);
  };

  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const [isDeletePending, startDeleteTransition] = useTransition();

  const resetDeleteState = useCallback(() => {
    setIsDeleteDialogOpen(false);
    setDeleteValidation(null);
    setIsDeleteValidating(false);
    setIsDeleteProcessing(false);
  }, []);

  const openDeleteDialog = useCallback(async () => {
    setIsDeleteDialogOpen(true);
    setIsDeleteValidating(true);
    try {
      const result = await preCheckDeletion('asset', asset.asset_id);
      setDeleteValidation(result);
    } catch (error) {
      console.error('Failed to validate asset deletion:', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('deleteAssetButton.errors.validationFailed', {
          defaultValue: 'Failed to validate deletion. Please try again.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteValidating(false);
    }
  }, [asset.asset_id, t]);

  const handleConfirmDelete = useCallback(() => {
    startDeleteTransition(async () => {
      try {
        setIsDeleteProcessing(true);
        const result = await deleteAsset(asset.asset_id);
        if (!result.success) {
          setDeleteValidation(result);
          return;
        }
        resetDeleteState();
        router.push(assetListHref(returnFilters));
      } catch (err) {
        console.error('Failed to delete asset:', err);
        setDeleteValidation({
          canDelete: false,
          code: 'VALIDATION_FAILED',
          message: t('deleteAssetButton.errors.deleteFailed', {
            defaultValue: 'Failed to delete asset. Please try again.'
          }),
          dependencies: [],
          alternatives: []
        });
      } finally {
        setIsDeleteProcessing(false);
      }
    });
  }, [asset.asset_id, resetDeleteState, returnFilters, router, t]);

  const client = asset.client;
  const secondary: PageAction[] = [
    {
      id: 'asset-print-label-button',
      label: t('assetDetailHeader.actions.printLabel', { defaultValue: 'Print asset label' }),
      icon: Tag,
      onSelect: () => setIsPrintLabelOpen(true),
    },
    {
      id: 'asset-detail-print-button',
      label: t('assetDetailHeader.actions.printPage', { defaultValue: 'Print page' }),
      icon: Printer,
      onSelect: () => void triggerPrint(),
      disabled: isPreparingPrint,
    },
  ];
  if (asset.rmm_provider && canRefreshRmm) {
    secondary.push({
      id: 'refresh-asset-action',
      label: isRefreshing
        ? t('assetDetailHeader.actions.refreshing', { defaultValue: 'Refreshing...' })
        : t('assetDetailHeader.actions.refreshData', { defaultValue: 'Refresh data' }),
      icon: RefreshCw,
      onSelect: onRefresh,
      disabled: isRefreshing,
    });
  }
  if (asset.rmm_provider && canRunRmmCommands) {
    secondary.push({
      id: 'reboot-device-action',
      label: isRebooting
        ? t('assetDetailHeader.actions.rebooting', { defaultValue: 'Rebooting...' })
        : t('assetDetailHeader.actions.rebootDevice', { defaultValue: 'Reboot device' }),
      icon: Power,
      onSelect: () => setIsRebootDialogOpen(true),
      disabled: !onReboot || isRebooting,
    });
  }
  if (canUpdate) {
    secondary.push({
      id: 'edit-asset-action',
      label: t('assetDetailHeader.actions.editAsset', { defaultValue: 'Edit asset' }),
      icon: Edit,
      onSelect: () => (onEdit ? onEdit() : router.push(withReturnFilters(`/msp/assets/${asset.asset_id}/edit`, returnFilters))),
    });
  }
  if (canDelete) {
    secondary.push({
      id: 'delete-asset-action',
      label: t('assetDetailHeader.actions.deleteAsset', { defaultValue: 'Delete asset' }),
      icon: Trash2,
      onSelect: () => { void openDeleteDialog(); },
      destructive: true,
    });
  }
  secondary.push({
    id: 'create-ticket-header-btn',
    label: t('assetDetailHeader.actions.createTicket', { defaultValue: 'Add ticket' }),
    create: true,
    onSelect: () => setIsTicketDialogOpen(true),
  });

  return (
    <>
      <div data-print-hide>
        <RecordHeading
          back={<BackNav href="/msp/assets" backTo="assets" />}
          title={asset.name}
          badges={(
            <>
              {asset.rmm_provider && (
                <StatusBadge
                  status={badgeStatus}
                  provider={getRmmProviderDisplayName(asset.rmm_provider)}
                  size="md"
                />
              )}
              <Badge variant="default-muted">{typeLabel(asset.asset_type)}</Badge>
            </>
          )}
          actions={(
            <PageActions
              id="asset-actions"
              secondary={secondary}
              primary={canRemoteAccess ? (
                <RemoteAccessButton asset={asset} variant="default" size="default" hasTemplateLinks={hasTemplateLinks} surface="asset-header" />
              ) : null}
            />
          )}
        />
        <div id="asset-facts" className="mb-block flex min-w-0 flex-wrap items-center gap-x-block gap-y-fact text-sm text-[rgb(var(--color-text-500))]">
          <span>{t('assetDetailHeader.assetTag', { defaultValue: 'Asset tag: {{tag}}', tag: asset.asset_tag })}</span>
          {asset.serial_number ? <span>SN <span className="font-identifier">{asset.serial_number}</span></span> : null}
          {client ? (clientDrawer ? (
            <button
              id="asset-bento-client"
              type="button"
              onClick={() => void clientDrawer.openClientDrawer(client.client_id)}
              className="inline-flex items-center gap-label hover:underline"
            >
              <Building2 className="h-3.5 w-3.5" />
              {client.client_name}
            </button>
          ) : (
            <Link id="asset-bento-client" href={`/msp/clients/${client.client_id}`} className="inline-flex items-center gap-label hover:underline">
              <Building2 className="h-3.5 w-3.5" />
              {client.client_name}
            </Link>
          )) : null}
          {asset.location ? (
            <span className="inline-flex items-center gap-label"><MapPin className="h-3.5 w-3.5" />{asset.location}</span>
          ) : null}
        </div>
      </div>

      {isPrintLabelOpen && (
        <LabelPrintDialog
          isOpen={isPrintLabelOpen}
          onClose={() => setIsPrintLabelOpen(false)}
          labelClass="asset-identity"
          ids={[asset.asset_id]}
          idPrefix="asset-print-label"
        />
      )}

      {renderQuickAddTicket({
        open: isTicketDialogOpen,
        onOpenChange: setIsTicketDialogOpen,
        onTicketAdded: handleTicketAdded,
        prefilledClient: asset.client_id ? {
          id: asset.client_id,
          name: asset.client?.client_name || t('assetDetailHeader.values.unknownClient', {
            defaultValue: 'Unknown client'
          })
        } : undefined,
        assetId: asset.asset_id,
        assetName: asset.name,
      })}

      <DeleteEntityDialog
        id={`delete-asset-dialog-${asset.asset_id}`}
        isOpen={isDeleteDialogOpen}
        onClose={resetDeleteState}
        onConfirmDelete={handleConfirmDelete}
        entityName={asset.name || t('deleteAssetButton.entityNameFallback', {
          defaultValue: 'this asset'
        })}
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing || isDeletePending}
      />

      <ConfirmationDialog
        id={`reboot-device-dialog-${asset.asset_id}`}
        isOpen={isRebootDialogOpen}
        onClose={() => setIsRebootDialogOpen(false)}
        onConfirm={async () => {
          setIsRebootDialogOpen(false);
          await onReboot?.();
        }}
        title={t('assetDetailHeader.reboot.title', { defaultValue: 'Reboot device?' })}
        message={t('assetDetailHeader.reboot.message', {
          defaultValue: '{{name}} will restart immediately through {{provider}}. Anyone signed in will lose unsaved work.',
          name: asset.name,
          provider: getRmmProviderDisplayName(asset.rmm_provider),
        })}
        confirmLabel={t('assetDetailHeader.reboot.confirm', { defaultValue: 'Reboot now' })}
        isConfirming={isRebooting}
      />
    </>
  );
};
