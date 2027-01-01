'use client';

import React, { useState, useEffect } from 'react';
import TeamList from './TeamList';
import TeamDetails from './TeamDetails';
import { getTeams } from '@alga-psa/teams/actions/team-actions/teamActions';
import { isTeamActionError, teamActionErrorMessage } from '@alga-psa/teams/actions/team-actions/teamActionErrors';
import { ITeam } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { Card } from '@alga-psa/ui/components/Card';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const TeamManagement: React.FC = () => {
  const { t } = useTranslation('msp/settings');
  const [teams, setTeams] = useState<ITeam[]>([]);
  const [selectedTeam, setSelectedTeam] = useState<ITeam | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchTeams();
  }, []);

  const fetchTeams = async (): Promise<void> => {
    try {
      setLoading(true);
      setError(null);
      const fetchedTeams = await getTeams();
      if (isTeamActionError(fetchedTeams)) {
        setTeams([]);
        setError(teamActionErrorMessage(fetchedTeams));
        return;
      }
      setTeams(fetchedTeams);
    } catch (err) {
      console.error('Failed to fetch teams:', err);
      setError(t('teams.messages.error.loadFailed'));
    } finally {
      setLoading(false);
    }
  };

  const handleTeamUpdate = (updatedTeam: ITeam | null, deleted?: boolean) => {
    if (deleted) {
      setTeams((prevTeams) => prevTeams.filter(team => team.team_id !== updatedTeam?.team_id));
      setSelectedTeam(null);
    } else if (updatedTeam) {
      setTeams((prevTeams) => {
        const existingTeam = prevTeams.find(team => team.team_id === updatedTeam.team_id);
        if (existingTeam) {
          return prevTeams.map((team):ITeam => 
            team.team_id === updatedTeam.team_id ? updatedTeam : team
          );
        } else {
          return [...prevTeams, updatedTeam];
        }
      });
      setSelectedTeam(updatedTeam);
    } else {
      setSelectedTeam(null);
    }
    setError(null);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <LoadingIndicator 
          layout="stacked" 
          text={t('teams.loading')}
          spinnerProps={{ size: 'md' }}
        />
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-field">
        <p className="text-accent-500">{error}</p>
        <Button id="retry-load-teams-button" onClick={fetchTeams}>
          {t('experimentalFeatures.actions.retry')}
        </Button>
      </div>
    );
  }

  return (
    // Two panes: the list of teams stands beside the chosen team. They are a setting group without
    // the heading of one, so its marker gives their pickers the one width.
    <div className="flex min-h-0 flex-col gap-block lg:flex-row" data-settings-group>
      <div className="min-w-0 lg:w-1/3 lg:shrink-0">
        <TeamList teams={teams} onSelectTeam={handleTeamUpdate} />
      </div>
      <div className="flex-1 min-w-0">
        {selectedTeam ? (
          <TeamDetails teamId={selectedTeam.team_id} onUpdate={handleTeamUpdate} />
        ) : (
          <Card className="flex items-center justify-center h-full min-h-[400px] p-card">
            <p className="text-lg text-text-500 text-center">{t('teams.emptyState')}</p>
          </Card>
        )}
      </div>
    </div>
  );
};

export default TeamManagement;
