'use client';

import { FormField } from '@alga-psa/ui/components/FormField';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import React, { useEffect, useState } from 'react';
import { toast } from 'react-hot-toast';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IContact, IMarketingSequence } from '@alga-psa/types';
import { enrollContactInSequence } from '../actions/sequenceActions';

/** Enroll a single contact into a sequence. */
export function EnrollContactDialog({
  sequence,
  contacts,
  isOpen,
  onClose,
  onCompleted,
}: {
  sequence: IMarketingSequence | null;
  contacts: IContact[];
  isOpen: boolean;
  onClose: () => void;
  onCompleted: () => void;
}): React.ReactElement {
  const { t } = useTranslation('msp/core');
  const [contactId, setContactId] = useState('');
  const submitting = React.useRef(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isOpen) setContactId('');
  }, [isOpen]);

  const submit = async () => {
    if (submitting.current || !sequence || !contactId) return;
    submitting.current = true;
    setSaving(true);
    try {
      await enrollContactInSequence(sequence.sequence_id, { contact_id: contactId });
      toast.success(t('marketing.sequences.toast.enrolled', 'Contact enrolled'));
      onClose();
      onCompleted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <Dialog
      id="marketing-enroll-contact-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('marketing.sequences.enrollDialog.title', 'Enroll contact')}
      footer={
        <FormActions
          id="enroll-contact-dialog"
          form="enroll-contact-dialog-form"
          mode="create"
          saveLabel={t('marketing.sequences.enrollDialog.submit', 'Enroll')}
          cancelId="marketing-enroll-contact-cancel"
          saveId="marketing-enroll-contact-submit"
          onCancel={onClose}
          isSaving={saving}
        />
      }
    >
      <Form id="enroll-contact-dialog-form" onSubmit={() => void submit()}>
        <FormField label={t('marketing.sequences.enrollDialog.contact', 'Contact')} required error={contactId ? null : t('common:form.missing.selectItem')}>
          <ContactPicker
            id="marketing-enroll-contact-picker"
            contacts={contacts}
            value={contactId}
            onValueChange={setContactId}
            placeholder={t('marketing.sequences.enrollDialog.contactPlaceholder', 'Select a contact…')}
            buttonWidth="full"
          />
        </FormField>
      </Form>
    </Dialog>
  );
}
