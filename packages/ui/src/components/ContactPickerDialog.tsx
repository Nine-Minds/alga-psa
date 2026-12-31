// server/src/components/ui/ContactPickerDialog.tsx
'use client';

import { useTranslation } from '../lib/i18n/client';
import React, { useState, useEffect } from 'react';
import { Search } from 'lucide-react';
import { IContact } from '@alga-psa/types';
import { DataTable } from './DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import { Dialog, DialogContent } from './Dialog';
import { Button } from './Button';
import ContactAvatar from './ContactAvatar';
import { useRegisterUIComponent } from '../ui-reflection/useRegisterUIComponent';
import { DialogComponent, ButtonComponent, FormFieldComponent, AutomationProps } from '../ui-reflection/types';
import { withDataAutomationId } from '../ui-reflection/withDataAutomationId';

interface ContactPickerDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (contact: IContact) => void;
  contacts: IContact[];
  prefilledClientId?: string;
  /** Unique identifier for UI reflection system */
  id?: string;
}

const ContactPickerDialog = ({
  isOpen,
  onClose,
  onSelect,
  contacts,
  prefilledClientId,
  id
}: ContactPickerDialogProps & AutomationProps) => {
  const { t } = useTranslation('common');
  const [searchTerm, setSearchTerm] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [filteredContacts, setFilteredContacts] = useState<IContact[]>([]);

  // Only register dialog and its children with UI reflection system when open
  const updateDialog = useRegisterUIComponent<DialogComponent>({
    type: 'dialog',
    id: (id && isOpen) ? id : '__skip_registration_dialog',
    title: t('dialogs.contactPicker.title'),
    open: true
  });

  // Only register search input when dialog is open
  const updateSearchInput = useRegisterUIComponent<FormFieldComponent>({
    type: 'formField',
    fieldType: 'textField',
    id: (id && isOpen) ? `${id}-search` : '__skip_registration_search',
    label: t('actions.search'),
    value: searchTerm,
    parentId: id
  });

  // Only register cancel button when dialog is open
  const updateCancelButton = useRegisterUIComponent<ButtonComponent>({
    type: 'button',
    id: (id && isOpen) ? `${id}-cancel` : '__skip_registration_cancel',
    label: t('actions.cancel'),
    variant: 'ghost',
    parentId: id
  });

  // Update search input value when it changes
  useEffect(() => {
    if (updateSearchInput) {
      updateSearchInput({ value: searchTerm });
    }
  }, [searchTerm, updateSearchInput]);

  useEffect(() => {
    const filtered = contacts.filter((contact: IContact) => {
      const matchesClient = !prefilledClientId || contact.client_id === prefilledClientId;
      const defaultPhoneNumber = contact.default_phone_number
        || contact.phone_numbers.find((phoneNumber) => phoneNumber.is_default)?.phone_number
        || '';
      const matchesSearch = !searchTerm || (
        contact.full_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        (contact.email?.toLowerCase().includes(searchTerm.toLowerCase()) ?? false) ||
        defaultPhoneNumber.toLowerCase().includes(searchTerm.toLowerCase())
      );
      return matchesClient && matchesSearch;
    });
    setFilteredContacts(filtered);
  }, [contacts, searchTerm, prefilledClientId]);

  const getDefaultPhoneNumber = (contact: IContact): string => (
    contact.default_phone_number
    || contact.phone_numbers.find((phoneNumber) => phoneNumber.is_default)?.phone_number
    || ''
  );

  const columns: ColumnDefinition<IContact>[] = [
    {
      title: t('dialogs.contactPicker.columns.name'),
      dataIndex: 'full_name',
      kind: 'name',
      render: (value, record) => (
        <div className="flex items-center">
          <ContactAvatar
            contactId={record.contact_name_id}
            contactName={record.full_name}
            avatarUrl={record.avatarUrl || null}
            size="xs"
            className="mr-2"
          />
          <span>{value}</span>
        </div>
      ),
    },
    {
      title: t('dialogs.contactPicker.columns.email'),
      dataIndex: 'email',
      kind: 'text',
      keep: 1,
    },
    {
      title: t('dialogs.contactPicker.columns.phone'),
      dataIndex: 'default_phone_number',
      kind: 'identifier',
      keep: 2,
      render: (_, record) => getDefaultPhoneNumber(record),
    },
    {
      title: t('dialogs.contactPicker.columns.action'),
      dataIndex: 'contact_name_id',
      kind: 'actions',
      keep: 'always',
      render: (_, record) => (
        <Button
          onClick={() => {
            onSelect(record);
            onClose();
          }}
          variant="ghost"
          size="sm"
          id={`${id}-select-${record.contact_name_id}`}
        >
          {t('dialogs.contactPicker.select')}
        </Button>
      ),
    },
  ];

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t('dialogs.contactPicker.title')}
      className="max-w-2xl max-h-[80vh] overflow-y-auto"
      id={id || 'contact-picker-dialog'}
    >
      <DialogContent>
          
          <div className="mb-field">
            <div className="flex items-center gap-2 border border-gray-300 rounded-md px-3 py-2">
              <Search size={20} className="text-gray-400" />
              <input
                type="text"
                placeholder={t('dialogs.contactPicker.searchPlaceholder')}
                className="flex-1 outline-none"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                {...withDataAutomationId({ id: id ? `${id}-search` : undefined })}
              />
            </div>
          </div>

          <DataTable
            id="contact-picker-table"
            data={filteredContacts}
            columns={columns}
            pagination={true}
            currentPage={currentPage}
            onPageChange={setCurrentPage}
            pageSize={10}
          />

          <div className="mt-block flex justify-end">
            <Button 
              variant="ghost" 
              onClick={onClose}
              id={`${id}-cancel`}
            >
              {t('actions.cancel')}
            </Button>
          </div>
      </DialogContent>
    </Dialog>
  );
};

export default ContactPickerDialog;
