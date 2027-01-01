// src/components/DeleteWorkflowButton.tsx
'use client';

import React, { useState } from 'react';
import styles from '@/app/msp/workflows/Workflows.module.css';
import Popup from './Popup';
import { useRouter } from 'next/navigation';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface DeleteWorkflowButtonProps {
  workflowId: number;
}

const DeleteWorkflowButton: React.FC<DeleteWorkflowButtonProps> = ({ workflowId }) => {
  const { t } = useTranslation('msp/workflows');
  const [isDeletePopupOpen, setIsDeletePopupOpen] = useState(false);
  const router = useRouter();

  const handleDeleteClick = () => {
    setIsDeletePopupOpen(true);
  };

  const handleDeleteConfirm = async () => {
    try {
      const response = await fetch(`/api/workflows/${workflowId}`, {
        method: 'DELETE',
      });

      if (response.ok) {
        setIsDeletePopupOpen(false);
        // Refresh the page to show updated workflow list
        router.refresh();
      } else {
        console.error('Failed to delete workflow');
      }
    } catch (error) {
      console.error('Error deleting workflow:', error);
    }
  };

  return (
    <>
      <button
        className={styles.deleteButton}
        onClick={handleDeleteClick}
      >
        {/* i18n-literal: unused screen */}
        Delete
      </button>

      <Popup
        isOpen={isDeletePopupOpen}
        onClose={() => setIsDeletePopupOpen(false)}
        title={t('flow.delete.confirmTitle')}
      >
        <p>{t('flow.delete.confirmMessage')}</p>
        <div className={styles.popupButtons}>
          <button className={styles.cancelButton} onClick={() => setIsDeletePopupOpen(false)}>
            {/* i18n-literal: unused screen */}
            Cancel
          </button>
          <button className={styles.confirmButton} onClick={handleDeleteConfirm}>
            {/* i18n-literal: unused screen */}
            Confirm
          </button>
        </div>
      </Popup>
    </>
  );
};

export default DeleteWorkflowButton;
