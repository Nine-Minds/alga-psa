'use client';

import React from 'react';
import Link from 'next/link';
import type { IContactGroupMember } from '@alga-psa/types';
import ContactAvatar from '@alga-psa/ui/components/ContactAvatar';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useContactQuickViewDrawer } from '../bento/useContactQuickViewDrawer';
import { ContactGroupMemberPhones } from './ContactGroupMemberPhones';

/** The member single-address channels (e.g. Stripe receipts) use: the first active member in group order. */
export function primaryContactGroupMemberId(members: IContactGroupMember[]): string | null {
  return members.find((member) => !member.is_inactive)?.contact_name_id ?? null;
}

export function ContactGroupPrimaryBadge() {
  const { t } = useTranslation('msp/contacts');
  return (
    <Badge
      variant="secondary"
      size="sm"
      title={t('contactGroupMembers.primaryHint', {
        defaultValue: 'First active member: used where only one address is allowed',
      })}
    >
      {t('contactGroupMembers.primary', { defaultValue: 'Primary' })}
    </Badge>
  );
}

export function ContactGroupInactiveBadge() {
  const { t } = useTranslation('msp/contacts');
  return (
    <Badge variant="default-muted" size="sm">
      {t('common.states.inactive', { defaultValue: 'Inactive' })}
    </Badge>
  );
}

interface ContactGroupMembersTableProps {
  id: string;
  members: IContactGroupMember[];
  defaultCountry?: string;
}

/** Group members as a real table: who, email, every phone (stacked, labelled) and status. */
export function ContactGroupMembersTable({ id, members, defaultCountry }: ContactGroupMembersTableProps) {
  const { t } = useTranslation('msp/contacts');
  const openContactQuickView = useContactQuickViewDrawer();
  const primaryId = primaryContactGroupMemberId(members);

  if (members.length === 0) {
    return (
      <p id={`${id}-empty`} className="text-sm text-[rgb(var(--color-text-500))]">
        {t('clientContactGroupsList.empty.members', { defaultValue: 'No members yet.' })}
      </p>
    );
  }

  return (
    <Table id={id} className="table-fixed">
      <TableHeader>
        <TableRow>
          <TableHead className="w-[34%]">{t('contactGroupMembers.columns.name', { defaultValue: 'Name' })}</TableHead>
          <TableHead className="w-[30%]">{t('contactGroupMembers.columns.email', { defaultValue: 'Email' })}</TableHead>
          <TableHead className="w-[36%]">{t('contactGroupMembers.columns.phones', { defaultValue: 'Phone numbers' })}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {members.map((member) => (
          <TableRow key={member.contact_name_id} className="align-top">
            <TableCell className="align-top">
              <div className="flex min-w-0 items-center gap-2">
                <ContactAvatar
                  contactId={member.contact_name_id}
                  contactName={member.full_name}
                  avatarUrl={member.avatarUrl ?? null}
                  size="sm"
                />
                <div className="min-w-0">
                  <Link
                    id={`${id}-member-link-${member.contact_name_id}`}
                    href={`/msp/contacts/${member.contact_name_id}`}
                    prefetch={false}
                    className="block truncate text-[rgb(var(--color-primary-600))] hover:underline"
                    onClick={(event) => {
                      // Same behavior as the contact rows elsewhere: a plain click
                      // opens the contact quick view over the current drawer (the
                      // drawer history gains an entry with a back button) instead
                      // of navigating the page underneath it. Modifier/middle
                      // clicks still open the contact page.
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                      event.preventDefault();
                      void openContactQuickView(member.contact_name_id);
                    }}
                  >
                    {member.full_name}
                  </Link>
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {member.contact_name_id === primaryId ? <ContactGroupPrimaryBadge /> : null}
                    {member.is_inactive ? <ContactGroupInactiveBadge /> : null}
                  </div>
                </div>
              </div>
            </TableCell>
            <TableCell className="align-top">
              {member.email ? (
                <a
                  id={`${id}-member-email-${member.contact_name_id}`}
                  href={`mailto:${member.email}`}
                  className="block truncate text-[rgb(var(--color-text-700))] hover:underline"
                >
                  {member.email}
                </a>
              ) : (
                <span className="text-[rgb(var(--color-text-400))]">{t('common.states.na', { defaultValue: 'N/A' })}</span>
              )}
            </TableCell>
            <TableCell className="align-top">
              <ContactGroupMemberPhones
                id={`${id}-member-phones-${member.contact_name_id}`}
                phones={member.phone_numbers}
                defaultCountry={defaultCountry}
              />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
