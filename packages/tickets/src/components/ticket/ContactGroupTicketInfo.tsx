'use client';

import type { IContactGroup } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CallLink } from '@alga-psa/ui/components/CallLink';
import ContactGroupAvatar from '@alga-psa/ui/components/ContactGroupAvatar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ContactGroupTicketInfoProps {
  id: string;
  groupId: string;
  group: IContactGroup | null;
  ticketId?: string | null;
  onOpen?: (groupId: string) => void;
  fallbackName: string;
}

export function ContactGroupTicketInfo({
  id,
  groupId,
  group,
  ticketId,
  onOpen,
  fallbackName,
}: ContactGroupTicketInfoProps) {
  const { t } = useTranslation('common');
  const groupName = group?.name ?? fallbackName;
  const groupHeading = onOpen ? (
    <Button
      id={`${id}-quick-view`}
      type="button"
      variant="link"
      className="h-auto min-w-0 justify-start gap-2 p-0 text-left font-medium"
      onClick={() => onOpen(groupId)}
    >
      <ContactGroupAvatar
        groupId={groupId}
        groupName={groupName}
        avatarUrl={group?.avatarUrl ?? null}
        size="xs"
      />
      <span className="min-w-0 truncate">{groupName}</span>
    </Button>
  ) : (
    <div className="flex min-w-0 items-center gap-2 font-medium">
      <ContactGroupAvatar
        groupId={groupId}
        groupName={groupName}
        avatarUrl={group?.avatarUrl ?? null}
        size="xs"
      />
      <span className="min-w-0 truncate">{groupName}</span>
    </div>
  );

  return (
    <div id={id} className="min-w-0 space-y-2">
      {groupHeading}
      {group?.members?.length ? (
        <ul className="space-y-2 pl-5">
          {group.members.map((member, index) => {
            const primaryPhone = member.phone_numbers?.find((phone) => phone.is_default)
              ?? member.phone_numbers?.[0];
            return (
              <li
                key={member.contact_name_id}
                className={`min-w-0 space-y-0.5 border-l border-[rgb(var(--color-border-200))] pl-2 ${member.is_inactive ? 'opacity-60' : ''}`}
              >
                <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
                  <span className="truncate">{member.full_name}</span>
                  {member.is_inactive ? (
                    <span className="shrink-0 text-xs text-[rgb(var(--color-text-500))]">
                      {t('status.inactive', { defaultValue: 'Inactive' })}
                    </span>
                  ) : null}
                </div>
                {member.email ? (
                  <div className="truncate text-sm text-[rgb(var(--color-text-600))]">{member.email}</div>
                ) : null}
                {primaryPhone ? (
                  <div className="text-sm text-[rgb(var(--color-text-600))]">
                    <CallLink
                      id={`${id}-member-${index}-phone`}
                      phoneNumber={primaryPhone.phone_number}
                      extension={primaryPhone.extension}
                      callIntent={ticketId ? { ticketId } : undefined}
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
