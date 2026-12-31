'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useState, useEffect } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import UserAndTeamPicker from '@alga-psa/ui/components/UserAndTeamPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { getTeamAvatarUrlsBatchAction } from '@alga-psa/teams/actions';
import type { IUserWithRoles, ITeam } from '@alga-psa/types';
import { useTranslation } from 'react-i18next';

type BulkAssignSelection =
  | { kind: 'user'; userId: string | null }
  | { kind: 'team'; teamId: string };

interface BulkAssignDialogProps {
  isOpen: boolean;
  onClose: () => void;
  taskCount: number;
  users: IUserWithRoles[];
  teams: ITeam[];
  onConfirm: (selection: BulkAssignSelection) => Promise<void>;
}

export default function BulkAssignDialog({
  isOpen,
  onClose,
  taskCount,
  users,
  teams,
  onConfirm,
}: BulkAssignDialogProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const [pickerValue, setPickerValue] = useState<string>('');
  const [pendingTeamId, setPendingTeamId] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setPickerValue('');
      setPendingTeamId(null);
      setIsSubmitting(false);
    }
  }, [isOpen]);

  // Only teams with a lead can be assigned — assignTeamToProjectTask requires
  // a manager to fall back to as primary assignee for tasks with no assignee.
  const assignableTeams = teams.filter((team) => !!team.manager_id);

  const handleUserChange = (value: string) => {
    setPickerValue(value);
    setPendingTeamId(null);
  };

  const handleTeamSelect = (teamId: string) => {
    setPendingTeamId(teamId);
    setPickerValue(teamId);
  };

  const handleConfirm = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      if (pendingTeamId) {
        await onConfirm({ kind: 'team', teamId: pendingTeamId });
      } else {
        await onConfirm({ kind: 'user', userId: pickerValue || null });
      }
    } catch (error) {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog width="small"
      isOpen={isOpen}
      onClose={onClose}
      title={t('dialogs.bulkAssign.title', 'Assign tasks')}
      footer={
        <FormActions
          id="bulk-assign-dialog"
          form="bulk-assign-dialog-form"
          mode="create"
          cancelId="cancel-bulk-assign-button"
          saveId="confirm-bulk-assign-button"
          saveLabel={isSubmitting
              ? t('dialogs.bulkAssign.assigning', 'Assigning...')
              : t('dialogs.bulkAssign.confirm', 'Assign tasks')}
          onCancel={onClose}
          isSaving={isSubmitting}
        />
      }
    >
      <DialogContent>
        <Form id="bulk-assign-dialog-form" onSubmit={() => void (handleConfirm)()}>
        <div className="mb-block text-sm text-gray-600">
          {t('dialogs.bulkAssign.message', 'Assign {{count}} selected task(s) to:', { count: taskCount })}
        </div>

        <div className="mb-block">
          <UserAndTeamPicker
            value={pickerValue}
            onValueChange={handleUserChange}
            onTeamSelect={handleTeamSelect}
            users={users}
            teams={assignableTeams}
            getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
            getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
            buttonWidth="full"
            labelStyle="none"
            placeholder={t('dialogs.bulkAssign.unassigned', 'Not assigned')}
          />
        </div>

        {pendingTeamId && (
          <p className="mb-block text-xs text-gray-500">
            {t(
              'dialogs.bulkAssign.teamReplaceNotice',
              'Tasks already assigned to a different team will have that team replaced.',
            )}
          </p>
        )}

        </Form>
      </DialogContent>
    </Dialog>
  );
}
