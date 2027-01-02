'use client';

import React, { useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isValidEmail } from '@alga-psa/core';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import {
  INVOICE_COPY_ONE_OFF_LIMIT,
  buildInvoiceCc,
  normalizeCopyAddress,
  type InvoiceCopy,
  type InvoiceCopyOverrides,
} from '@alga-psa/shared/billingClients/invoiceCopyRecipientRules';

interface InvoiceEmailCopiesProps {
  invoiceId: string;
  toEmail: string;
  copies: InvoiceCopy[];
  overrides: InvoiceCopyOverrides;
  onChange: (overrides: InvoiceCopyOverrides) => void;
  /** Text still in the address input; the dialog sends it too, so it lives there. */
  draft: string;
  onDraftChange: (draft: string) => void;
}

/** Who gets a copy of one invoice, and what the sender changes about that for this send only. */
export function InvoiceEmailCopies({
  invoiceId,
  toEmail,
  copies,
  overrides,
  onChange,
  draft,
  onDraftChange,
}: InvoiceEmailCopiesProps) {
  const { t } = useTranslation('msp/invoicing');
  const [error, setError] = useState<string | null>(null);

  const excluded = overrides.excludeRecipientIds ?? [];
  const extra = overrides.extra ?? [];
  const shown = copies.filter((copy) => !excluded.includes(copy.recipientId));

  const skipText = (reason: InvoiceCopy['skipReason']): string => {
    switch (reason) {
      case 'inactive_contact':
        return t('sendEmail.copies.skipped.inactiveContact', { defaultValue: 'inactive contact' });
      case 'contact_not_on_client':
        return t('sendEmail.copies.skipped.contactNotOnClient', { defaultValue: 'no longer with this client' });
      case 'address_removed':
        return t('sendEmail.copies.skipped.addressRemoved', { defaultValue: 'address removed from contact' });
      case 'same_as_to':
        return t('sendEmail.copies.skipped.sameAsTo', { defaultValue: 'already the main recipient' });
      case 'duplicate':
        return t('sendEmail.copies.skipped.duplicate', { defaultValue: 'already in the list' });
      default:
        return t('sendEmail.copies.skipped.invalidEmail', { defaultValue: 'no valid email' });
    }
  };

  const addAddress = () => {
    const email = draft.trim();
    if (!isValidEmail(email)) {
      setError(t('sendEmail.copies.invalidEmail', { defaultValue: 'Enter a valid email address.' }));
      return;
    }
    const key = normalizeCopyAddress(email);
    const alreadySent = [{ email: toEmail }, ...buildInvoiceCc(copies, overrides, toEmail)];
    if (alreadySent.some((recipient) => normalizeCopyAddress(recipient.email) === key)) {
      setError(t('sendEmail.copies.alreadyAdded', {
        email,
        defaultValue: '{{email}} already gets this invoice.',
      }));
      return;
    }
    onChange({ ...overrides, extra: [...extra, { email }] });
    onDraftChange('');
    setError(null);
  };

  const chip = (id: string, label: string, onRemove: () => void, skippedReason?: string) => (
    <li
      key={id}
      className={`inline-flex max-w-full items-center gap-toolbar rounded-full border border-[rgb(var(--color-border-200))] py-title pl-toolbar pr-fact text-xs ${
        skippedReason ? 'bg-muted text-muted-foreground' : 'bg-card'
      }`}
    >
      <span className="break-all">{skippedReason ? `${label} (${skippedReason})` : label}</span>
      <Button
        id={`invoice-email-copy-remove-${id}`}
        variant="ghost"
        size="icon-bare"
        aria-label={t('sendEmail.copies.remove', { name: label, defaultValue: 'Do not send a copy to {{name}}' })}
        onClick={onRemove}
        className="rounded-full"
      >
        <X className="h-3 w-3" />
      </Button>
    </li>
  );

  return (
    <div className="mt-head space-y-head text-sm" data-automation-id={`send-invoice-copies-${invoiceId}`}>
      {(shown.length > 0 || extra.length > 0) && (
        <div className="flex items-start gap-toolbar">
          <span className="text-muted-foreground">
            {t('sendEmail.copies.label', { defaultValue: 'Copies' })}
          </span>
          <ul className="flex min-w-0 flex-wrap gap-toolbar">
            {shown.map((copy) => chip(
              `${invoiceId}-${copy.recipientId}`,
              copy.name && copy.email ? `${copy.name} <${copy.email}>` : copy.name || copy.email || '',
              () => onChange({ ...overrides, excludeRecipientIds: [...excluded, copy.recipientId] }),
              copy.status === 'skipped' ? skipText(copy.skipReason) : undefined,
            ))}
            {extra.map((address, index) => chip(
              `${invoiceId}-extra-${index}`,
              address.email,
              () => onChange({ ...overrides, extra: extra.filter((_, position) => position !== index) }),
            ))}
          </ul>
        </div>
      )}
      {extra.length < INVOICE_COPY_ONE_OFF_LIMIT ? (
        <div className="flex items-center gap-toolbar">
          <Input
            id={`invoice-email-copy-address-${invoiceId}`}
            type="email"
            containerClassName="mb-0 flex-1"
            value={draft}
            aria-label={t('sendEmail.copies.addLabel', { defaultValue: 'Add address for this send' })}
            placeholder={t('sendEmail.copies.addLabel', { defaultValue: 'Add address for this send' })}
            onChange={(event) => {
              onDraftChange(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              addAddress();
            }}
          />
          <Button id={`invoice-email-copy-add-${invoiceId}`} size="sm" variant="outline" onClick={addAddress}>
            {t('sendEmail.copies.add', { defaultValue: 'Add' })}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t('sendEmail.copies.full', {
            limit: INVOICE_COPY_ONE_OFF_LIMIT,
            defaultValue: 'You can add up to {{limit}} addresses to one invoice.',
          })}
        </p>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
