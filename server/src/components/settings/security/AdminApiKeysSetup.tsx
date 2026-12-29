'use client';

// Auth-owned admin API key management UI.

import { useState, useEffect, useMemo, useCallback } from 'react';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { dateFilter, selectFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  adminListApiKeys,
  adminDeactivateApiKey,
} from '@/lib/actions/apiKeyActions';
import {
  clearApiRateLimitForKey,
  getApiRateLimitsForKeys,
  setApiRateLimitForKey,
  type ApiRateLimitSettingsValue,
  type ApiRateLimitSettingsView,
} from '@/lib/actions/apiKeyRateLimitActions';
import { ApiKeyPrincipalCell } from '@enterprise/components/service-principals/ApiKeyPrincipalCell';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { dateFromString } from '@alga-psa/ui/lib/dateInput';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export interface AdminApiKey {
  api_key_id: string;
  description: string | null;
  username: string;
  first_name: string | null;
  last_name: string | null;
  /** Owner's user type; `service` marks a service principal (EE renders it with a badge). */
  user_type?: string | null;
  created_at: Date;
  last_used_at: Date | null;
  expires_at: Date | null;
  active: boolean;
}

export default function AdminApiKeysSetup() {
  const { t } = useTranslation('msp/profile');
  // toLocaleString() with no locale renders in the browser's locale, not the
  // app's; useFormatters is bound to the resolved i18n locale.
  const { formatDate } = useFormatters();
  const [apiKeys, setApiKeys] = useState<AdminApiKey[]>([]);
  const [rateLimitsByKey, setRateLimitsByKey] = useState<Record<string, ApiRateLimitSettingsView>>({});
  const [rateLimitDrafts, setRateLimitDrafts] = useState<Record<string, ApiRateLimitSettingsValue>>({});
  const [editingRateLimitKeyId, setEditingRateLimitKeyId] = useState<string | null>(null);
  const [savingRateLimitKeyId, setSavingRateLimitKeyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const list = useListController({
    id: 'admin-api-keys',
    search: { placeholder: t('security.apiKeys.admin.searchPlaceholder') },
    filters: [
      selectFilter({
        key: 'status',
        name: t('security.apiKeys.list.columns.status'),
        options: [
          { value: 'all', label: t('security.apiKeys.list.filters.allStatuses') },
          { value: 'active', label: t('security.apiKeys.list.filters.active') },
          { value: 'inactive', label: t('security.apiKeys.list.filters.inactive') },
        ],
        defaultValue: 'active',
      }),
      dateFilter({ key: 'lastUsedAfter', name: t('security.apiKeys.list.filters.lastUsedAfter') }),
      dateFilter({ key: 'expiresBefore', name: t('security.apiKeys.list.filters.expiresBefore') }),
    ],
    address: { prefix: 'keys.' },
    rows: apiKeys,
    match: (key, { search, values }) => {
      if (values.status !== 'all' && key.active !== (values.status === 'active')) return false;
      const term = search.toLowerCase();
      const fullName = [key.first_name, key.last_name].filter(Boolean).join(' ');
      if (term && ![key.description, key.username, fullName].some((text) => text?.toLowerCase().includes(term))) return false;
      const lastUsedAfter = dateFromString(values.lastUsedAfter);
      if (lastUsedAfter && !(key.last_used_at && key.last_used_at >= lastUsedAfter)) return false;
      const expiresBefore = dateFromString(values.expiresBefore);
      return !expiresBefore || Boolean(key.expires_at && key.expires_at <= expiresBefore);
    },
  });

  useEffect(() => {
    loadApiKeys();
  }, []);

  const seedRateLimitDraft = useCallback((view: ApiRateLimitSettingsView) => {
    setRateLimitDrafts((previous) => ({
      ...previous,
      [view.apiKeyId]: view.override ?? view.effective,
    }));
  }, []);

  const loadRateLimits = useCallback(async (keys: AdminApiKey[]) => {
    if (keys.length === 0) {
      setRateLimitsByKey({});
      setRateLimitDrafts({});
      return;
    }

    const views = await getApiRateLimitsForKeys(keys.map((key) => key.api_key_id));
    if (isActionMessageError(views) || isActionPermissionError(views)) {
      setError(getErrorMessage(views));
      setRateLimitsByKey({});
      setRateLimitDrafts({});
      return;
    }
    const nextViews = Object.fromEntries(views.map((view) => [view.apiKeyId, view]));
    const nextDrafts = Object.fromEntries(
      views.map((view) => [view.apiKeyId, view.override ?? view.effective]),
    );

    setRateLimitsByKey(nextViews);
    setRateLimitDrafts(nextDrafts);
  }, []);

  const loadApiKeys = async () => {
    try {
      const keysRaw = await adminListApiKeys();
      if (isActionMessageError(keysRaw) || isActionPermissionError(keysRaw)) {
        setApiKeys([]);
        setRateLimitsByKey({});
        setRateLimitDrafts({});
        setError(getErrorMessage(keysRaw));
        return;
      }
      // Map string date fields to Date objects
      const formattedKeys = keysRaw.map((key: any) => ({
        ...key,
        created_at: new Date(key.created_at),
        last_used_at: key.last_used_at ? new Date(key.last_used_at) : null,
        expires_at: key.expires_at ? new Date(key.expires_at) : null,
      }));
      await loadRateLimits(formattedKeys);
      setApiKeys(formattedKeys);
      setError(null);
    } catch (error) {
      console.error('Failed to load API keys:', error);
      setError(t('security.apiKeys.admin.errors.loadFailed'));
    }
  };

  const handleRateLimitDraftChange = useCallback((
    apiKeyId: string,
    field: keyof ApiRateLimitSettingsValue,
    value: string,
  ) => {
    const parsed = Number.parseInt(value, 10);
    setRateLimitDrafts((previous) => ({
      ...previous,
      [apiKeyId]: {
        ...(previous[apiKeyId] ?? { maxTokens: 120, refillPerMin: 60 }),
        [field]: Number.isFinite(parsed) ? parsed : 0,
      },
    }));
  }, []);

  const handleEditRateLimit = useCallback((view: ApiRateLimitSettingsView) => {
    seedRateLimitDraft(view);
    setEditingRateLimitKeyId(view.apiKeyId);
  }, [seedRateLimitDraft]);

  const handleCancelRateLimitEdit = useCallback((view: ApiRateLimitSettingsView) => {
    seedRateLimitDraft(view);
    setEditingRateLimitKeyId(null);
  }, [seedRateLimitDraft]);

  const handleSaveRateLimit = useCallback(async (apiKeyId: string) => {
    const draft = rateLimitDrafts[apiKeyId];
    if (!draft) {
      return;
    }

    try {
      setSavingRateLimitKeyId(apiKeyId);
      const updatedView = await setApiRateLimitForKey(apiKeyId, draft);
      if (isActionMessageError(updatedView) || isActionPermissionError(updatedView)) {
        setError(getErrorMessage(updatedView));
        return;
      }
      setRateLimitsByKey((previous) => ({ ...previous, [apiKeyId]: updatedView }));
      seedRateLimitDraft(updatedView);
      setEditingRateLimitKeyId(null);
      setError(null);
    } catch (error) {
      console.error('Failed to save API rate limit override:', error);
      setError(t('security.apiKeys.rateLimit.errors.saveFailed'));
    } finally {
      setSavingRateLimitKeyId(null);
    }
  }, [rateLimitDrafts, seedRateLimitDraft, t]);

  const handleClearRateLimit = useCallback(async (apiKeyId: string) => {
    try {
      setSavingRateLimitKeyId(apiKeyId);
      const updatedView = await clearApiRateLimitForKey(apiKeyId);
      if (isActionMessageError(updatedView) || isActionPermissionError(updatedView)) {
        setError(getErrorMessage(updatedView));
        return;
      }
      setRateLimitsByKey((previous) => ({ ...previous, [apiKeyId]: updatedView }));
      seedRateLimitDraft(updatedView);
      if (editingRateLimitKeyId === apiKeyId) {
        setEditingRateLimitKeyId(null);
      }
      setError(null);
    } catch (error) {
      console.error('Failed to clear API rate limit override:', error);
      setError(t('security.apiKeys.rateLimit.errors.clearFailed'));
    } finally {
      setSavingRateLimitKeyId(null);
    }
  }, [editingRateLimitKeyId, seedRateLimitDraft, t]);

  const handleDeactivateKey = async (keyId: string) => {
    try {
      const result = await adminDeactivateApiKey(keyId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      await loadApiKeys();
      setError(null);
    } catch (error) {
      console.error('Failed to deactivate API key:', error);
      setError(t('security.apiKeys.admin.errors.deactivateFailed'));
    }
  };

  const columns: ColumnDefinition<AdminApiKey>[] = useMemo(() => [
    {
      title: t('security.apiKeys.admin.columns.user'),
      dataIndex: 'username',
      width: '15%',
      minWidth: '130px',
      render: (_: string, record: AdminApiKey) => {
        const name = [record.first_name, record.last_name].filter(Boolean).join(' ');
        const displayName = name || record.username;
        return (
          <ApiKeyPrincipalCell
            userType={record.user_type}
            displayName={displayName}
            fallback={displayName}
          />
        );
      },
    },
    {
      title: t('security.apiKeys.list.columns.description'),
      dataIndex: 'description',
      keep: 1,
      width: '20%',
      minWidth: '140px',
    },
    {
      title: t('security.apiKeys.list.columns.created'),
      dataIndex: 'created_at',
      keep: 6,
      width: '15%',
      minWidth: '110px',
      render: (value: Date) => formatDate(new Date(value), { dateStyle: 'medium', timeStyle: 'short' }),
    },
    {
      title: t('security.apiKeys.list.columns.lastUsed'),
      dataIndex: 'last_used_at',
      keep: 4,
      width: '15%',
      minWidth: '110px',
      render: (value: Date | null) => value ? formatDate(new Date(value), { dateStyle: 'medium', timeStyle: 'short' }) : t('security.apiKeys.list.never'),
    },
    {
      title: t('security.apiKeys.list.columns.expires'),
      dataIndex: 'expires_at',
      keep: 3,
      width: '15%',
      minWidth: '110px',
      render: (value: Date | null) => value ? formatDate(new Date(value), { dateStyle: 'medium', timeStyle: 'short' }) : t('security.apiKeys.list.never'),
    },
    {
      title: t('security.apiKeys.rateLimit.columnTitle'),
      dataIndex: 'api_key_id',
      keep: 5,
      width: '25%',
      minWidth: '230px',
      render: (_: string, record: AdminApiKey) => {
        const view = rateLimitsByKey[record.api_key_id];
        if (!view) {
          return <span className="text-sm text-gray-500">{t('security.apiKeys.rateLimit.loading')}</span>;
        }

        const draft = rateLimitDrafts[record.api_key_id] ?? view.override ?? view.effective;
        const isEditing = editingRateLimitKeyId === record.api_key_id;
        const isSaving = savingRateLimitKeyId === record.api_key_id;
        const sourceLabel = t(`security.apiKeys.rateLimit.sourceLabels.${view.source}`);
        const remainingText = view.bucketState
          ? t('security.apiKeys.rateLimit.remaining', {
              remaining: view.bucketState.remaining,
              maxTokens: view.bucketState.maxTokens,
            })
          : t('security.apiKeys.rateLimit.remainingUnavailable');

        return (
          <div className="space-y-2 text-sm">
            <div>
              <div className="font-medium">
                {t('security.apiKeys.rateLimit.summary', {
                  maxTokens: view.effective.maxTokens,
                  refillPerMin: view.effective.refillPerMin,
                })}
              </div>
              <div className="text-gray-500">
                {t('security.apiKeys.rateLimit.source', { label: sourceLabel })}
                {remainingText}
              </div>
            </div>

            {isEditing ? (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    id={`api-rate-limit-max-tokens-${record.api_key_id}`}
                    type="number"
                    min={1}
                    value={String(draft.maxTokens)}
                    onChange={(event) =>
                      handleRateLimitDraftChange(record.api_key_id, 'maxTokens', event.target.value)
                    }
                  />
                  <Input
                    id={`api-rate-limit-refill-${record.api_key_id}`}
                    type="number"
                    min={1}
                    value={String(draft.refillPerMin)}
                    onChange={(event) =>
                      handleRateLimitDraftChange(record.api_key_id, 'refillPerMin', event.target.value)
                    }
                  />
                </div>
                <div className="flex gap-2">
                  {view.override ? (
                    <Button
                      id={`reset-api-rate-limit-${record.api_key_id}`}
                      size="sm"
                      variant="ghost"
                      onClick={() => handleClearRateLimit(record.api_key_id)}
                      disabled={isSaving}
                    >
                      {t('security.apiKeys.rateLimit.actions.reset')}
                    </Button>
                  ) : null}
                  <Button
                    id={`cancel-api-rate-limit-${record.api_key_id}`}
                    size="sm"
                    variant="ghost"
                    onClick={() => handleCancelRateLimitEdit(view)}
                    disabled={isSaving}
                  >
                    {t('security.apiKeys.rateLimit.actions.cancel')}
                  </Button>
                  <Button
                    id={`save-api-rate-limit-${record.api_key_id}`}
                    size="sm"
                    onClick={() => handleSaveRateLimit(record.api_key_id)}
                    disabled={isSaving}
                  >
                    {t('common:actions.save')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex gap-2">
                <Button
                  id={`edit-api-rate-limit-${record.api_key_id}`}
                  size="sm"
                  variant="ghost"
                  onClick={() => handleEditRateLimit(view)}
                >
                  {view.override
                    ? t('security.apiKeys.rateLimit.actions.edit')
                    : t('security.apiKeys.rateLimit.actions.override')}
                </Button>
                {view.override ? (
                  <Button
                    id={`clear-api-rate-limit-${record.api_key_id}`}
                    size="sm"
                    variant="ghost"
                    onClick={() => handleClearRateLimit(record.api_key_id)}
                    disabled={isSaving}
                  >
                    {t('security.apiKeys.rateLimit.actions.reset')}
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: t('security.apiKeys.list.columns.status'),
      dataIndex: 'active',
      keep: 2,
      width: '10%',
      minWidth: '96px',
      render: (value: boolean) => (
        <Badge variant={value ? 'success' : 'error'}>
          {value ? t('security.apiKeys.list.status.active') : t('security.apiKeys.list.status.inactive')}
        </Badge>
      ),
    },
    {
      title: t('security.apiKeys.list.columns.actions'),
      dataIndex: 'actions',
      width: '10%',
      minWidth: '130px',
      render: (_: any, record: AdminApiKey) => (
        record.active ? (
          <Button
            id={`admin-deactivate-api-key-${record.api_key_id}`}
            variant="destructive"
            onClick={() => handleDeactivateKey(record.api_key_id)}
            className="text-sm"
          >
            {t('security.apiKeys.list.deactivate')}
          </Button>
        ) : null
      ),
    }
  ], [
    editingRateLimitKeyId,
    handleCancelRateLimitEdit,
    handleClearRateLimit,
    handleDeactivateKey,
    handleEditRateLimit,
    handleRateLimitDraftChange,
    handleSaveRateLimit,
    rateLimitDrafts,
    rateLimitsByKey,
    savingRateLimitKeyId,
    t,
  ]);

  return (
    <SettingsSection
      wide
      title={t('security.apiKeys.admin.title')}
      description={t('security.apiKeys.admin.description')}
    >
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <ListFilterToolbar controller={list} />
      <DataTable
        id="admin-api-keys-table"
        columns={columns}
        pagination={true}
        {...list.table}
      />
    </SettingsSection>
  );
}
