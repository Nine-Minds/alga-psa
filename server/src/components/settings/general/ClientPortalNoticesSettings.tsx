'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { MoreVertical } from 'lucide-react';
import { toast } from 'react-hot-toast';
import {
  NOTICE_DEFAULT_LOCALE_KEY,
  type NoticeSeverity,
  type NoticeStatus,
} from '@alga-psa/client-portal/lib/clientPortalNotices';
import type { NoticeListItem } from '@alga-psa/client-portal/lib/clientPortalNoticesDb';
import {
  deleteClientPortalNotice,
  listClientPortalNotices,
} from '@alga-psa/client-portal/actions/client-portal-actions/clientPortalNoticeActions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { ColumnDefinition } from '@alga-psa/types';
import ClientPortalNoticeDialog from './ClientPortalNoticeDialog';

const SEVERITY_BADGE: Record<NoticeSeverity, BadgeVariant> = { info: 'info', warning: 'warning', critical: 'error' };
const STATUS_BADGE: Record<NoticeStatus, BadgeVariant> = { live: 'success', scheduled: 'info', expired: 'default-muted' };

const MESSAGE_PREVIEW_LENGTH = 80;
const AUDIENCE_NAMES_SHOWN = 3;

type ListState =
  | { kind: 'loading' }
  | { kind: 'ready'; notices: NoticeListItem[] }
  | { kind: 'refused' }
  | { kind: 'failed' };

const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * Settings → Client Portal → Notices: the authoring table for portal notices, with the
 * add/edit dialog, live preview and delete confirmation.
 */
