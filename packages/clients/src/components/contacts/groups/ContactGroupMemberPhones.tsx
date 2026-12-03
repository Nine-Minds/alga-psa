'use client';

import React from 'react';
import type { IContactPhoneNumber } from '@alga-psa/types';
import { CallLink } from '@alga-psa/ui/components/CallLink';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { phoneType } from '../bento/contactBentoShared';

interface ContactGroupMemberPhonesProps {
  id: string;
  phones?: IContactPhoneNumber[];
  defaultCountry?: string;
}

/** Every number a member has, one per line, each tagged with its label (and "primary" for the default). */
export function ContactGroupMemberPhones({ id, phones = [], defaultCountry }: ContactGroupMemberPhonesProps) {
  const { t } = useTranslation('msp/contacts');

  if (phones.length === 0) {
    return <span className="text-[rgb(var(--color-text-400))]">{t('common.states.na', { defaultValue: 'N/A' })}</span>;
  }

  return (
    <ul id={id} className="space-y-0.5">
      {phones.map((phone, index) => {
        const key = phone.contact_phone_number_id ?? `${phone.phone_number}-${index}`;
        return (
          <li key={key} className="flex flex-wrap items-baseline gap-x-1.5">
            <CallLink
              id={`${id}-call-${key}`}
              phoneNumber={phone.phone_number}
              extension={phone.extension}
              defaultCountry={defaultCountry}
            />
            <span className="text-xs text-[rgb(var(--color-text-500))]">
              {[
                phoneType(phone, t).toLowerCase(),
                phone.is_default ? t('contactBento.reach.primaryMeta', { defaultValue: 'primary' }) : null,
              ].filter(Boolean).join(' · ')}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
