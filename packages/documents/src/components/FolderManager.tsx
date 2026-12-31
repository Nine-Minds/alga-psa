'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { FolderPlus } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface FolderManagerProps {
  open: boolean;
  onClose: () => void;
  currentFolder: string | null;
  onFolderCreated: (folderPath: string) => void;
}

export default function FolderManager({
  open,
  onClose,
  currentFolder,
  onFolderCreated
}: FolderManagerProps) {
  const [folderName, setFolderName] = useState('');
  const { t } = useTranslation('common');

  function handleCreate() {
    if (!folderName.trim()) return;

    const newPath = currentFolder
      ? `${currentFolder}/${folderName.trim()}`
      : `/${folderName.trim()}`;

    onFolderCreated(newPath);
    setFolderName('');
    onClose();
  }

  const footer = (
    <FormActions
      id="folder-manager"
      form="folder-manager-form"
      mode="create"
      cancelId="folder-cancel-button"
      saveId="folder-create-button"
      onCancel={onClose}
    />
  );

  return (
    <Dialog title={t('documents.folderManager.title', 'Create new folder')} isOpen={open} onClose={onClose} footer={footer}>
      <DialogContent>
        <Form id="folder-manager-form" onSubmit={() => void (handleCreate)()}>

        <div className="space-y-field">
          <FormField label={t('documents.folderManager.nameLabel', 'Folder name')} required error={!folderName.trim() ? t('common:form.missing.enterValue') : null}>
            <Input
              id="folder-name-input"
              value={folderName}
              onChange={(e) => setFolderName(e.target.value)}
              placeholder={t('documents.folderManager.namePlaceholder', 'Enter folder name')}
              onKeyPress={(e) => e.key === 'Enter' && handleCreate()}
            />
          </FormField>

          {currentFolder && (
            <div className="text-sm text-gray-500">
              {t('documents.folderManager.willCreateIn', {
                folder: currentFolder,
                defaultValue: `Will be created in: ${currentFolder}`
              })}
            </div>
          )}
        </div>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
