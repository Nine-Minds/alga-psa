'use client';

import { useEffect, useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Switch } from '@alga-psa/ui/components/Switch';
import type { ColumnDefinition } from '@alga-psa/types';
import { Archive, Copy, MoreVertical, Sparkles, Trash2, Undo2 } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { currentUserCanSubmitOnBehalf } from '../../../lib/service-requests/mspSubmitAccess';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  archiveServiceRequestDefinitionAction,
  createBlankServiceRequestDefinitionAction,
  createServiceRequestDefinitionFromTemplateAction,
  duplicateServiceRequestDefinitionAction,
  listServiceRequestDefinitionsAction,
  listServiceRequestTemplatesAction,
  unarchiveServiceRequestDefinitionAction,
} from './actions';
import {
  DeleteServiceRequestDefinitionDialog,
  type DeleteServiceRequestDefinitionTarget,
} from './DeleteServiceRequestDefinitionDialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { ListPage, ListPageActions, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';

interface ServiceRequestDefinitionRow {
  definition_id: string;
  name: string;
  description: string | null;
  lifecycle_state: 'draft' | 'published' | 'archived';
  published_at: string | Date | null;
  updated_at: string | Date;
}

interface ServiceRequestTemplateRow {
  providerKey: string;
  templateId: string;
  templateName: string;
  providerDisplayName: string;
}

function lifecycleLabel(
  row: ServiceRequestDefinitionRow,
  t: (key: string) => string
): string {
  if (row.lifecycle_state === 'published') {
    return t('management.lifecycleLabels.published');
  }
  if (row.lifecycle_state === 'archived') {
    return t('management.lifecycleLabels.archived');
  }
  if (row.published_at) {
    return t('management.lifecycleLabels.draftChanges');
  }
  return t('management.lifecycleLabels.draft');
}

