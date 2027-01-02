'use client';

import React, { useState, useEffect } from 'react';
import { createTeam, deleteTeam } from '@alga-psa/teams/actions/team-actions/teamActions';
import { getTeamAvatarUrlsBatchAction } from '@alga-psa/teams/actions/team-actions/avatarActions';
import { getAllUsers } from '@alga-psa/user-composition/actions/userQueryActions';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';
import { DeletionValidationResult, ITeam, IUser, IUserWithRoles } from '@alga-psa/types';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import TeamAvatar from '@alga-psa/ui/components/TeamAvatar';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Card, CardTitle } from '@alga-psa/ui/components/Card';
import { SettingsRow } from '@alga-psa/ui/components/SettingsSection';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { truncateTeamDescription } from '@alga-psa/ui/lib/utils';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

interface TeamListProps {
  teams: ITeam[];
  onSelectTeam: (team: ITeam | null, deleted?: boolean) => void;
}

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

const TeamList: React.FC<TeamListProps> = ({ teams, onSelectTeam }) => {
  const { t } = useTranslation('msp/settings');
  const [showAddForm, setShowAddForm] = useState(false);
  const [newTeamName, setNewTeamName] = useState('');
  const [newTeamDescription, setNewTeamDescription] = useState('');
  const [selectedManagerId, setSelectedManagerId] = useState<string>('');
  const [allUsers, setAllUsers] = useState<IUserWithRoles[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [teamToDelete, setTeamToDelete] = useState<ITeam | null>(null);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const [teamAvatars, setTeamAvatars] = useState<Record<string, string | null>>({});

  useEffect(() => {
    fetchAllUsers();
  }, []);

  useEffect(() => {
    if (teams.length === 0) return;
    const teamIds = teams.map(t => t.team_id);
    const tenant = teams[0]?.tenant;
    if (!tenant) return;

    getTeamAvatarUrlsBatchAction(teamIds, tenant)
      .then((avatarUrlsMap) => {
        const urlsRecord: Record<string, string | null> = {};
        if (avatarUrlsMap instanceof Map) {
          avatarUrlsMap.forEach((url, id) => { urlsRecord[id] = url; });
        } else {
          Object.entries(avatarUrlsMap as Record<string, string | null>).forEach(([id, url]) => { urlsRecord[id] = url; });
        }
        setTeamAvatars(urlsRecord);
      })
      .catch((err) => console.error('Error fetching team avatars:', err));
  }, [teams]);

  const fetchAllUsers = async (): Promise<void> => {
    try {
      const users = await getAllUsers();
      setAllUsers(users);
    } catch (err) {
      console.error('Error fetching users:', err);
      setError(t('teams.messages.error.fetchUsers'));
    }
  };

  const handleCreateTeam = async (): Promise<void> => {
    if (newTeamName.trim() && selectedManagerId) {
      try {
        const newTeam: ITeam = {
          team_name: newTeamName,
          description: newTeamDescription.trim() || null,
          members: [],
          manager_id: selectedManagerId,
          team_id: '',
        };
        const createdTeam = await createTeam(newTeam);
        if (isReturnedActionError(createdTeam)) {
          setError(getErrorMessage(createdTeam));
          return;
        }
        onSelectTeam(createdTeam, false);
        setNewTeamName('');
        setNewTeamDescription('');
        setSelectedManagerId('');
        setShowAddForm(false);
        setError(null);
      } catch (err: unknown) {
        console.error('Error creating team:', err);
        setError(t('teams.messages.error.createFailed'));
      }
    }
  };

  const resetDeleteState = () => {
    setTeamToDelete(null);
    setDeleteValidation(null);
  };

  const runDeleteValidation = async (teamId: string) => {
    setIsDeleteValidating(true);
    try {
      const result = await preCheckDeletion('team', teamId);
      setDeleteValidation(result);
    } catch (err) {
      console.error('Error validating team deletion:', err);
      setDeleteValidation({
        canDelete: false,
        code: 'VALIDATION_FAILED',
        message: t('teams.messages.error.validateDeletion', { defaultValue: 'Failed to validate team deletion.' }),
        dependencies: [],
        alternatives: []
      });
    } finally {
      setIsDeleteValidating(false);
    }
  };

  const handleDeleteTeam = async (team: ITeam): Promise<void> => {
    setTeamToDelete(team);
    void runDeleteValidation(team.team_id);
  };

  const confirmDelete = async (): Promise<void> => {
    if (!teamToDelete) {
      return;
    }

    setIsDeleteProcessing(true);
    try {
      const result = await deleteTeam(teamToDelete.team_id);
      if (!result.success) {
        setDeleteValidation(result);
        return;
      }
      onSelectTeam(teamToDelete, true);
      setError(null);
      resetDeleteState();
    } catch (err: unknown) {
      setError(t('teams.messages.error.deleteFailed'));
      console.error('Error deleting team:', err);
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  return (
    <Card className="min-w-0 space-y-field p-card">
      {error && <p className="text-accent-500 break-words">{error}</p>}
      {!showAddForm ? (
        <CreateButton
          id="add-new-team-btn"
          onClick={() => setShowAddForm(true)}
          label={t('teams.list.addNewTeam')}
        />
      ) : (
        <div className="space-y-field">
          <Input
            type="text"
            value={newTeamName}
            onChange={(e) => setNewTeamName(e.target.value)}
            placeholder={t('teams.list.placeholder')}
          />
          <TextArea
            id="new-team-description"
            value={newTeamDescription}
            onChange={(e) => setNewTeamDescription(e.target.value)}
            placeholder={t('teams.list.descriptionPlaceholder')}
            rows={2}
            maxLength={1000}
            wrapperClassName="mb-0"
          />
          <UserPicker
            value={selectedManagerId}
            onValueChange={setSelectedManagerId}
            users={allUsers}
            getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
            buttonWidth="full"
            size="sm"
            placeholder={t('teams.list.selectManager')}
          />
          <SettingsRow>
            <Button
              id="create-team-btn"
              onClick={handleCreateTeam}
              disabled={!newTeamName.trim() || !selectedManagerId}
              className="flex-1"
            >
              {t('teams.list.createTeam')}
            </Button>
            <Button
              id="cancel-create-team-btn"
              variant="outline"
              onClick={() => {
                setShowAddForm(false);
                setNewTeamName('');
                setNewTeamDescription('');
                setSelectedManagerId('');
              }}
            >
              {t('teams.list.cancel')}
            </Button>
          </SettingsRow>
        </div>
      )}
      <CardTitle>{t('teams.list.title')}</CardTitle>
      <ul className="space-y-fact">
        {teams.map((team: ITeam): React.ReactNode => (
          <li key={team.team_id} className="flex items-center justify-between gap-toolbar p-inset rounded hover:bg-border-50 min-w-0">
            <button
              onClick={() => onSelectTeam(team)}
              className="flex min-h-control items-center gap-toolbar text-left font-medium text-text-700 hover:text-primary-500 transition-colors flex-1 min-w-0"
              title={team.team_name}
            >
              <TeamAvatar
                teamId={team.team_id}
                teamName={team.team_name}
                avatarUrl={teamAvatars[team.team_id] ?? null}
                size="sm"
              />
              <span className="flex flex-col flex-1 min-w-0">
                <span className="truncate">{team.team_name}</span>
                {team.description && (
                  <span className="text-xs font-normal text-muted-foreground truncate" title={team.description}>
                    {truncateTeamDescription(team.description)}
                  </span>
                )}
              </span>
            </button>
            <Button
              id={`delete-team-${team.team_id}-btn`}
              variant="ghost"
              size="sm"
              onClick={() => handleDeleteTeam(team)}
              className="text-destructive hover:text-destructive flex-shrink-0"
            >
              {t('teams.list.delete')}
            </Button>
          </li>
        ))}
      </ul>

      <DeleteEntityDialog
        id="delete-team-dialog"
        isOpen={!!teamToDelete}
        onClose={resetDeleteState}
        onConfirmDelete={confirmDelete}
        entityName={teamToDelete?.team_name || t('teams.thisTeam', { defaultValue: 'this team' })}
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing}
      />
    </Card>
  );
};

export default TeamList;
