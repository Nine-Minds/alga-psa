import { useAssetSurfaceControls } from '../context/AssetSurfaceAccessContext';
import React, { useCallback, useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { useSWRConfig } from 'swr';
import {
  Printer,
  MoreVertical,
  Edit,
  Trash2,
  RefreshCw,
  Power,
} from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { PrintButton } from '@alga-psa/ui/components/PrintButton';
import { LabelPrintDialog } from '@alga-psa/ui/components/labels/LabelPrintDialog';
import BackNav from '@alga-psa/ui/components/BackNav';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { StatusBadge } from './shared/StatusBadge';
import type { Asset, DeletionValidationResult } from '@alga-psa/types';
import { useAssetCrossFeature } from '../context/AssetCrossFeatureContext';
import { RemoteAccessButton } from './RemoteAccessButton';
import { hasRemoteAccessLinks } from '../actions/remoteAccessLinkActions';
import { getRmmProviderDisplayName } from '../lib/rmmProviderDisplay';
import { deleteAsset } from '../actions/assetActions';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { 
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '@alga-psa/ui/components/DropdownMenu';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';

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
  const [isTicketDialogOpen, setIsTicketDialogOpen] = useState(false);
  const [isPrintLabelOpen, setIsPrintLabelOpen] = useState(false);
  const [isRebootDialogOpen, setIsRebootDialogOpen] = useState(false);
  const { mutate } = useSWRConfig();
  const { renderQuickAddTicket } = useAssetCrossFeature();
  // What the server's seat authority closes for this user: those controls are left out, not disabled.
  const { canUpdate, canDelete, canRemoteAccess, canRunRmmCommands, canRefreshRmm } = useAssetSurfaceControls();
  const showRmmGroup = Boolean(asset.rmm_provider) && (canRefreshRmm || canRunRmmCommands);
  const showActionsMenu = showRmmGroup || canUpdate || canDelete;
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
        router.push('/msp/assets');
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
  }, [asset.asset_id, resetDeleteState, router, t]);

  return (
    <>
      <div className="p-4 bg-white border-b border-gray-200">
        <PageHeader
          back={<BackNav href="/msp/assets" backTo="assets" />}
          title={asset.name}
          badges={asset.rmm_provider && (
            <StatusBadge 
              status={badgeStatus} 
              provider={getRmmProviderDisplayName(asset.rmm_provider)} 
              size="md"
            />
          )}
          subtitle={t('assetDetailHeader.assetTag', {
            defaultValue: 'Asset tag: {{tag}}',
            tag: asset.asset_tag
          })}
          actions={
            <div className="flex flex-wrap items-center gap-3" data-print-hide>
              <Button
                id="asset-print-label-button"
                variant="outline"
                className="flex items-center gap-2"
                onClick={() => setIsPrintLabelOpen(true)}
              >
                <Printer className="h-4 w-4" />
                {t('assetDetailHeader.actions.printLabel', { defaultValue: 'Print asset label' })}
              </Button>
              <PrintButton
                id="asset-detail-print-button"
                variant="outline"
                label={t('assetDetailHeader.actions.printPage', { defaultValue: 'Print page' })}
              />
              {isPrintLabelOpen && (
                <LabelPrintDialog
                  isOpen={isPrintLabelOpen}
                  onClose={() => setIsPrintLabelOpen(false)}
                  labelClass="asset-identity"
                  ids={[asset.asset_id]}
                  idPrefix="asset-print-label"
                />
              )}
              <CreateButton 
                id="create-ticket-header-btn"
                variant="outline"
                className="bg-white hover:bg-gray-50 text-gray-700 border-gray-300"
                onClick={() => setIsTicketDialogOpen(true)}
                label={t('assetDetailHeader.actions.createTicket', { defaultValue: 'Add ticket' })}
              />
              {showActionsMenu && <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button 
                    id="asset-actions-btn"
                    variant="outline" 
                    className="bg-white hover:bg-gray-50 text-gray-700 border-gray-300 flex items-center gap-2 px-3"
                  >
                    {t('assetDetailHeader.actions.menu', { defaultValue: 'Actions' })}
                    <MoreVertical size={16} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <div className="px-2 py-1.5 text-sm font-semibold text-gray-900">
                    {t('assetDetailHeader.actions.menu', { defaultValue: 'Actions' })}
                  </div>
                  {showRmmGroup && (
                    <>
                      {canRefreshRmm && (
                        <DropdownMenuItem onClick={onRefresh} disabled={isRefreshing}>
                          <RefreshCw className="mr-2 h-4 w-4" />
                          {isRefreshing
                            ? t('assetDetailHeader.actions.refreshing', { defaultValue: 'Refreshing...' })
                            : t('assetDetailHeader.actions.refreshData', { defaultValue: 'Refresh data' })}
                        </DropdownMenuItem>
                      )}
                      {canRunRmmCommands && (
                        <DropdownMenuItem
                          id="reboot-device-action"
                          disabled={!onReboot || isRebooting}
                          onSelect={() => setIsRebootDialogOpen(true)}
                        >
                          <Power className="mr-2 h-4 w-4" />
                          {isRebooting
                            ? t('assetDetailHeader.actions.rebooting', { defaultValue: 'Rebooting...' })
                            : t('assetDetailHeader.actions.rebootDevice', { defaultValue: 'Reboot device' })}
                        </DropdownMenuItem>
                      )}
                      {(canUpdate || canDelete) && <DropdownMenuSeparator />}
                    </>
                  )}
                  {canUpdate && (
                    <DropdownMenuItem
                      id="edit-asset-action"
                      onSelect={() => (onEdit ? onEdit() : router.push(`/msp/assets/${asset.asset_id}/edit`))}
                    >
                      <Edit className="mr-2 h-4 w-4" />
                      {t('assetDetailHeader.actions.editAsset', { defaultValue: 'Edit asset' })}
                    </DropdownMenuItem>
                  )}
                  {canUpdate && canDelete && <DropdownMenuSeparator />}
                  {canDelete && (
                    <DropdownMenuItem
                      id="delete-asset-action"
                      className="text-red-600 focus:text-red-600"
                      onSelect={() => { void openDeleteDialog(); }}
                    >
                      <Trash2 className="mr-2 h-4 w-4" />
                      {t('assetDetailHeader.actions.deleteAsset', { defaultValue: 'Delete asset' })}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>}
              {canRemoteAccess && <RemoteAccessButton asset={asset} variant="default" hasTemplateLinks={hasTemplateLinks} surface="asset-header" />}
            </div>
          }
        />
      </div>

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
