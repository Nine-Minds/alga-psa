'use client';

import React from 'react';
import Link from 'next/link';
import { Pencil, UserRound } from 'lucide-react';
import type { IContactGroup } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import ContactGroupAvatar from '@alga-psa/ui/components/ContactGroupAvatar';
import { BentoTile } from '@alga-psa/ui/components/bento/BentoTile';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { statusChipClass } from '../bento/contactBentoShared';
import { ContactGroupMembersTable } from './ContactGroupMembersTable';

interface ContactGroupHeroProps {
  id: string;
  group: IContactGroup;
  /** Rendered before the avatar, e.g. the detail page's back link. */
  leading?: React.ReactNode;
  /** Rendered on the right, e.g. edit and created-at. */
  trailing?: React.ReactNode;
}

/** Avatar, name, status, client and description: shared by the quick view and the full page. */
export function ContactGroupHero({ id, group, leading, trailing }: ContactGroupHeroProps) {
  const { t } = useTranslation('msp/contacts');
  const memberCount = group.member_count ?? group.members?.length ?? 0;

  return (
    <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
      <div className="flex min-w-0 flex-1 gap-3">
        {leading ? <div className="flex-shrink-0 self-start">{leading}</div> : null}
        <ContactGroupAvatar
          groupId={group.group_id}
          groupName={group.name}
          avatarUrl={group.avatarUrl ?? null}
          size="lg"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-lg font-bold text-[rgb(var(--color-text-900))]">{group.name}</h1>
            <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${statusChipClass(!group.is_inactive)}`}>
              {group.is_inactive
                ? t('contactBento.status.inactive', { defaultValue: 'Inactive' })
                : t('contactBento.status.active', { defaultValue: 'Active' })}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-[rgb(var(--color-text-600))]">
            <span>
              {t('contactBento.atClient', { defaultValue: 'at' })}{' '}
              <Link
                id={`${id}-client-link`}
                href={`/msp/clients/${group.client_id}`}
                className="font-medium text-[rgb(var(--color-primary-600))] hover:underline"
              >
                {group.client_name || t('contactGroupDetail.clientFallback', { defaultValue: 'Client' })}
              </Link>
            </span>
            <span>{t('contactGroupDetail.memberCount', { defaultValue: '{{count}} member', count: memberCount })}</span>
          </div>
          {group.description ? (
            <p className="mt-2 whitespace-pre-wrap text-sm text-[rgb(var(--color-text-700))]">{group.description}</p>
          ) : null}
        </div>
      </div>
      {trailing ? <div className="flex shrink-0 flex-col items-end gap-1">{trailing}</div> : null}
    </div>
  );
}

interface ContactGroupQuickViewProps {
  group: IContactGroup;
  canManage?: boolean;
  onEdit?: () => void;
  defaultCountry?: string;
}

/** Drawer quick view: the group at a glance plus everyone in it, mirroring the contact quick view. */
export function ContactGroupQuickView({ group, canManage = false, onEdit, defaultCountry }: ContactGroupQuickViewProps) {
  const { t } = useTranslation('msp/contacts');
  const id = 'contact-group-quick-view';

  return (
    <div id={id} className="space-y-3 p-4">
      <BentoTile id={`${id}-hero`}>
        <ContactGroupHero
          id={id}
          group={group}
          trailing={canManage && onEdit ? (
            <Button id={`${id}-edit`} size="sm" variant="ghost" onClick={onEdit}>
              <Pencil className="mr-1 h-3.5 w-3.5" />
              {t('contactGroupDetail.edit.title', { defaultValue: 'Edit group' })}
            </Button>
          ) : undefined}
        />
      </BentoTile>
      <BentoTile
        id={`${id}-members`}
        title={t('contactGroupDetail.members.title', { defaultValue: 'Members' })}
        icon={<UserRound className="h-4 w-4" />}
      >
        <ContactGroupMembersTable id={`${id}-members-table`} members={group.members ?? []} defaultCountry={defaultCountry} />
      </BentoTile>
      <Button id={`${id}-open-full-page`} asChild className="w-full">
        <Link href={`/msp/contacts/groups/${group.group_id}`}>
          {t('contactBento.openFullPage', { defaultValue: 'Open full page' })}
        </Link>
      </Button>
    </div>
  );
}
