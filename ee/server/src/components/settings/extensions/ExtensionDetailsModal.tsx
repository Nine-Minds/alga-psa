/**
 * Extension Details Modal Component
 * 
 * Modal for viewing detailed extension information
 */
'use client';

import React, { useState } from 'react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ExtensionUI {
  id: string;
  name: string;
  description: string;
  version: string;
  author: string;
  isEnabled: boolean;
  createdAt: Date;
  updatedAt: Date;
  tenantId: string;
}

interface ExtensionDetailsModalProps {
  extension: ExtensionUI | null;
  isOpen: boolean;
  onClose: () => void;
  onToggle?: (id: string, currentStatus: boolean) => void;
  onRemove?: (id: string) => void;
}

export default function ExtensionDetailsModal({
  extension,
  isOpen,
  onClose,
  onToggle,
  onRemove
}: ExtensionDetailsModalProps) {
  const { t } = useTranslation('msp/extensions');
  const [showRemoveConfirm, setShowRemoveConfirm] = useState(false);

  if (!isOpen || !extension) return null;

  return (
    <>
      <Dialog
        id="extension-details"
        isOpen
        onClose={onClose}
        title={extension.name}
        footer={
          <>
            <Button
              id="extension-details-settings-btn"
              variant="outline"
              onClick={() => alert(t('detailsModal.settingsComingSoon'))}
            >
              {t('detailsModal.settings')}
            </Button>
            {onToggle && (
              <Button
                id="extension-details-toggle-btn"
                variant="outline"
                onClick={() => onToggle(extension.id, extension.isEnabled)}
              >
                {extension.isEnabled ? t('detailsModal.disable') : t('detailsModal.enable')}
              </Button>
            )}
            {onRemove && (
              <Button
                id="extension-details-remove-btn"
                variant="destructive"
                onClick={() => setShowRemoveConfirm(true)}
              >
                {t('detailsModal.remove')}
              </Button>
            )}
          </>
        }
      >
        <div className="grid grid-cols-1 gap-y-field gap-x-field sm:grid-cols-6">
          <div className="sm:col-span-6">
            <label className="block text-sm font-medium text-gray-700">{t('detailsModal.description')}</label>
            <p className="mt-label text-sm text-gray-900">{extension.description}</p>
          </div>
          <div className="sm:col-span-2">
            <label className="block text-sm font-medium text-gray-700">{t('detailsModal.version')}</label>
            <p className="mt-label text-sm text-gray-900">{extension.version}</p>
          </div>
          <div className="sm:col-span-2">
            <label className="block text-sm font-medium text-gray-700">{t('detailsModal.author')}</label>
            <p className="mt-label text-sm text-gray-900">{extension.author || t('detailsModal.unknownAuthor')}</p>
          </div>
          <div className="sm:col-span-2">
            <label className="block text-sm font-medium text-gray-700">{t('detailsModal.status')}</label>
            <div className="mt-label">
              <Badge variant={extension.isEnabled ? 'success' : 'secondary'}>
                {extension.isEnabled ? t('detailsModal.enabled') : t('detailsModal.disabled')}
              </Badge>
            </div>
          </div>
          <div className="sm:col-span-3">
            <label className="block text-sm font-medium text-gray-700">{t('detailsModal.created')}</label>
            <p className="mt-label text-sm text-gray-900">{extension.createdAt.toLocaleDateString()}</p>
          </div>
          <div className="sm:col-span-3">
            <label className="block text-sm font-medium text-gray-700">{t('detailsModal.lastUpdated')}</label>
            <p className="mt-label text-sm text-gray-900">{extension.updatedAt.toLocaleDateString()}</p>
          </div>
          <div className="sm:col-span-6">
            <label className="block text-sm font-medium text-gray-700">{t('detailsModal.extensionId')}</label>
            <p className="mt-label text-sm text-gray-500 font-identifier">{extension.id}</p>
          </div>
        </div>
      </Dialog>
      <ConfirmationDialog
        isOpen={showRemoveConfirm}
        onClose={() => setShowRemoveConfirm(false)}
        onConfirm={() => {
          setShowRemoveConfirm(false);
          onRemove!(extension.id);
          onClose();
        }}
        title={t('detailsModal.removeTitle')}
        message={t('detailsModal.removeMessage')}
        confirmLabel={t('detailsModal.confirmRemove')}
        cancelLabel={t('detailsModal.cancel')}
        id="remove-extension-modal-confirm"
      />
    </>
  );
}
