'use client'

import { FormActions } from '@alga-psa/ui/components/FormActions';
import { flushSync } from 'react-dom';
import { Form, type FormHandle } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import ColorPicker from '@alga-psa/ui/components/ColorPicker';
import Spinner from '@alga-psa/ui/components/Spinner';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ICalendarShareView, ITeam, IUser, IVisibleCalendar } from '@alga-psa/types';
import {
  archiveGroupCalendar,
  createGroupCalendar,
  getGroupCalendarShares,
  getShareableTeams,
  getShareableUsers,
  restoreGroupCalendar,
  setGroupCalendarShares,
  updateGroupCalendar,
} from '@alga-psa/scheduling/actions';
import CalendarShareListEditor from './CalendarShareListEditor';

const DEFAULT_COLOR = '#6366f1';

interface GroupCalendarDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved?: () => void;
  currentUserId: string;
  /** Calendar to manage; omit to create a new one. */
  calendar?: IVisibleCalendar | null;
}

/** Create or manage a group calendar: name, color, description, members, archive. */
const GroupCalendarDialog: React.FC<GroupCalendarDialogProps> = ({
  isOpen,
  onClose,
  onSaved,
  currentUserId,
  calendar,
}) => {
  const { t } = useTranslation('msp/schedule');
  const isEditing = Boolean(calendar?.calendar_id);
  const [name, setName] = useState('');
  const [color, setColor] = useState(DEFAULT_COLOR);
  const [description, setDescription] = useState('');
  const [members, setMembers] = useState<ICalendarShareView[]>([]);
  const [users, setUsers] = useState<IUser[]>([]);
  const [teams, setTeams] = useState<ITeam[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadedCalendarId, setLoadedCalendarId] = useState<string | null>();
  const saving = React.useRef(false);
  const formRef = React.useRef<FormHandle>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoadedCalendarId(undefined);
    if (!isOpen) return;
    let active = true;
    setError(null);
    setName(calendar?.name ?? '');
    setColor(calendar?.color ?? DEFAULT_COLOR);
    setDescription(calendar?.description ?? '');
    setMembers([]);
    setMembersError(null);
    setIsLoading(true);

    const load = async () => {
      const [teamsResult, usersResult, membersResult] = await Promise.all([
        getShareableTeams(),
        getShareableUsers(),
        calendar?.calendar_id ? getGroupCalendarShares(calendar.calendar_id) : Promise.resolve(null),
      ]);
      if (!active) return;
      if (teamsResult.success) setTeams(teamsResult.data);
      if (usersResult.success === false) setError(t('groupCalendars.errors.load', { defaultValue: 'Failed to load calendar.' }));
      else setUsers(usersResult.data);
      if (membersResult) {
        if (membersResult.success === false) {
          // The sharing action returns English messages without an error code.
          if (membersResult.error.startsWith('Permission denied')) {
            setError(t('groupCalendars.errors.permission', { defaultValue: 'You do not have permission to manage this calendar.' }));
          } else if (membersResult.error === 'Calendar not found.') {
            setError(t('groupCalendars.errors.notFound', { defaultValue: 'Calendar not found.' }));
          } else {
            setError(t('groupCalendars.errors.loadMembers', { defaultValue: 'Failed to load calendar members.' }));
          }
          return;
        }
        setMembers(membersResult.data);
      }
      setLoadedCalendarId(calendar?.calendar_id ?? null);
    };
    load()
      .catch(() => {
        if (active) setError(t('groupCalendars.errors.load', { defaultValue: 'Failed to load calendar.' }));
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [calendar, isOpen, t]);

  const toInputs = (shares: ICalendarShareView[]) =>
    shares.map(({ grantee_type, grantee_id, access_level }) => ({ grantee_type, grantee_id, access_level }));

  const canManage = !isEditing || calendar?.access_level === 'manage';
  const canSave = isOpen && canManage && !isLoading && loadedCalendarId === (calendar?.calendar_id ?? null);

  // Calendar actions return plain English strings, outside the keyed action error translator.
  const showSaveError = (message: string) => {
    const memberErrors = new Map([
      ['A calendar needs at least one member who can manage it.', t('groupCalendars.errors.managerRequired')],
      ['Invalid share recipient.', t('groupCalendars.errors.invalidRecipient')],
      ['Invalid access level for this calendar.', t('groupCalendars.errors.invalidAccess')],
      ['Each user or team can only be listed once.', t('groupCalendars.errors.duplicateMember')],
      ['Calendars can only be shared with MSP users.', t('groupCalendars.errors.internalOnly')],
      ['One or more teams could not be found.', t('groupCalendars.errors.teamNotFound')],
    ]);
    const fieldError = memberErrors.get(message);
    if (fieldError) {
      flushSync(() => setMembersError(fieldError));
      formRef.current?.check();
    } else if (message.startsWith('Permission denied')) {
      setError(t('groupCalendars.errors.permission'));
    } else if (message === 'Calendar not found.') {
      setError(t('groupCalendars.errors.notFound'));
    } else if (message === 'Calendar name is required.') {
      setError(t('groupCalendars.errors.nameRequired'));
    } else {
      setError(t('groupCalendars.errors.save'));
    }
  };

  const handleSave = async () => {
    if (!canSave || saving.current) return;
    saving.current = true;
    setIsSaving(true);
    setError(null);
    try {
      if (isEditing && calendar?.calendar_id) {
        const updated = await updateGroupCalendar(calendar.calendar_id, { name, color, description });
        if (updated.success === false) {
          showSaveError(updated.error);
          return;
        }
        const shared = await setGroupCalendarShares(calendar.calendar_id, toInputs(members));
        if (shared.success === false) {
          showSaveError(shared.error);
          return;
        }
      } else {
        const created = await createGroupCalendar({ name, color, description, members: toInputs(members) });
        if (created.success === false) {
          showSaveError(created.error);
          return;
        }
      }
      onSaved?.();
      onClose();
    } catch {
      setError(t('groupCalendars.errors.save', { defaultValue: 'Failed to save calendar.' }));
    } finally {
      saving.current = false;
      setIsSaving(false);
    }
  };

  const handleArchiveToggle = async () => {
    if (!calendar?.calendar_id || !canManage || saving.current) return;
    saving.current = true;
    setIsSaving(true);
    setError(null);
    try {
      const result = calendar.is_archived
        ? await restoreGroupCalendar(calendar.calendar_id)
        : await archiveGroupCalendar(calendar.calendar_id);
      if (result.success === false) {
        showSaveError(result.error);
        return;
      }
      onSaved?.();
      onClose();
    } catch {
      setError(t('groupCalendars.errors.save'));
    } finally {
      saving.current = false;
      setIsSaving(false);
    }
  };

  return (
    <Dialog width="small"
      id="group-calendar-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={isEditing
        ? t('groupCalendars.dialog.manageTitle', { defaultValue: 'Manage group calendar' })
        : t('groupCalendars.dialog.createTitle', { defaultValue: 'New group calendar' })}
      allowOverflow
      footer={
        <FormActions
          id="group-calendar"
          form="group-calendar-form"
          mode={isEditing ? 'edit' : 'create'}
          onCancel={onClose}
          isSaving={isSaving}
          saveDisabled={!canSave}
          extra={
            isEditing && canManage && (
              <Button
                id="group-calendar-archive"
                variant="outline"
                onClick={handleArchiveToggle}
                disabled={isSaving}
              >
                {calendar?.is_archived
                  ? t('groupCalendars.actions.restore', { defaultValue: 'Restore' })
                  : t('groupCalendars.actions.archive', { defaultValue: 'Archive' })}
              </Button>
            )
          }
        />
      }
    >
      <DialogContent>
        <Form id="group-calendar-form" ref={formRef} onSubmit={handleSave} error={error}>
          <div className="flex items-end gap-field">
            <div className="flex-1">
              <FormField required error={!name.trim() ? t('groupCalendars.errors.nameRequired', { defaultValue: 'Calendar name is required.' }) : null} label={t('groupCalendars.fields.name', { defaultValue: 'Name' })}>
                <Input
                id="group-calendar-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('groupCalendars.fields.namePlaceholder', { defaultValue: 'e.g. On-call rotation' })}
                disabled={!canManage || isSaving}
              />
              </FormField>
            </div>
            <ColorPicker
              currentBackgroundColor={color}
              onSave={(background) => setColor(background || DEFAULT_COLOR)}
              colorMode="solid"
              previewType="circle"
              trigger={
                <Button
                  id="group-calendar-color"
                  type="button"
                  variant="outline"
                  disabled={!canManage || isSaving}
                  aria-label={t('groupCalendars.fields.color', { defaultValue: 'Color' })}
                >
                  <span className="h-4 w-4 rounded-full" style={{ backgroundColor: color }} />
                </Button>
              }
            />
          </div>
          <FormField label={t('groupCalendars.fields.description', { defaultValue: 'Description (optional)' })}>
            <TextArea
              id="group-calendar-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={!canManage || isSaving}
            />
          </FormField>
          <FormField error={membersError} label={t('groupCalendars.fields.members', { defaultValue: 'Members' })}>
            {!isEditing && (
              <p className="mb-label text-xs text-[rgb(var(--color-text-500))]">
                {t('groupCalendars.fields.creatorNote', {
                  defaultValue: 'You will be able to manage this calendar.',
                })}
              </p>
            )}
            {isLoading ? (
              <div className="flex justify-center py-empty"><Spinner size="sm" /></div>
            ) : (
              <CalendarShareListEditor
                id="group-calendar-members"
                shares={members}
                onChange={(next) => {
                  setMembersError(null);
                  setMembers(next);
                }}
                levels={['free_busy', 'read', 'edit', 'manage']}
                defaultLevel="read"
                users={users}
                teams={teams}
                excludeUserIds={isEditing ? [] : [currentUserId]}
                disabled={!canManage || isSaving}
              />
            )}
          </FormField>
        </Form>
      </DialogContent>
    </Dialog>
  );
};

export default GroupCalendarDialog;
