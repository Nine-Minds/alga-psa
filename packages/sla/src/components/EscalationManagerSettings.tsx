'use client';

/**
 * Escalation Manager Settings Component
 *
 * Allows administrators to configure escalation managers for each board.
 * Each board can have up to 3 escalation levels, each with a designated manager
 * who will be notified and added as a resource when tickets reach that level.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { ColumnDefinition } from '@alga-psa/types';
import { IUser } from '@alga-psa/types';
import { IBoardEscalationConfig, SlaNotificationChannel } from '../types';
import { getBoardEscalationConfigs, setEscalationManager } from '../actions/escalationManagerActions';
import { getAllUsers } from '@alga-psa/user-composition/actions';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { RefreshCw, Info } from 'lucide-react';

interface PendingChange {
  boardId: string;
  level: 1 | 2 | 3;
  userId: string | null;
  notifyVia: SlaNotificationChannel[];
}

const isReturnedActionError = (value: unknown): value is { actionError: string } | { permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

export const EscalationManagerSettings: React.FC = () => {
  const { t } = useTranslation('msp/settings');
  // Read through a ref: a language switch must not reload and drop unsaved changes.
  const tRef = useRef(t);
  tRef.current = t;
  const [configs, setConfigs] = useState<IBoardEscalationConfig[]>([]);
  const [users, setUsers] = useState<IUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingChanges, setPendingChanges] = useState<Map<string, PendingChange>>(new Map());

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const [configsData, usersData] = await Promise.all([
        getBoardEscalationConfigs(),
        getAllUsers(false, 'internal')
      ]);
      if (isReturnedActionError(configsData)) {
        const message = getErrorMessage(configsData);
        handleError(configsData, message);
        setError(message);
        setConfigs([]);
        setUsers([]);
        return;
      }
      setConfigs(configsData);
      setUsers(usersData);
      setPendingChanges(new Map());
    } catch (err) {
      const message = tRef.current('escalationManager.loadError', { defaultValue: 'Failed to load escalation configurations' });
      handleError(err, message);
      setError(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleManagerChange = (boardId: string, level: 1 | 2 | 3, userId: string | null) => {
    const key = `${boardId}-${level}`;
    const currentConfig = configs.find(c => c.board_id === boardId);
    const currentValue = level === 1
      ? currentConfig?.level_1?.manager_user_id
      : level === 2
        ? currentConfig?.level_2?.manager_user_id
        : currentConfig?.level_3?.manager_user_id;

    // Only track if different from current saved value
    if (userId !== currentValue) {
      setPendingChanges(prev => {
        const next = new Map(prev);
        next.set(key, {
          boardId,
          level,
          userId,
          notifyVia: ['in_app', 'email']
        });
        return next;
      });
    } else {
      // Remove from pending if reverted to original
      setPendingChanges(prev => {
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const handleSaveChanges = async () => {
    if (pendingChanges.size === 0) return;

    try {
      setSaving(true);
      setError(null);

      // Save all pending changes
      for (const change of pendingChanges.values()) {
        const result = await setEscalationManager({
          board_id: change.boardId,
          escalation_level: change.level,
          manager_user_id: change.userId,
          notify_via: change.notifyVia
        });
        if (isReturnedActionError(result)) {
          const message = getErrorMessage(result);
          handleError(result, message);
          setError(message);
          return;
        }
      }

      toast.success(t('escalationManager.saveSuccess', { defaultValue: 'Escalation managers updated successfully' }));
      await fetchData();
    } catch (err) {
      const message = t('escalationManager.saveError', { defaultValue: 'Failed to save escalation managers' });
      handleError(err, message);
      setError(message);
    } finally {
      setSaving(false);
    }
  };

  const getCurrentValue = (boardId: string, level: 1 | 2 | 3): string => {
    const key = `${boardId}-${level}`;
    const pending = pendingChanges.get(key);
    if (pending !== undefined) {
      return pending.userId || '';
    }

    const config = configs.find(c => c.board_id === boardId);
    if (!config) return '';

    const levelConfig = level === 1 ? config.level_1 : level === 2 ? config.level_2 : config.level_3;
    return levelConfig?.manager_user_id || '';
  };

  const columns: ColumnDefinition<IBoardEscalationConfig>[] = [
    {
      title: t('escalationManager.columns.board', { defaultValue: 'Board' }),
      dataIndex: 'board_name',
      kind: 'name',
      render: (value: string) => (
        <span className="font-medium text-gray-800">{value}</span>
      ),
    },
    {
      title: t('escalationManager.columns.levelManager', { defaultValue: 'Level {{level}} manager', level: 1 }),
      dataIndex: 'level_1',
      kind: 'control',
      keep: 1,
      render: (_, record) => (
        <UserPicker
          id={`escalation-l1-${record.board_id}`}
          value={getCurrentValue(record.board_id, 1)}
          onValueChange={(value) => handleManagerChange(record.board_id, 1, value || null)}
          users={users}
          userTypeFilter="internal"
          placeholder={t('escalationManager.noManager', { defaultValue: 'None' })}
          buttonWidth="full"
          labelStyle="none"
        />
      ),
    },
    {
      title: t('escalationManager.columns.levelManager', { defaultValue: 'Level {{level}} manager', level: 2 }),
      dataIndex: 'level_2',
      kind: 'control',
      keep: 2,
      render: (_, record) => (
        <UserPicker
          id={`escalation-l2-${record.board_id}`}
          value={getCurrentValue(record.board_id, 2)}
          onValueChange={(value) => handleManagerChange(record.board_id, 2, value || null)}
          users={users}
          userTypeFilter="internal"
          placeholder={t('escalationManager.noManager', { defaultValue: 'None' })}
          buttonWidth="full"
          labelStyle="none"
        />
      ),
    },
    {
      title: t('escalationManager.columns.levelManager', { defaultValue: 'Level {{level}} manager', level: 3 }),
      dataIndex: 'level_3',
      kind: 'control',
      keep: 3,
      render: (_, record) => (
        <UserPicker
          id={`escalation-l3-${record.board_id}`}
          value={getCurrentValue(record.board_id, 3)}
          onValueChange={(value) => handleManagerChange(record.board_id, 3, value || null)}
          users={users}
          userTypeFilter="internal"
          placeholder={t('escalationManager.noManager', { defaultValue: 'None' })}
          buttonWidth="full"
          labelStyle="none"
        />
      ),
    },
  ];

  if (loading) {
    return (
      <div className="flex items-center justify-center py-empty">
        <div className="animate-spin rounded-full h-control w-control border-b-2 border-primary-500" />
      </div>
    );
  }

  return (
    <SettingsSection
      title={t('escalationManager.title', { defaultValue: 'Escalation managers' })}
      description={t('escalationManager.description', {
        defaultValue: 'Configure escalation managers for each board. When a ticket reaches an escalation threshold, the assigned manager will be added to the ticket and notified via in-app notification and email.',
      })}
      actions={(
        <Button
          id="refresh-escalation-configs"
          variant="outline"
          onClick={fetchData}
          disabled={loading || saving}
        >
          <RefreshCw className="h-4 w-4" />
          {t('escalationManager.refresh', { defaultValue: 'Refresh' })}
        </Button>
      )}
    >
      <Alert>
        <Info className="h-4 w-4" />
        <AlertDescription>
          <strong>{t('escalationManager.levels.title', { defaultValue: 'Escalation levels:' })}</strong>
          <ul className="list-disc list-inside mt-head space-y-fact">
            <li><strong>{t('escalationManager.levels.label', { defaultValue: 'Level {{level}}:', level: 1 })}</strong> {t('escalationManager.levels.trigger', { defaultValue: 'Typically triggered at {{percent}}% of SLA time elapsed', percent: 70 })}</li>
            <li><strong>{t('escalationManager.levels.label', { defaultValue: 'Level {{level}}:', level: 2 })}</strong> {t('escalationManager.levels.trigger', { defaultValue: 'Typically triggered at {{percent}}% of SLA time elapsed', percent: 90 })}</li>
            <li><strong>{t('escalationManager.levels.label', { defaultValue: 'Level {{level}}:', level: 3 })}</strong> {t('escalationManager.levels.triggerBreach', { defaultValue: 'Typically triggered at {{percent}}% of SLA time elapsed (breach)', percent: 110 })}</li>
          </ul>
          <p className="mt-head">
            {t('escalationManager.levels.thresholdsHint', { defaultValue: "Escalation thresholds can be configured per priority in each SLA policy's targets." })}
          </p>
        </AlertDescription>
      </Alert>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {configs.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t('escalationManager.noBoards', { defaultValue: 'No boards found. Create a board first to configure escalation managers.' })}
        </p>
      ) : (
        <DataTable
          data={configs}
          columns={columns}
          pagination={false}
        />
      )}

      <SettingsRow className="items-center">
        <FormActions
          id="escalation-configs"
          saveId="save-escalation-configs"
          mode="edit"
          isSaving={saving}
          saveDisabled={pendingChanges.size === 0}
          onSave={handleSaveChanges}
        />
        {pendingChanges.size > 0 && (
          <span className="text-sm text-amber-600">
            {t('escalationManager.unsavedChanges', { defaultValue: '{{count}} unsaved changes', count: pendingChanges.size })}
          </span>
        )}
      </SettingsRow>
    </SettingsSection>
  );
};
