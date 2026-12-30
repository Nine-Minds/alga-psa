'use client';

// Auth-owned API key management UI.

import { useState, useEffect, useMemo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { SettingsField, SettingsRow, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { dateFilter, selectFilter } from '@alga-psa/ui/components/ListFilters';
import { DateTimePicker } from '@alga-psa/ui/components/DateTimePicker';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { dateFromString, dateTimeFromString, dateTimeToString } from '@alga-psa/ui/lib/dateInput';
import type { ColumnDefinition } from '@alga-psa/types';
import { createApiKey, deactivateApiKey, listApiKeys } from '@/lib/actions/apiKeyActions';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export interface ApiKey {
  api_key_id: string;
  description: string | null;
  created_at: Date;
  last_used_at: Date | null;
  expires_at: Date | null;
  active: boolean;
}

export default function ApiKeysSetup() {
  const { t } = useTranslation('msp/profile');
  // toLocaleString() with no locale renders in the browser's locale, not the
  // app's; useFormatters is bound to the resolved i18n locale.
  const { formatDate } = useFormatters();
  const [description, setDescription] = useState('');
  const [expirationDate, setExpirationDate] = useState('');
  const [apiKeys, setApiKeys] = useState<ApiKey[]>([]);
  const [showNewKeyDialog, setShowNewKeyDialog] = useState(false);
  const [newKeyValue, setNewKeyValue] = useState('');
  const router = useRouter();

  const list = useListController({
    id: 'api-keys',
    search: { placeholder: t('security.apiKeys.list.searchPlaceholder', 'Search by description') },
    filters: [
      selectFilter({
        key: 'status',
        name: t('security.apiKeys.list.columns.status', 'Status'),
        options: [
          { value: 'all', label: t('security.apiKeys.list.filters.allStatuses', 'All statuses') },
          { value: 'active', label: t('security.apiKeys.list.filters.active', 'Active') },
          { value: 'inactive', label: t('security.apiKeys.list.filters.inactive', 'Inactive') },
        ],
        defaultValue: 'active',
      }),
      dateFilter({ key: 'lastUsedAfter', name: t('security.apiKeys.list.filters.lastUsedAfter', 'Last used after') }),
      dateFilter({ key: 'expiresBefore', name: t('security.apiKeys.list.filters.expiresBefore', 'Expires before') }),
    ],
    // The profile page has other tabs, so its address says which list these belong to.
    address: { prefix: 'keys.' },
    rows: apiKeys,
    match: (key, { search, values }) => {
      if (values.status !== 'all' && key.active !== (values.status === 'active')) return false;
      if (search && !key.description?.toLowerCase().includes(search.toLowerCase())) return false;
      const lastUsedAfter = dateFromString(values.lastUsedAfter);
      if (lastUsedAfter && !(key.last_used_at && key.last_used_at >= lastUsedAfter)) return false;
      const expiresBefore = dateFromString(values.expiresBefore);
      return !expiresBefore || Boolean(key.expires_at && key.expires_at <= expiresBefore);
    },
  });

  const loadApiKeys = useCallback(async () => {
    try {
      const keysRaw = await listApiKeys();
      // Map string date fields to Date objects.
      const formattedKeys = keysRaw.map((key: any) => ({
        ...key,
        created_at: new Date(key.created_at),
        last_used_at: key.last_used_at ? new Date(key.last_used_at) : null,
        expires_at: key.expires_at ? new Date(key.expires_at) : null,
      }));
      setApiKeys(formattedKeys);
    } catch (error) {
      console.error('Failed to load API keys:', error);
    }
  }, []);

  useEffect(() => {
    loadApiKeys();
  }, [loadApiKeys, t]);

  const handleCreateKey = async () => {
    try {
      const result = await createApiKey(
        description,
        expirationDate ? new Date(expirationDate).toISOString() : undefined
      );
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        handleError(result, t('security.apiKeys.generate.createFailed', 'Failed to create API key'));
        return;
      }
      setNewKeyValue(result.api_key);
      setShowNewKeyDialog(true);
      setDescription('');
      setExpirationDate('');
      await loadApiKeys();
    } catch (error) {
      console.error('Failed to create API key:', error);
      toast.error(getErrorMessage(error));
    }
  };

  const handleDeactivateKey = useCallback(async (keyId: string) => {
    try {
      const result = await deactivateApiKey(keyId);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        handleError(result, t('security.apiKeys.list.deactivateFailed', 'Failed to deactivate API key'));
        return;
      }
      await loadApiKeys();
    } catch (error) {
      console.error('Failed to deactivate API key:', error);
      toast.error(getErrorMessage(error));
    }
  }, [loadApiKeys]);

  const handleDownloadKey = useCallback(() => {
    try {
      const blob = new Blob([newKeyValue], { type: 'text/plain;charset=utf-8' });
      const downloadUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = downloadUrl;
      anchor.download = 'api-key.txt';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(downloadUrl);
    } catch (error) {
      handleError(error, t('security.apiKeys.newKeyDialog.downloadFailed', 'Failed to download API key'));
    }
  }, [newKeyValue, t]);

  const columns: ColumnDefinition<ApiKey>[] = useMemo(() => [
    {
      title: t('security.apiKeys.list.columns.description', 'Description'),
      dataIndex: 'description',
      width: '20%',
      minWidth: '120px',
    },
    {
      title: t('security.apiKeys.list.columns.created', 'Created'),
      dataIndex: 'created_at',
      keep: 4,
      width: '20%',
      minWidth: '110px',
      render: (value: Date) => formatDate(new Date(value), { dateStyle: 'medium', timeStyle: 'short' }),
    },
    {
      title: t('security.apiKeys.list.columns.lastUsed', 'Last used'),
      dataIndex: 'last_used_at',
      keep: 3,
      width: '20%',
      minWidth: '110px',
      render: (value: Date | null) => value ? formatDate(new Date(value), { dateStyle: 'medium', timeStyle: 'short' }) : t('security.apiKeys.list.never', 'Never'),
    },
    {
      title: t('security.apiKeys.list.columns.expires', 'Expires'),
      dataIndex: 'expires_at',
      keep: 2,
      width: '20%',
      minWidth: '110px',
      render: (value: Date | null) => value ? formatDate(new Date(value), { dateStyle: 'medium', timeStyle: 'short' }) : t('security.apiKeys.list.never', 'Never'),
    },
    {
      title: t('security.apiKeys.list.columns.status', 'Status'),
      dataIndex: 'active',
      keep: 1,
      width: '10%',
      minWidth: '96px',
      render: (value: boolean) => (
        <Badge variant={value ? 'success' : 'error'}>
          {value ? t('security.apiKeys.list.status.active', 'Active') : t('security.apiKeys.list.status.inactive', 'Inactive')}
        </Badge>
      ),
    },
    {
      title: t('security.apiKeys.list.columns.actions', 'Actions'),
      dataIndex: 'actions',
      width: '10%',
      minWidth: '120px',
      render: (_: any, record: ApiKey) => (
        record.active ? (
          <Button
            id={`deactivate-api-key-${record.api_key_id}`}
            variant="destructive"
            onClick={() => handleDeactivateKey(record.api_key_id)}
            className="text-sm"
          >
            {t('security.apiKeys.list.deactivate', 'Deactivate')}
          </Button>
        ) : null
      ),
    }
  ], [handleDeactivateKey, t]);

  return (
    <SettingsSections>
      <SettingsSection
        title={t('security.apiKeys.generate.title', 'Generate API key')}
        description={t('security.apiKeys.generate.sectionDescription')}
      >
        <SettingsField label={t('security.apiKeys.generate.description', 'Description')} htmlFor="api-key-description">
          <Input
            id="api-key-description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t('security.apiKeys.generate.descriptionPlaceholder', 'e.g., Development API key')}
          />
        </SettingsField>
        <SettingsField label={t('security.apiKeys.generate.expiration', 'Expiration date (optional)')} htmlFor="api-key-expiration">
          <DateTimePicker
            id="api-key-expiration"
            label={t('security.apiKeys.generate.expiration', 'Expiration date (optional)')}
            placeholder={t('security.apiKeys.generate.expiration', 'Expiration date (optional)')}
            clearable
            value={dateTimeFromString(expirationDate)}
            onChange={(date) => setExpirationDate(dateTimeToString(date))}
          />
        </SettingsField>
        <SettingsRow>
          <Button
            id="generate-api-key-button"
            onClick={handleCreateKey}
            disabled={!description}
          >
            {t('security.apiKeys.generate.submit', 'Generate new API key')}
          </Button>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection
        wide
        title={t('security.apiKeys.list.title', 'Your API keys')}
        description={t('security.apiKeys.list.description')}
      >
        <ListFilterToolbar controller={list} />
        <DataTable
          id="api-keys-table"
          columns={columns}
          pagination={true}
          {...list.table}
        />
      </SettingsSection>

      <Dialog
        isOpen={showNewKeyDialog}
        onClose={() => setShowNewKeyDialog(false)}
        title={t('security.apiKeys.newKeyDialog.title', 'API key generated')}
      >
        <DialogContent>
          <div className="space-y-4">
            <p className="text-sm text-gray-500">
              {t('security.apiKeys.newKeyDialog.warning', 'Please copy your API key now. For security reasons, it will not be shown again.')}
            </p>
            <div className="p-4 bg-gray-50 rounded-md">
              <code className="text-sm break-all">{newKeyValue}</code>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <Button
                id="copy-api-key-button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(newKeyValue);
                    toast.success(t('security.apiKeys.newKeyDialog.copySuccess', 'API key copied to clipboard!'));
                  } catch (error) {
                    handleError(error, t('security.apiKeys.newKeyDialog.copyFailed', 'Failed to copy API key to clipboard'));
                  }
                }}
                className="w-full"
              >
                {t('security.apiKeys.newKeyDialog.copy', 'Copy to clipboard')}
              </Button>
              <Button
                id="download-api-key-button"
                onClick={handleDownloadKey}
                variant="outline"
                className="w-full"
              >
                {t('security.apiKeys.newKeyDialog.download', 'Download as .txt')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </SettingsSections>
  );
}
