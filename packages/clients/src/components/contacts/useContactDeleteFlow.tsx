'use client';

import React, { useCallback, useState } from 'react';
import toast from 'react-hot-toast';
import type { DeletionValidationResult, IContact } from '@alga-psa/types';
import {
  deleteContact,
  deleteOrphanedPhoneTypes,
  getContactLastUsagePhoneTypes,
  updateContact,
} from '@alga-psa/clients/actions';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface UseContactDeleteFlowOptions {
  /** Prefix for the dialog ids, so two lists on one screen stay distinct. */
  idPrefix?: string;
  onDeleted: (contactId: string) => void;
  /** The delete dialog's "mark inactive instead" alternative succeeded. */
  onDeactivated: (contact: IContact) => void;
}

/**
 * Contact deletion shared by every contact list: dependency pre-check, the
 * mark-inactive alternative, and the follow-up prompt for custom phone types
 * the deleted contact was the last to use.
 */
export function useContactDeleteFlow({ idPrefix, onDeleted, onDeactivated }: UseContactDeleteFlowOptions) {
  const { t } = useTranslation('msp/contacts');
  const dialogId = (name: string) => (idPrefix ? `${idPrefix}-${name}` : name);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [contactToDelete, setContactToDelete] = useState<IContact | null>(null);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const [lastUsagePhoneTypes, setLastUsagePhoneTypes] = useState<Array<{ contact_phone_type_id: string; label: string }>>([]);

  const runDeleteValidation = useCallback(async (contactId: string) => {
    setIsDeleteValidating(true);
    try {
      const result = await preCheckDeletion('contact', contactId);
      setDeleteValidation(result);
    } catch (error) {
      console.error('Failed to validate contact deletion:', error);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('contactsPage.deleteValidationError', {
          defaultValue: 'Failed to validate deletion. Please try again.'
        }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteValidating(false);
    }
  }, [t]);

  const requestDelete = useCallback((contact: IContact) => {
    setContactToDelete(contact);
    setIsDeleteDialogOpen(true);
    void runDeleteValidation(contact.contact_name_id);
  }, [runDeleteValidation]);

  const resetDeleteState = () => {
    setIsDeleteDialogOpen(false);
    setContactToDelete(null);
    setDeleteValidation(null);
  };

  const confirmDelete = async () => {
    if (!contactToDelete) return;

    setIsDeleteProcessing(true);
    try {
      // Check for last-usage custom phone types before deleting
      const lastUsageTypes = await getContactLastUsagePhoneTypes(contactToDelete.contact_name_id);

      const result = await deleteContact(contactToDelete.contact_name_id);

      if (result.success) {
        onDeleted(contactToDelete.contact_name_id);

        resetDeleteState();
        toast.success(
          t('contactsPage.deleteSuccess', {
            defaultValue: '{{name}} has been deleted successfully.',
            name: contactToDelete.full_name
          })
        );

        if (lastUsageTypes.length > 0) {
          setLastUsagePhoneTypes(lastUsageTypes);
        }
      } else {
        setDeleteValidation(result);
      }
    } catch (err) {
      handleError(
        err,
        t('contactsPage.deleteError', {
          defaultValue: 'Failed to delete contact. Please try again.'
        })
      );
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const handleMarkContactInactive = async () => {
    if (!contactToDelete) return;

    try {
      const updatedContact = await updateContact({
        ...contactToDelete,
        is_inactive: true
      });
      if (isReturnedActionError(updatedContact)) {
        handleError(updatedContact);
        return;
      }

      onDeactivated(updatedContact as IContact);

      resetDeleteState();
      toast.success(
        t('contactsPage.markInactiveSuccess', {
          defaultValue: '{{name}} has been marked as inactive successfully.',
          name: contactToDelete.full_name
        })
      );
    } catch (error: any) {
      handleError(
        error,
        t('contactsPage.markInactiveError', {
          defaultValue: 'An error occurred while marking the contact as inactive. Please try again.'
        })
      );
    }
  };

  const handleDeleteAlternativeAction = async (action: string) => {
    if (action !== 'deactivate') {
      return;
    }

    setIsDeleteProcessing(true);
    try {
      await handleMarkContactInactive();
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const handleConfirmDeletePhoneTypes = async () => {
    try {
      const labels = lastUsagePhoneTypes.map(type => type.label);
      await deleteOrphanedPhoneTypes(labels);
    } catch (err) {
      console.error('Error deleting orphaned phone types:', err);
    }
    setLastUsagePhoneTypes([]);
  };

  const handleKeepPhoneTypes = () => {
    setLastUsagePhoneTypes([]);
  };

  const dialogs = (
    <>
      <DeleteEntityDialog
        id={dialogId('delete-contact-dialog')}
        isOpen={isDeleteDialogOpen}
        onClose={resetDeleteState}
        onConfirmDelete={confirmDelete}
        onAlternativeAction={handleDeleteAlternativeAction}
        entityName={
          contactToDelete?.full_name
          || t('contactsPage.thisContact', { defaultValue: 'this contact' })
        }
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing}
      />

      <ConfirmationDialog
        id={dialogId('last-usage-phone-types-dialog')}
        isOpen={lastUsagePhoneTypes.length > 0}
        onClose={handleKeepPhoneTypes}
        onConfirm={handleConfirmDeletePhoneTypes}
        onCancel={handleKeepPhoneTypes}
        title={t('contactsPage.lastPhoneTypeUsage.title', {
          defaultValue: 'Last Phone Type Usage'
        })}
        message={t('contactsPage.lastPhoneTypeUsage.message', {
          defaultValue:
            'The following custom phone types are no longer used by any contact: {{labels}}. Delete the type definitions, or keep them for future use?',
          count: lastUsagePhoneTypes.length,
          labels: lastUsagePhoneTypes.map(type => `"${type.label}"`).join(', ')
        })}
        confirmLabel={t('contactsPage.lastPhoneTypeUsage.deleteType', {
          defaultValue: 'Delete Type'
        })}
        thirdButtonLabel={t('contactsPage.lastPhoneTypeUsage.keepType', {
          defaultValue: 'Keep Type'
        })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
      />
    </>
  );

  return { requestDelete, dialogs };
}
