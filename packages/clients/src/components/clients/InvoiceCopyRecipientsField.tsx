'use client';

import React, { useState } from 'react';
import { Mail, Plus, X } from 'lucide-react';
import { isValidEmail } from '@alga-psa/core';
import {
  INVOICE_COPY_RECIPIENT_LIMIT,
  normalizeCopyAddress,
  type InvoiceCopyRecipientInput,
} from '@alga-psa/shared/billingClients/invoiceCopyRecipientRules';
import type { InvoiceCopyRecipientRow } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import type { IContact } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { InvoiceCopyRecipientCandidate } from '../../actions/invoiceCopyRecipientActions';

/** Select value for the contact's primary email, which is what a contact row uses unless told otherwise. */
const PRIMARY = '__primary__';

export const toCopyRecipientInputs = (rows: InvoiceCopyRecipientRow[]): InvoiceCopyRecipientInput[] =>
  rows.map((row) => row.kind === 'contact'
    ? { contact_name_id: row.contactNameId, contact_email_address: row.contactEmailAddress }
    : { email: row.email, name: row.name });

interface InvoiceCopyRecipientsFieldProps {
  /** Prefix of every element id, since a client page can show several of these lists. */
  id: string;
  clientId: string;
  recipients: InvoiceCopyRecipientRow[];
  candidates: InvoiceCopyRecipientCandidate[];
  onChange: (recipients: InvoiceCopyRecipientRow[]) => void;
  /** Shown while the list is empty. */
  emptyHint?: string;
}

/**
 * "Also send invoices to": the people who get a copy. Edits stay in the parent until it saves; the
 * server repeats every check made here.
 */
