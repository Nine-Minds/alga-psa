'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Badge } from '@alga-psa/ui/components/Badge';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  addDocumentFetchHost,
  disableBuiltinDocumentFetchHost,
  enableBuiltinDocumentFetchHost,
  listDocumentFetchHosts,
  removeDocumentFetchHost,
} from '@/lib/actions/documentFetchHostActions';
import type {
  BuiltinHostView,
  CustomHostView,
  FetchHostSettingsView,
} from '@/lib/api/services/documents/fetchHostSettings';

/**
 * Settings > MCP Server > "Allowed download hosts". Governs which hosts the server may
 * download from when a document is attached by URL, for every caller (MCP, API, REST).
 * Read-only unless the user holds document:manage_fetch_hosts.
 */
export default function AllowedDownloadHostsCard() {
  const { t } = useTranslation('msp/settings');
  const [settings, setSettings] = useState<FetchHostSettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [hostInput, setHostInput] = useState('');
  const [noteInput, setNoteInput] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<CustomHostView | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listDocumentFetchHosts();
      if (res.success) {
        setSettings(res.settings);
        setError(null);
      } else {
        setError(res.error);
      }
    } catch {
      setError(t('mcpServer.downloadHosts.errors.load', { defaultValue: 'Failed to load allowed download hosts.' }));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const canManage = settings?.canManage ?? false;

  const run = async (fn: () => Promise<{ success: boolean; error?: string }>) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fn();
      if (!res.success) setError(res.error ?? null);
      await reload();
    } catch {
      setError(t('mcpServer.downloadHosts.errors.save', { defaultValue: 'Could not save the change.' }));
    } finally {
      setBusy(false);
    }
  };

  const closeAdd = () => {
    setAddOpen(false);
    setHostInput('');
    setNoteInput('');
    setAddError(null);
  };

  const submitAdd = async () => {
    setBusy(true);
    setAddError(null);
    try {
      const res = await addDocumentFetchHost({ hostPattern: hostInput, note: noteInput.trim() || null });
      if (!res.success) {
        setAddError(res.error);
        return;
      }
      closeAdd();
      await reload();
    } catch {
      setAddError(t('mcpServer.downloadHosts.errors.save', { defaultValue: 'Could not save the change.' }));
    } finally {
      setBusy(false);
    }
  };

  const builtinColumns: ColumnDefinition<BuiltinHostView>[] = [
    {
      title: t('mcpServer.downloadHosts.table.host', { defaultValue: 'Host' }),
      dataIndex: 'pattern',
      kind: 'name',
      render: (_v, r) => (
        <span className="flex items-center gap-2">
          <span className="font-mono text-xs">{r.pattern}</span>
          <Badge variant="default-muted">{t('mcpServer.downloadHosts.builtIn', { defaultValue: 'Built-in' })}</Badge>
        </span>
      ),
    },
    {
      title: t('mcpServer.downloadHosts.table.used', { defaultValue: 'Used for' }),
      dataIndex: 'label',
      kind: 'text',
      keep: 1,
    },
    {
      title: t('mcpServer.downloadHosts.table.allowed', { defaultValue: 'Allowed' }),
      dataIndex: 'enabled',
      kind: 'selection',
      keep: 'always',
      render: (_v, r) => (
        <Switch
          id={`download-host-builtin-${r.pattern}`}
          checked={r.enabled}
          disabled={!canManage || busy}
          onCheckedChange={(on) =>
            run(() => (on ? enableBuiltinDocumentFetchHost(r.pattern) : disableBuiltinDocumentFetchHost(r.pattern)))
          }
        />
      ),
    },
  ];

  const customColumns: ColumnDefinition<CustomHostView>[] = [
    {
      title: t('mcpServer.downloadHosts.table.host', { defaultValue: 'Host' }),
      dataIndex: 'hostPattern',
      kind: 'name',
      render: (_v, r) => <span className="font-mono text-xs">{r.hostPattern}</span>,
    },
    {
      title: t('mcpServer.downloadHosts.table.note', { defaultValue: 'Note' }),
      dataIndex: 'note',
      kind: 'longText',
      keep: 1,
      render: (_v, r) => r.note ?? '',
    },
    {
      title: t('mcpServer.downloadHosts.table.addedBy', { defaultValue: 'Added by' }),
      dataIndex: 'addedBy',
      kind: 'person',
      keep: 3,
      render: (_v, r) => r.addedBy ?? '',
    },
    {
      title: t('mcpServer.downloadHosts.table.addedOn', { defaultValue: 'Added on' }),
      dataIndex: 'addedAt',
      kind: 'date',
      keep: 2,
      render: (_v, r) => new Date(r.addedAt).toLocaleDateString(),
    },
    ...(canManage
      ? [
          {
            title: '',
            dataIndex: 'entryId',
            kind: 'actions',
            keep: 'always',
            render: (_v: unknown, r: CustomHostView) => (
              <Button
                id={`download-host-remove-${r.hostPattern}`}
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setRemoveTarget(r)}
              >
                {t('mcpServer.downloadHosts.remove', { defaultValue: 'Remove' })}
              </Button>
            ),
          } as ColumnDefinition<CustomHostView>,
        ]
      : []),
  ];

  return (
    // Above the tables: at the right, the five columns of the custom hosts lose "Remove" in most languages.
    <SettingsSection
      wide
      id="mcp-allowed-download-hosts"
      title={t('mcpServer.downloadHosts.title', { defaultValue: 'Allowed download hosts' })}
      description={t('mcpServer.downloadHosts.intro', {
        defaultValue:
          'When a document is attached by URL, AlgaPSA downloads it only from the hosts listed here. This applies to every caller that attaches documents, including AI agents, API clients and the REST API. Prefer bucket-specific hosts such as acme-uploads.s3.us-east-1.amazonaws.com over broad ones.',
      })}
    >
      {error && (
        <div id="download-hosts-error" className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-error-text))]">
          {error}
        </div>
      )}
      {!canManage && settings && (
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('mcpServer.downloadHosts.readOnly', {
            defaultValue: 'You can view this list. Changing it needs the "Manage download hosts" permission.',
          })}
        </p>
      )}
      {loading && !settings ? (
        <p className="text-sm text-[rgb(var(--color-text-500))]">{t('mcpServer.loading', { defaultValue: 'Loading…' })}</p>
      ) : (
        settings && (
          <>
            <DataTable id="download-hosts-builtin-table" data={settings.builtin} columns={builtinColumns} pagination={false} />
            {settings.custom.length > 0 ? (
              <DataTable id="download-hosts-custom-table" data={settings.custom} columns={customColumns} pagination={false} />
            ) : (
              <p className="text-sm text-[rgb(var(--color-text-500))]">
                {t('mcpServer.downloadHosts.empty', { defaultValue: 'No custom hosts yet.' })}
              </p>
            )}
          </>
        )
      )}
      {canManage && (
        <SettingsRow>
          <CreateButton
            id="download-hosts-add"
            variant="outline"
            onClick={() => setAddOpen(true)}
            disabled={busy}
            label={t('mcpServer.downloadHosts.add', { defaultValue: 'Add host' })}
          />
        </SettingsRow>
      )}

      <Dialog
        id="download-hosts-add-dialog"
        isOpen={addOpen}
        onClose={closeAdd}
        title={t('mcpServer.downloadHosts.addTitle', { defaultValue: 'Add allowed download host' })}
        footer={
          <FormActions
            id="allowed-download-hosts-card"
            form="allowed-download-hosts-card-form"
            mode="create"
            cancelId="download-host-add-cancel"
            saveId="download-host-add-submit"
            saveLabel={t('mcpServer.downloadHosts.add', { defaultValue: 'Add host' })}
            onCancel={closeAdd}
            isSaving={busy}
          />
        }
      >
        <DialogContent>
          <Form id="allowed-download-hosts-card-form" onSubmit={() => void (submitAdd)()}>
          <div className="space-y-field">
            <FormField label={t('mcpServer.downloadHosts.fields.host', { defaultValue: 'Host' })} required error={!hostInput.trim() ? t('common:form.missing.enterValue') : null} help={t('mcpServer.downloadHosts.fields.hostHelp', {
                  defaultValue: 'A hostname, or *.example.com to allow every subdomain.',
                })}>
              <Input
                id="download-host-input"
                value={hostInput}
                onChange={(e) => setHostInput(e.target.value)}
                placeholder="acme-uploads.s3.us-east-1.amazonaws.com"
              />
            </FormField>
            <FormField label={t('mcpServer.downloadHosts.fields.note', { defaultValue: 'Note (optional)' })}>
              <Input id="download-host-note" value={noteInput} onChange={(e) => setNoteInput(e.target.value)} />
            </FormField>
            {addError && (
              <p id="download-host-add-error" className="text-sm text-[rgb(var(--badge-error-text))]">
                {addError}
              </p>
            )}
          </div>
          </Form>
        </DialogContent>
      </Dialog>

      <ConfirmationDialog
        id="download-host-remove-dialog"
        isOpen={removeTarget !== null}
        onClose={() => setRemoveTarget(null)}
        onConfirm={async () => {
          const target = removeTarget;
          setRemoveTarget(null);
          if (target) await run(() => removeDocumentFetchHost(target.entryId));
        }}
        title={t('mcpServer.downloadHosts.removeTitle', { defaultValue: 'Remove host?' })}
        message={t('mcpServer.downloadHosts.removeMessage', {
          defaultValue: 'Downloads from {{host}} will stop working until it is added again.',
          host: removeTarget?.hostPattern ?? '',
        })}
        confirmLabel={t('mcpServer.downloadHosts.remove', { defaultValue: 'Remove' })}
      />
    </SettingsSection>
  );
}