export function ClientPortalNoticesSettings() {
  const { t } = useTranslation('msp/settings');
  const { formatDate } = useFormatters();
  const [list, setList] = useState<ListState>({ kind: 'loading' });
  const [dialog, setDialog] = useState<{ open: boolean; noticeId: string | null }>({ open: false, noticeId: null });
  const [deleteTarget, setDeleteTarget] = useState<NoticeListItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const result = await listClientPortalNotices();
      setList(isActionPermissionError(result) ? { kind: 'refused' } : { kind: 'ready', notices: result });
    } catch {
      setList({ kind: 'failed' });
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const formatMoment = (value: Date | string) =>
    formatDate(value, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const result = await deleteClientPortalNotice(deleteTarget.notice_id);
      if (isActionPermissionError(result)) {
        toast.error(t('clientPortalNotices.errors.permissionDenied', {
          defaultValue: 'You do not have permission to manage client portal notices.',
        }));
      } else if (result.success === true || result.code === 'not_found') {
        // A notice that is already gone is the outcome the author wanted.
        toast.success(t('clientPortalNotices.delete.success', { defaultValue: 'Notice deleted.' }));
        setDeleteTarget(null);
        await refresh();
      }
    } catch {
      toast.error(t('clientPortalNotices.errors.deleteFailed', { defaultValue: 'Could not delete the notice. Try again.' }));
    } finally {
      setDeleting(false);
    }
  };

  const audienceText = (notice: NoticeListItem): string => {
    if (notice.audience_type === 'all') return t('clientPortalNotices.audience.all', { defaultValue: 'All clients' });
    const names = notice.audience_type === 'clients' ? notice.audience_client_names : notice.audience_tag_names;
    if (names.length === 0) return t('clientPortalNotices.table.noAudience', { defaultValue: 'No matching targets' });
    const shown = names.slice(0, AUDIENCE_NAMES_SHOWN).join(', ');
    const more = names.length - AUDIENCE_NAMES_SHOWN;
    const list = more > 0
      ? t('clientPortalNotices.table.audienceMore', { names: shown, more, defaultValue: '{{names}} +{{more}} more' })
      : shown;
    return notice.audience_type === 'tags'
      ? t('clientPortalNotices.table.audienceTags', { names: list, defaultValue: 'Tagged: {{names}}' })
      : list;
  };

  const columns: ColumnDefinition<NoticeListItem>[] = [
    {
      title: t('clientPortalNotices.table.message', { defaultValue: 'Message' }),
      dataIndex: 'content',
      kind: 'name',
      render: (_value: unknown, record: NoticeListItem) => (
        <span className="font-medium">
          {truncate(record.content[NOTICE_DEFAULT_LOCALE_KEY]?.message ?? '', MESSAGE_PREVIEW_LENGTH)}
        </span>
      ),
    },
    {
      title: t('clientPortalNotices.table.severity', { defaultValue: 'Severity' }),
      dataIndex: 'severity',
      kind: 'status',
      render: (_value: unknown, record: NoticeListItem) => (
        <Badge variant={SEVERITY_BADGE[record.severity]}>
          {t(`clientPortalNotices.severity.${record.severity}`, {
            defaultValue: record.severity === 'info' ? 'Info' : record.severity === 'warning' ? 'Warning' : 'Critical',
          })}
        </Badge>
      ),
    },
    {
      title: t('clientPortalNotices.table.audience', { defaultValue: 'Audience' }),
      dataIndex: 'audience_type',
      kind: 'longText',
      render: (_value: unknown, record: NoticeListItem) => audienceText(record),
    },
    {
      title: t('clientPortalNotices.table.schedule', { defaultValue: 'Schedule' }),
      dataIndex: 'starts_at',
      kind: 'text',
      render: (_value: unknown, record: NoticeListItem) => (
        <span className="whitespace-normal">
          {record.starts_at
            ? formatMoment(record.starts_at)
            : t('clientPortalNotices.table.startsImmediately', { defaultValue: 'Immediately' })}
          {' → '}
          {record.ends_at
            ? formatMoment(record.ends_at)
            : t('clientPortalNotices.table.noEnd', { defaultValue: 'No end date' })}
        </span>
      ),
    },
    {
      title: t('clientPortalNotices.table.status', { defaultValue: 'Status' }),
      dataIndex: 'status',
      kind: 'status',
      render: (_value: unknown, record: NoticeListItem) => (
        <Badge variant={STATUS_BADGE[record.status]} id={`client-portal-notice-status-${record.notice_id}`}>
          {t(`clientPortalNotices.status.${record.status}`, {
            defaultValue: record.status === 'live' ? 'Live' : record.status === 'scheduled' ? 'Scheduled' : 'Expired',
          })}
        </Badge>
      ),
    },
    {
      title: t('clientPortalNotices.table.actions', { defaultValue: 'Actions' }),
      dataIndex: 'actions',
      kind: 'actions',
      render: (_value: unknown, record: NoticeListItem) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`client-portal-notice-actions-${record.notice_id}`}
              variant="ghost"
              className="h-control w-control p-0"
              aria-label={t('clientPortalNotices.table.actions', { defaultValue: 'Actions' })}
            >
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              id={`client-portal-notice-edit-${record.notice_id}`}
              onClick={() => setDialog({ open: true, noticeId: record.notice_id })}
            >
              {t('clientPortalNotices.actions.edit', { defaultValue: 'Edit' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`client-portal-notice-delete-${record.notice_id}`}
              className="text-destructive"
              onClick={() => setDeleteTarget(record)}
            >
              {t('clientPortalNotices.actions.delete', { defaultValue: 'Delete' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  return (
    <SettingsSection
      title={t('clientPortalNotices.title', { defaultValue: 'Notices' })}
      description={t('clientPortalNotices.description', {
        defaultValue:
          'Show maintenance windows, outages and other announcements in a bar at the top of the client portal.',
      })}
      wide
    >
      {list.kind === 'refused' && (
        <Alert variant="destructive" id="client-portal-notices-refused">
          <AlertDescription>
            {t('clientPortalNotices.errors.listPermissionDenied', {
              defaultValue: 'You do not have permission to view client portal notices.',
            })}
          </AlertDescription>
        </Alert>
      )}
      {list.kind === 'failed' && (
        <Alert variant="destructive" id="client-portal-notices-error">
          <AlertDescription className="flex items-center justify-between gap-toolbar">
            <span>{t('clientPortalNotices.errors.listFailed', { defaultValue: 'Could not load notices.' })}</span>
            <Button id="client-portal-notices-retry-button" type="button" variant="outline" size="sm" onClick={() => void refresh()}>
              {t('clientPortalNotices.actions.retry', { defaultValue: 'Try again' })}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {list.kind === 'loading' && (
        <p className="text-sm text-muted-foreground" id="client-portal-notices-loading">
          {t('clientPortalNotices.table.loading', { defaultValue: 'Loading notices...' })}
        </p>
      )}

      {list.kind === 'ready' && (
        list.notices.length === 0 ? (
          <p className="text-sm text-muted-foreground" id="client-portal-notices-empty">
            {t('clientPortalNotices.table.empty', {
              defaultValue: 'No notices yet. Add one to show a message to your clients in the portal.',
            })}
          </p>
        ) : (
          <DataTable
            id="client-portal-notices-table"
            data={list.notices}
            columns={columns}
            pagination={false}
          />
        )
      )}

      {list.kind !== 'refused' && (
        <SettingsRow>
          <CreateButton
            id="client-portal-add-notice-button"
            type="button"
            label={t('clientPortalNotices.actions.add', { defaultValue: 'Add notice' })}
            onClick={() => setDialog({ open: true, noticeId: null })}
          />
        </SettingsRow>
      )}

      <ClientPortalNoticeDialog
        isOpen={dialog.open}
        noticeId={dialog.noticeId}
        onClose={() => setDialog((prev) => ({ ...prev, open: false }))}
        onSaved={() => void refresh()}
      />

      <ConfirmationDialog
        id="client-portal-notice-delete-dialog"
        isOpen={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
        isConfirming={deleting}
        title={t('clientPortalNotices.delete.title', { defaultValue: 'Delete notice' })}
        message={t('clientPortalNotices.delete.message', {
          defaultValue: 'This notice will stop showing in the client portal immediately. This cannot be undone.',
        })}
        confirmLabel={t('clientPortalNotices.actions.delete', { defaultValue: 'Delete' })}
      />
    </SettingsSection>
  );
}

export default ClientPortalNoticesSettings;
