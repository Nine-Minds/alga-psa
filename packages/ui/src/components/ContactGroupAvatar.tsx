'use client';

import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import EntityAvatar, { EntityAvatarProps } from './EntityAvatar';

interface ContactGroupAvatarProps {
  groupId: string;
  groupName: string;
  avatarUrl: string | null;
  size?: EntityAvatarProps['size'];
  className?: string;
}

/** A contact group's uploaded icon, or its name's initials — the contact avatar rule. */
const ContactGroupAvatar = ({
  groupId,
  groupName,
  avatarUrl,
  size = 'md',
  className,
}: ContactGroupAvatarProps) => {
  const { t } = useTranslation('common');

  return (
    <EntityAvatar
      entityId={groupId}
      entityName={groupName}
      imageUrl={avatarUrl}
      size={size}
      className={className}
      altText={groupName
        ? t('contactGroupAvatar.alt', { name: groupName, defaultValue: '{{name}} icon' })
        : t('contactGroupAvatar.defaultAlt', { defaultValue: 'Contact group icon' })}
    />
  );
};

export default ContactGroupAvatar;
