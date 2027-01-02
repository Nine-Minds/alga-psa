'use client';

import React, { useState } from 'react';
import { X } from 'lucide-react';
import { isValidEmail } from '@alga-psa/core';
import {
  INVOICE_COPY_RECIPIENT_LIMIT,
  normalizeCopyAddress,
  planInvoiceCopyGroupFill,
  type InvoiceCopyRecipientInput,
} from '@alga-psa/shared/billingClients/invoiceCopyRecipientRules';
import type { InvoiceCopyRecipientRow } from '@alga-psa/shared/billingClients/invoiceCopyRecipients';
import type { IContact } from '@alga-psa/types';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { InvoiceCopyRecipientCandidate } from '../../actions/invoiceCopyRecipientActions';
import type { InvoiceCopyGroup } from './loadInvoiceCopyGroups';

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
  /** Contact groups whose members can be copied into the list; without any, the option is not shown. */
  groups?: InvoiceCopyGroup[];
  onChange: (recipients: InvoiceCopyRecipientRow[]) => void;
  /** Shown while the list is empty. */
  emptyHint?: string;
  /** Nobody to address the invoice to, so these copies would not go out either; a warning says so. */
  noMainRecipient?: boolean;
  /** Shows the list without the controls that change it. */
  disabled?: boolean;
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
  groups = [],
  onChange,
  emptyHint,
  noMainRecipient = false,
  disabled = false,
}: InvoiceCopyRecipientsFieldProps) {
  const { t } = useTranslation('msp/clients');
  const { t: tContacts } = useTranslation('msp/contacts');
  const [adding, setAdding] = useState<'contact' | 'address' | 'group' | null>(null);
  const [contactId, setContactId] = useState('');
  const [contactAddress, setContactAddress] = useState(PRIMARY);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [groupId, setGroupId] = useState('');
  const [groupResult, setGroupResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isFull = recipients.length >= INVOICE_COPY_RECIPIENT_LIMIT;
  const contact = candidates.find((candidate) => candidate.contact_name_id === contactId);
  const additional = contact?.additional_email_addresses ?? [];

  const open = (panel: 'contact' | 'address' | 'group') => {
    setGroupResult(null);
    setAdding(panel);
  };

  const close = () => {
    setAdding(null);
    setGroupId('');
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

  // A one-time copy: the rows are ordinary contact rows and nothing about the group is kept.
  const addGroup = () => {
    const group = groups.find((candidate) => candidate.group_id === groupId);
    if (!group) {
      setError(t('invoiceCopyRecipients.chooseGroup', { defaultValue: 'Choose a group.' }));
      return;
    }
    const fill = planInvoiceCopyGroupFill(recipients, group.members);
    if (fill.fits === false) {
      setError(t('invoiceCopyRecipients.groupDoesNotFit', {
        count: fill.wouldAdd,
        free: fill.free,
        limit: INVOICE_COPY_RECIPIENT_LIMIT,
        defaultValue: 'This group would add {{count}} people, but there is room for only {{free}} more. The list can hold {{limit}} people. Nobody was added.',
      }));
      return;
    }
    if (fill.add.length > 0) {
      const stamp = Date.now();
      onChange([...recipients, ...fill.add.map((member, index): InvoiceCopyRecipientRow => ({
        recipientId: `new-${stamp}-${recipients.length + index}`,
        kind: 'contact',
        contactNameId: member.contact_name_id,
        contactEmailAddress: null,
        name: member.full_name,
        email: member.email,
        status: 'send',
      }))]);
    }
    close();
    setGroupResult(group.members.length === 0
      ? t('invoiceCopyRecipients.groupEmpty', { defaultValue: 'This group has no members.' })
      : [
          t('invoiceCopyRecipients.groupAdded', { count: fill.add.length, defaultValue: '{{count}} added' }),
          fill.alreadyListed > 0 && t('invoiceCopyRecipients.groupAlreadyListed', {
            count: fill.alreadyListed, defaultValue: '{{count}} already in the list',
          }),
          fill.leftOut > 0 && t('invoiceCopyRecipients.groupLeftOut', {
            count: fill.leftOut, defaultValue: '{{count}} left out (inactive or no valid email)',
          }),
        ].filter(Boolean).join(', '));
  };

  const confirmAdd = { contact: addContact, address: addAddress, group: addGroup };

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
    <div id={id} className="space-y-field">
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
            <li key={row.recipientId} className="flex items-center justify-between gap-toolbar px-tile-x py-list-row">
              <div className="min-w-0 text-sm">
                <span className="font-medium text-[rgb(var(--color-text-900))]">{row.name || row.email}</span>
                {row.name && row.email && (
                  <span className="ml-toolbar break-all text-[rgb(var(--color-text-500))]">{row.email}</span>
                )}
                {row.skipReason && (
                  <p className="text-xs text-[rgb(var(--color-text-500))]">{skipText(row.skipReason)}</p>
                )}
              </div>
              <Button
                id={`${id}-remove-${index}`}
                variant="ghost"
                size="icon"
                aria-label={t('invoiceCopyRecipients.remove', {
                  name: row.name || row.email || '',
                  defaultValue: 'Remove {{name}}',
                })}
                onClick={() => onChange(recipients.filter((existing) => existing.recipientId !== row.recipientId))}
                disabled={disabled}
              >
                <X className="h-4 w-4" />
              </Button>
            </li>
          ))}
        </ul>
      ) : emptyHint ? (
        <p className="text-sm text-[rgb(var(--color-text-500))]">{emptyHint}</p>
      ) : null}

      {noMainRecipient && recipients.length > 0 && (
        <Alert id={`${id}-no-main-recipient`} variant="warning">
          <AlertDescription>
            {t('invoiceCopyRecipients.noMainRecipient', {
              defaultValue: 'These people only get copies. Choose a billing contact or enter a billing email, otherwise invoices cannot be emailed.',
            })}
          </AlertDescription>
        </Alert>
      )}

      {adding === 'contact' && (
        <div className="grid gap-field md:grid-cols-2">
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
        <div className="grid gap-field md:grid-cols-2">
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

      {adding === 'group' && (
        <div>
          <CustomSelect
            id={`${id}-group`}
            containerClassName="mb-0"
            label={t('invoiceCopyRecipients.group', { defaultValue: 'Contact group' })}
            placeholder={t('invoiceCopyRecipients.selectGroup', { defaultValue: 'Select a contact group' })}
            value={groupId}
            onValueChange={(value) => {
              setGroupId(value);
              setError(null);
            }}
            options={groups.map((group) => ({
              value: group.group_id,
              label: t('invoiceCopyRecipients.groupOption', {
                name: group.name,
                count: group.members.length,
                defaultValue: '{{name}} ({{count}} members)',
              }),
            }))}
          />
          <p id={`${id}-group-help`} className="mt-help text-xs text-[rgb(var(--color-text-500))]">
            {t('invoiceCopyRecipients.groupHelp', {
              defaultValue: "The group's current members are copied into the list once. People who join the group later are not added by themselves.",
            })}
          </p>
        </div>
      )}

      {groupResult && (
        <p id={`${id}-group-result`} role="status" className="text-sm text-[rgb(var(--color-text-700))]">{groupResult}</p>
      )}

      {error && <p id={`${id}-error`} role="alert" className="text-sm text-destructive">{error}</p>}

      {disabled ? null : adding ? (
        <div className="flex gap-toolbar">
          <Button
            id={`${id}-confirm-add`}
            size="sm"
            variant="secondary"
            onClick={confirmAdd[adding]}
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
        <div className="flex flex-wrap gap-toolbar">
          <CreateButton
            id={`${id}-add-contact`}
            size="sm"
            variant="outline"
            onClick={() => open('contact')}
            label={t('invoiceCopyRecipients.addContact', { defaultValue: 'Add contact' })}
          />
          <CreateButton id={`${id}-add-address`} size="sm" variant="outline" onClick={() => open('address')} label={t('invoiceCopyRecipients.addAddress', { defaultValue: 'Add address' })} />
          {groups.length > 0 && (
            <CreateButton id={`${id}-add-group`} size="sm" variant="outline" onClick={() => open('group')} label={t('invoiceCopyRecipients.addGroup', { defaultValue: 'Add group' })} />
          )}
        </div>
      )}
    </div>
  );
}

export default InvoiceCopyRecipientsField;
