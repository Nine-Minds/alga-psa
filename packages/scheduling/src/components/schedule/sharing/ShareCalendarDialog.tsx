'use client'

import { Form } from '@alga-psa/ui/components/Form';
import { calendarSharingErrorKey } from '../../../lib/calendarSharingErrors';
import React, { useEffect, useState } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import Spinner from '@alga-psa/ui/components/Spinner';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ICalendarShareView, ITeam, IUser } from '@alga-psa/types';
import {
  getMyCalendarShares,
  getShareableTeams,
  getShareableUsers,
  setMyCalendarShares,
} from '@alga-psa/scheduling/actions';
import CalendarShareListEditor from './CalendarShareListEditor';

interface ShareCalendarDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** Called after shares are saved. */
  onSaved?: () => void;
  currentUserId: string;
}

/** "Share my calendar": choose who can see the current user's schedule and at what level. */
const ShareCalendarDialog: React.FC<ShareCalendarDialogProps> = ({
  isOpen,
  onClose,
  onSaved,
  currentUserId,
}) => {
  const { t } = useTranslation('msp/schedule');
  const [shares, setShares] = useState<ICalendarShareView[]>([]);
  const [teams, setTeams] = useState<ITeam[]>([]);
  const [users, setUsers] = useState<IUser[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    setIsLoading(true);
    setError(null);
    Promise.all([getMyCalendarShares(), getShareableTeams(), getShareableUsers()])
      .then(([sharesResult, teamsResult, usersResult]) => {
        if (!active) return;
        if (sharesResult.success === false) setError(t(sharesResult.messageKey ?? calendarSharingErrorKey(sharesResult.error) ?? "sharing.errors.load", { defaultValue: sharesResult.error }));
        else setShares(sharesResult.data);
        if (teamsResult.success) setTeams(teamsResult.data);
        if (usersResult.success === false) setError(t(usersResult.messageKey ?? calendarSharingErrorKey(usersResult.error) ?? "sharing.errors.load", { defaultValue: usersResult.error }));
        else setUsers(usersResult.data);
      })
      .catch(() => {
        if (active) setError(t('sharing.errors.load', { defaultValue: 'Failed to load calendar sharing.' }));
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [isOpen, t]);

  const handleSave = async () => {
    setIsSaving(true);
    setError(null);
    try {
      const result = await setMyCalendarShares(
        shares.map(({ grantee_type, grantee_id, access_level }) => ({ grantee_type, grantee_id, access_level }))
      );
      if (result.success === false) {
        setError(t(result.messageKey ?? calendarSharingErrorKey(result.error) ?? "sharing.errors.save", { defaultValue: result.error }));
        return;
      }
      onSaved?.();
      onClose();
    } catch {
      setError(t('sharing.errors.save', { defaultValue: 'Failed to save calendar sharing.' }));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Dialog
      id="share-calendar-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('sharing.shareDialog.title', { defaultValue: 'Share my calendar' })}
      allowOverflow
      footer={
        <FormActions
          id="share-calendar"
          mode="edit"
          isSaving={isSaving}
          saveDisabled={isLoading}
          onCancel={onClose}
          form="share-calendar-form"
        />
      }
    >
      <DialogContent>
        <Form id="share-calendar-form" error={error} onSubmit={() => { if (!isLoading && !isSaving) void handleSave(); }}>
          <p className="text-sm text-[rgb(var(--color-text-600))]">
            {t('sharing.shareDialog.description', {
              defaultValue:
                'Free/busy shows only when you are busy. View details shows your entries, except private ones. Edit also lets them add and change entries for you.',
            })}
          </p>
          {isLoading ? (
            <div className="flex justify-center py-empty"><Spinner size="sm" /></div>
          ) : (
            <CalendarShareListEditor
              id="share-calendar"
              shares={shares}
              onChange={setShares}
              levels={['free_busy', 'read', 'edit']}
              defaultLevel="read"
              users={users}
              teams={teams}
              excludeUserIds={[currentUserId]}
              disabled={isSaving}
            />
          )}
        </Form>
      </DialogContent>
    </Dialog>
  );
};

export default ShareCalendarDialog;