export default function ServiceRequestsManagementPage() {
  const router = useRouter();
  const { t } = useTranslation('msp/service-requests');
  const { formatDate } = useFormatters();
  const [definitions, setDefinitions] = useState<ServiceRequestDefinitionRow[]>([]);
  const [templates, setTemplates] = useState<ServiceRequestTemplateRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [showArchived, setShowArchived] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [definitionToDelete, setDefinitionToDelete] = useState<DeleteServiceRequestDefinitionTarget | null>(null);

  const hasTemplates = templates.length > 0;
  const archivedCount = useMemo(
    () => definitions.filter((definition) => definition.lifecycle_state === 'archived').length,
    [definitions]
  );
  const visibleDefinitions = useMemo(
    () =>
      showArchived
        ? definitions
        : definitions.filter((definition) => definition.lifecycle_state !== 'archived'),
    [definitions, showArchived]
  );

  const reload = async () => {
    const [definitionsResult, templatesResult] = await Promise.all([
      listServiceRequestDefinitionsAction(),
      listServiceRequestTemplatesAction(),
    ]);
    setDefinitions(definitionsResult as ServiceRequestDefinitionRow[]);
    setTemplates(
      (templatesResult as ServiceRequestTemplateRow[]).sort((a, b) =>
        a.templateName.localeCompare(b.templateName)
      )
    );
  };

  const [canSubmitOnBehalf, setCanSubmitOnBehalf] = useState(false);
  useEffect(() => {
    let mounted = true;
    currentUserCanSubmitOnBehalf()
      .then((allowed) => mounted && setCanSubmitOnBehalf(allowed))
      .catch(() => mounted && setCanSubmitOnBehalf(false));
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    const load = async () => {
      try {
        await reload();
      } catch (error) {
        console.error('Failed to load service request definitions', error);
        toast.error(t('messages.error.loadFailed'));
      } finally {
        setLoading(false);
      }
    };
    load();
  }, []);

  const columns = useMemo<ColumnDefinition<ServiceRequestDefinitionRow>[]>(
    () => [
      {
        title: t('management.columns.name'),
        dataIndex: 'name',
        render: (value, row) => (
          <Link
            href={`/msp/service-requests/${row.definition_id}`}
            className="text-blue-600 hover:underline"
          >
            {value as string}
          </Link>
        ),
      },
      {
        title: t('management.columns.description'),
        dataIndex: 'description',
        keep: 3,
        render: (value) => (value as string | null) ?? '-',
      },
      {
        title: t('management.columns.state'),
        dataIndex: 'lifecycle_state',
        keep: 1,
        render: (_value, row) => lifecycleLabel(row, t),
      },
      {
        title: t('management.columns.updated'),
        dataIndex: 'updated_at',
        keep: 2,
        render: (value) => formatDate(new Date(value as string), { dateStyle: 'medium', timeStyle: 'short' }),
      },
      {
        title: t('management.columns.actions'),
        dataIndex: 'definition_id',
        keep: 'always',
        render: (_value, row) => (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                id={`service-request-actions-${row.definition_id}`}
                variant="ghost"
                size="sm"
                aria-label={t('management.actionsFor', { name: row.name })}
              >
                <MoreVertical className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={() =>
                  startTransition(async () => {
                    try {
                      const result = await duplicateServiceRequestDefinitionAction(row.definition_id);
                      if (!result.success) {
                        toast.error(result.message);
                        return;
                      }
                      await reload();
                      toast.success(t('messages.success.definitionDuplicated'));
                    } catch (error) {
                      console.error('Failed to duplicate definition', error);
                      toast.error(t('messages.error.duplicateFailed'));
                    }
                  })
                }
              >
                <Copy className="mr-2 h-4 w-4" />
                {t('management.actions.duplicate')}
              </DropdownMenuItem>
              {row.lifecycle_state === 'archived' ? (
                <DropdownMenuItem
                  onClick={() =>
                    startTransition(async () => {
                      try {
                        const result = await unarchiveServiceRequestDefinitionAction(row.definition_id);
                        if (!result.success) {
                          toast.error(result.message);
                          return;
                        }
                        await reload();
                        toast.success(t('messages.success.definitionUnarchived'));
                      } catch (error) {
                        console.error('Failed to unarchive definition', error);
                        toast.error(t('messages.error.unarchiveFailed'));
                      }
                    })
                  }
                >
                  <Undo2 className="mr-2 h-4 w-4" />
                  {t('management.actions.unarchive')}
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  onClick={() =>
                    startTransition(async () => {
                      try {
                        const result = await archiveServiceRequestDefinitionAction(row.definition_id);
                        if (!result.success) {
                          toast.error(result.message);
                          return;
                        }
                        await reload();
                        toast.success(t('messages.success.definitionArchived'));
                      } catch (error) {
                        console.error('Failed to archive definition', error);
                        toast.error(t('messages.error.archiveFailed'));
                      }
                    })
                  }
                >
                  <Archive className="mr-2 h-4 w-4" />
                  {t('management.actions.archive')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onClick={() =>
                  setDefinitionToDelete({
                    definition_id: row.definition_id,
                    name: row.name,
                    lifecycle_state: row.lifecycle_state,
                  })
                }
              >
                <Trash2 className="mr-2 h-4 w-4" />
                {t('management.actions.delete')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ),
      },
    ],
    [formatDate, startTransition, t]
  );

  return (
    <ListPage>
      <ListPageHeading
        title={t('management.title')}
        actions={
          <ListPageActions
            id="service-requests-page"
            controls={
              <>
                <Switch
                  id="service-request-show-archived-toggle"
                  checked={showArchived}
                  onCheckedChange={(checked) => setShowArchived(checked === true)}
                  disabled={loading || archivedCount === 0}
                  label={
                    archivedCount > 0
                      ? t('management.showArchivedWithCount', { count: archivedCount })
                      : t('management.showArchived')
                  }
                />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      id="service-request-create-from-template"
                      variant="outline"
                      disabled={!hasTemplates || isPending}
                    >
                      <Sparkles className="mr-2 h-4 w-4" />
                      {t('management.startFromExample')}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {templates.map((template) => (
                      <DropdownMenuItem
                        key={`${template.providerKey}:${template.templateId}`}
                        onClick={() =>
                          startTransition(async () => {
                            try {
                              const result = await createServiceRequestDefinitionFromTemplateAction(
                                template.providerKey,
                                template.templateId
                              );
                              if (!result.success) {
                                toast.error(result.message);
                                return;
                              }
                              toast.success(
                                t('messages.success.draftCreatedFromExample', {
                                  name: template.templateName,
                                })
                              );
                              router.push(`/msp/service-requests/${result.data.definition_id}`);
                            } catch (error) {
                              console.error('Failed to create draft from template', error);
                              toast.error(t('messages.error.createFromExampleFailed'));
                            }
                          })
                        }
                      >
                        {template.templateName} <span className="ml-2 text-xs opacity-70">({template.providerDisplayName})</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            }
            secondary={canSubmitOnBehalf ? [{
              id: 'service-request-submit-on-behalf',
              label: t('submit.action', { defaultValue: 'Submit on behalf of…' }),
              href: '/msp/service-requests/submit',
            }] : []}
            primary={
              <CreateButton
                id="service-request-create-blank"
                onClick={() =>
                  startTransition(async () => {
                    try {
                      await createBlankServiceRequestDefinitionAction();
                      await reload();
                      toast.success(t('messages.success.draftCreated'));
                    } catch (error) {
                      console.error('Failed to create draft definition', error);
                      toast.error(t('messages.error.createDraftFailed'));
                    }
                  })
                }
                disabled={isPending}
                label={t('management.createBlank')}
              />
            }
          />
        }
      />

      {/* LEVERAGE: friction datatable-client-paging — no-op variant: passes dummy currentPage/onPageChange because the paging props feel required even for plain client-side data */}
      <DataTable
        id="service-requests-management-table"
        data={visibleDefinitions}
        columns={columns}
        pagination={true}
        currentPage={1}
        pageSize={25}
        onPageChange={() => {}}
      />
      {loading && <div className="pt-head text-sm text-[rgb(var(--color-text-600))]">{t('management.loading')}</div>}
      <DeleteServiceRequestDefinitionDialog
        definition={definitionToDelete}
        onClose={() => setDefinitionToDelete(null)}
        onDeleted={reload}
        onArchived={reload}
      />
    </ListPage>
  );
}
