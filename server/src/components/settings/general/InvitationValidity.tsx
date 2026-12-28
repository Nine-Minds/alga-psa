'use client';

import React, { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getClientPortalFeatureSettings,
  updateClientPortalFeatureSettings,
} from '@alga-psa/client-portal/actions/client-portal-actions/clientPortalFeatureSettingsActions';
import { DEFAULT_PORTAL_INVITATION_VALIDITY_DAYS } from '@alga-psa/portal-shared/lib/portalInvitationValidity';
import {
  getUserInvitationSettings,
  updateUserInvitationSettings,
} from '@alga-psa/users/actions/user-actions/userInvitationSettingsActions';
import { DEFAULT_USER_INVITATION_VALIDITY_DAYS } from '@alga-psa/users/lib/userInvitationValidity';

/** Two stored settings: invitations to the team, and invitations to the client portal. */
type InvitationKind = 'team' | 'portal';

const SETTINGS = {
  team: {
    id: 'user-invitation-validity-days',
    defaultDays: DEFAULT_USER_INVITATION_VALIDITY_DAYS,
    read: getUserInvitationSettings,
    update: updateUserInvitationSettings,
  },
  portal: {
    id: 'client-portal-invitation-validity-days',
    defaultDays: DEFAULT_PORTAL_INVITATION_VALIDITY_DAYS,
    read: getClientPortalFeatureSettings,
    update: updateClientPortalFeatureSettings,
  },
} as const;

/** The stored validity as the dropdown needs it. A choice saves at once; a refused save goes back. */
export function useInvitationValidity(kind: InvitationKind) {
  const { t } = useTranslation('msp/settings');
  const [days, setDays] = useState<number>(SETTINGS[kind].defaultDays);
  const [saving, setSaving] = useState(false);

  // A curated set inside the allowed 1–30 days; a validity stored outside it
  // (an older or hand-edited setting) is offered too rather than silently
  // reading as something else.
  const options = useMemo<SelectOption[]>(
    () =>
      [...new Set([1, 2, 3, 5, 7, 14, 21, 30, days])]
        .sort((left, right) => left - right)
        .map((count) => ({
          value: String(count),
          label: t('users.invitations.validityOption', {
            count,
            defaultValue_one: '{{count}} day',
            defaultValue_other: '{{count}} days',
          }),
        })),
    [days, t],
  );

  const change = async (next: string): Promise<void> => {
    const nextDays = Number(next);
    if (!Number.isFinite(nextDays) || nextDays === days) return;

    const previous = days;
    setDays(nextDays);
    setSaving(true);

    try {
      const result = await SETTINGS[kind].update({ invitationValidityDays: nextDays });
      if (isActionPermissionError(result)) {
        setDays(previous);
        handleError(result);
        return;
      }

      setDays(result.invitationValidityDays);
      toast.success(
        t('users.invitations.validityUpdated', {
          count: result.invitationValidityDays,
          defaultValue_one: 'New invitations will stay valid for {{count}} day',
          defaultValue_other: 'New invitations will stay valid for {{count}} days',
        }),
      );
    } catch (error) {
      setDays(previous);
      handleError(
        error,
        kind === 'team'
          ? t('users.invitations.validityUpdateFailed', {
              defaultValue: 'Failed to update the team invitation validity',
            })
          : t('clientPortal.features.updateFailed', {
              defaultValue: 'Failed to update client portal features',
            }),
      );
    } finally {
      setSaving(false);
    }
  };

  return { days, setDays, saving, options, change };
}

export function InvitationValiditySelect({
  kind,
  validity,
  disabled,
}: {
  kind: InvitationKind;
  validity: ReturnType<typeof useInvitationValidity>;
  disabled: boolean;
}) {
  const { id } = SETTINGS[kind];
  return (
    <CustomSelect
      id={id}
      value={String(validity.days)}
      options={validity.options}
      onValueChange={validity.change}
      disabled={disabled || validity.saving}
      data-automation-id={`${id}-select`}
    />
  );
}

/** The group on Users: reads the setting itself, and stays away when it cannot be read. */
export function InvitationValiditySection({ kind }: { kind: InvitationKind }) {
  const { t } = useTranslation('msp/settings');
  const validity = useInvitationValidity(kind);
  const { setDays } = validity;
  const [loading, setLoading] = useState(true);
  const [readable, setReadable] = useState(true);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const settings = await SETTINGS[kind].read();
        if (!active) return;
        if (isActionPermissionError(settings)) setReadable(false);
        else setDays(settings.invitationValidityDays);
      } catch (error) {
        console.error('Error fetching invitation settings:', error);
        if (active) setReadable(false);
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [kind, setDays]);

  if (!readable) return null;

  return (
    <SettingsSection
      title={t('users.invitations.validityLabel', { defaultValue: 'Invitation validity' })}
      description={
        kind === 'team'
          ? t('users.invitations.validityHelp', {
              defaultValue:
                'How long a team invitation link stays usable. Applies to invitations sent from now on; invitations already sent keep the period they were sent with. Resending an invitation gives it the full period again. A pending invitation holds a licensed user seat until it is accepted or expires, so a longer period holds that seat longer.',
            })
          : t('clientPortal.features.invitationValidityHelp', {
              defaultValue:
                'How long a client portal invitation link stays usable. Applies to invitations sent from now on; invitations already sent keep the period they were sent with. Resending an invitation gives it the full period again.',
            })
      }
    >
      <InvitationValiditySelect kind={kind} validity={validity} disabled={loading} />
    </SettingsSection>
  );
}