export function InvoiceCopyRecipientsField({
  id,
  clientId,
  recipients,
  candidates,
  onChange,
  emptyHint,
}: InvoiceCopyRecipientsFieldProps) {
  const { t } = useTranslation('msp/clients');
  const { t: tContacts } = useTranslation('msp/contacts');
  const [adding, setAdding] = useState<'contact' | 'address' | null>(null);
  const [contactId, setContactId] = useState('');
  const [contactAddress, setContactAddress] = useState(PRIMARY);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);

  const isFull = recipients.length >= INVOICE_COPY_RECIPIENT_LIMIT;
  const contact = candidates.find((candidate) => candidate.contact_name_id === contactId);
  const additional = contact?.additional_email_addresses ?? [];

  const close = () => {
    setAdding(null);
    setContactId('');
    setContactAddress(PRIMARY);
    setName('');
    setEmail('');
    setError(null);
  };

  const skipText = (reason: InvoiceCopyRecipientRow['skipReason']): string => {
    switch (reason) {
      case 'inactive_contact':
        return t('invoiceCopyRecipients.skipped.inactiveContact', { defaultValue: 'Not sent: the contact is inactive' });
      case 'address_removed':
        return t('invoiceCopyRecipients.skipped.addressRemoved', { defaultValue: 'Not sent: the contact no longer has this address' });
      case 'contact_not_on_client':
        return t('invoiceCopyRecipients.skipped.contactNotOnClient', { defaultValue: 'Not sent: the contact is no longer with this client' });
      case 'duplicate':
        return t('invoiceCopyRecipients.skipped.duplicate', { defaultValue: 'Not sent twice: this address is already in the list' });
      default:
        return t('invoiceCopyRecipients.skipped.invalidEmail', { defaultValue: 'Not sent: no valid email address' });
    }
  };

  const add = (row: Omit<InvoiceCopyRecipientRow, 'recipientId'>) => {
    const key = normalizeCopyAddress(row.email);
    const repeated = recipients.some((existing) => key
      ? normalizeCopyAddress(existing.email) === key
      : existing.contactNameId === row.contactNameId && !existing.email);
    if (repeated) {
      setError(t('invoiceCopyRecipients.duplicate', {
        email: row.email ?? row.name ?? '',
        defaultValue: '{{email}} is already in the list.',
      }));
      return;
    }
    onChange([...recipients, { ...row, recipientId: `new-${Date.now()}-${recipients.length}` }]);
    close();
  };

  const addContact = () => {
    if (!contact) {
      setError(t('invoiceCopyRecipients.chooseContact', { defaultValue: 'Choose a contact.' }));
      return;
    }
    const chosen = contactAddress === PRIMARY ? null : contactAddress;
    const address = chosen ?? contact.email ?? null;
    add({
      kind: 'contact',
      contactNameId: contact.contact_name_id,
      contactEmailAddress: chosen,
      name: contact.full_name,
      email: address,
      ...(isValidEmail(address) ? { status: 'send' } : { status: 'skipped', skipReason: 'invalid_email' }),
    });
  };

  const addAddress = () => {
    if (!isValidEmail(email)) {
      setError(t('invoiceCopyRecipients.invalidEmail', { defaultValue: 'Enter a valid email address.' }));
      return;
    }
    add({
      kind: 'address', contactNameId: null, contactEmailAddress: null,
      name: name.trim() || null, email: email.trim(), status: 'send',
    });
  };

  // The billing form around this field submits on Enter; here Enter adds the address instead.
  const addOnEnter = (event: React.KeyboardEvent) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    addAddress();
  };

  const typeLabel = (address: (typeof additional)[number]): string => address.canonical_type
    ? tContacts(`contactEmailAddressesEditor.emailTypes.${address.canonical_type}`, { defaultValue: address.canonical_type })
    : address.custom_type || tContacts('contactEmailAddressesEditor.emailTypes.custom', { defaultValue: 'Custom' });

  return (
    <div id={id} className="space-y-3">
      <div>
        <p className="text-sm font-medium text-[rgb(var(--color-text-700))]">
          {t('invoiceCopyRecipients.label', { defaultValue: 'Also send invoices to' })}
        </p>
        <p className="text-xs text-[rgb(var(--color-text-500))]">
          {t('invoiceCopyRecipients.help', {
            defaultValue: 'These people get a copy of each invoice email and payment receipt. The invoice is still addressed to the billing contact.',
          })}
        </p>
      </div>

      {recipients.length > 0 ? (
        <ul className="divide-y divide-[rgb(var(--color-border-200))] rounded-md border border-[rgb(var(--color-border-200))]">
          {recipients.map((row, index) => (
            <li key={row.recipientId} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0 text-sm">
                <span className="font-medium text-[rgb(var(--color-text-900))]">{row.name || row.email}</span>
                {row.name && row.email && (
                  <span className="ml-2 break-all text-[rgb(var(--color-text-500))]">{row.email}</span>
                )}
                {row.skipReason && (
                  <p className="text-xs text-[rgb(var(--color-text-500))]">{skipText(row.skipReason)}</p>
                )}
              </div>
              <Button
                id={`${id}-remove-${index}`}
                variant="ghost"
                size="sm"
                aria-label={t('invoiceCopyRecipients.remove', {
                  name: row.name || row.email || '',
                  defaultValue: 'Remove {{name}}',
                })}
                onClick={() => onChange(recipients.filter((existing) => existing.recipientId !== row.recipientId))}
              >
                <X className="h-4 w-4" />
              </Button>
            </li>
          ))}
        </ul>
      ) : emptyHint ? (
        <p className="text-sm text-[rgb(var(--color-text-500))]">{emptyHint}</p>
      ) : null}

      {adding === 'contact' && (
        <div className="grid gap-3 md:grid-cols-2">
          <ContactPicker
            id={`${id}-contact`}
            label={t('invoiceCopyRecipients.contact', { defaultValue: 'Contact' })}
            placeholder={t('invoiceCopyRecipients.selectContact', { defaultValue: 'Select a contact' })}
            contacts={candidates as IContact[]}
            clientId={clientId}
            value={contactId}
            onValueChange={(value) => {
              setContactId(value);
              setContactAddress(PRIMARY);
              setError(null);
            }}
          />
          {additional.length > 0 && (
            <CustomSelect
              id={`${id}-contact-address`}
              value={contactAddress}
              onValueChange={(value) => {
                setContactAddress(value);
                setError(null);
              }}
              options={[
                {
                  value: PRIMARY,
                  label: contact?.email
                    ? t('invoiceCopyRecipients.primaryEmail', { email: contact.email, defaultValue: 'Primary email: {{email}}' })
                    : t('invoiceCopyRecipients.noPrimaryEmail', { defaultValue: 'Primary email (none yet)' }),
                },
                ...additional.map((address) => ({
                  value: normalizeCopyAddress(address.email_address),
                  label: `${typeLabel(address)}: ${address.email_address}`,
                })),
              ]}
            />
          )}
        </div>
      )}

      {adding === 'address' && (
        <div className="grid gap-3 md:grid-cols-2">
          <Input
            id={`${id}-name`}
            label={t('invoiceCopyRecipients.name', { defaultValue: 'Name (optional)' })}
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={addOnEnter}
          />
          <Input
            id={`${id}-email`}
            type="email"
            label={t('invoiceCopyRecipients.email', { defaultValue: 'Email' })}
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              setError(null);
            }}
            onKeyDown={addOnEnter}
          />
        </div>
      )}

      {error && <p id={`${id}-error`} role="alert" className="text-sm text-destructive">{error}</p>}

      {adding ? (
        <div className="flex gap-2">
          <Button
            id={`${id}-confirm-add`}
            size="sm"
            variant="secondary"
            onClick={adding === 'contact' ? addContact : addAddress}
          >
            {t('invoiceCopyRecipients.add', { defaultValue: 'Add to list' })}
          </Button>
          <Button id={`${id}-cancel-add`} size="sm" variant="ghost" onClick={close}>
            {t('common.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
        </div>
      ) : isFull ? (
        <p className="text-xs text-[rgb(var(--color-text-500))]">
          {t('invoiceCopyRecipients.full', {
            limit: INVOICE_COPY_RECIPIENT_LIMIT,
            defaultValue: 'The list is full: it can hold {{limit}} people.',
          })}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button id={`${id}-add-contact`} size="sm" variant="outline" onClick={() => setAdding('contact')}>
            <Plus className="mr-1 h-4 w-4" />
            {t('invoiceCopyRecipients.addContact', { defaultValue: 'Add contact' })}
          </Button>
          <Button id={`${id}-add-address`} size="sm" variant="outline" onClick={() => setAdding('address')}>
            <Mail className="mr-1 h-4 w-4" />
            {t('invoiceCopyRecipients.addAddress', { defaultValue: 'Add address' })}
          </Button>
        </div>
      )}
    </div>
  );
}

export default InvoiceCopyRecipientsField;
