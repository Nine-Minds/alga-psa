'use client';

import React, { useState, useEffect } from 'react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Plus, Trash, MoreVertical, Pencil, Play, Wand2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { IProjectTemplate } from '@alga-psa/types';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { ColumnDefinition } from '@alga-psa/types';
import { getTemplates, getTemplateCategories, deleteTemplate } from '../../actions/projectTemplateActions';
import CreateTemplateDialog from './CreateTemplateDialog';
import AddTemplateDialog from './AddTemplateDialog';
import { ApplyTemplateDialog } from './ApplyTemplateDialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageActions,
  ListPageHeading,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { useTranslation } from 'react-i18next';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';

const PROJECT_TEMPLATES_PAGE_SIZE_KEY = 'project_templates_page_size';

interface ProjectTemplatesListProps {
  initialTemplates: IProjectTemplate[];
  initialCategories: string[];
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export default function ProjectTemplatesList({ initialTemplates, initialCategories }: ProjectTemplatesListProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  // toLocaleDateString() with no locale follows the browser, not the app.
  const { formatDate } = useFormatters();
  const router = useRouter();
  const [templates, setTemplates] = useState<IProjectTemplate[]>(initialTemplates);
  const [categories] = useState<string[]>(initialCategories);
  const [selectedCategory, setSelectedCategory] = useState<string>('');
  const [searchTerm, setSearchTerm] = useState('');
  const [loading, setLoading] = useState(false);
  const [showCreateDialog, setShowCreateDialog] = useState(false);
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [showApplyDialog, setShowApplyDialog] = useState(false);
  const [selectedTemplateForApply, setSelectedTemplateForApply] = useState<IProjectTemplate | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState<{ templateId: string; templateName: string } | null>(null);
  const [currentPage, setCurrentPage] = useState(1);

  const {
    value: pageSize,
    setValue: setPageSize
  } = useUserPreference<number>(PROJECT_TEMPLATES_PAGE_SIZE_KEY, {
    defaultValue: 10,
    localStorageKey: PROJECT_TEMPLATES_PAGE_SIZE_KEY,
  });

  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  useEffect(() => {
    loadData();
  }, [selectedCategory, searchTerm]);

  async function loadData() {
    try {
      setLoading(true);

      const templatesData = await getTemplates({
        category: selectedCategory || undefined,
        search: searchTerm || undefined
      });
      if (isReturnedActionError(templatesData)) {
        handleError(getErrorMessage(templatesData));
        return;
      }

      setTemplates(templatesData);
    } catch (error) {
      handleError(error, t('templates.list.loadFailed', 'Failed to load templates'));
    } finally {
      setLoading(false);
    }
  }

  async function handleDelete() {
    if (!deleteConfirmation) return;
    try {
      const result = await deleteTemplate(deleteConfirmation.templateId);
      if (isReturnedActionError(result)) {
        handleError(getErrorMessage(result));
        return;
      }
      toast.success(t('templates.list.deletedSuccess', 'Template deleted successfully'));
      loadData();
    } catch (error) {
      handleError(error, t('templates.list.deleteFailed', 'Failed to delete template'));
    } finally {
      setDeleteConfirmation(null);
    }
  }

  function handleApply(template: IProjectTemplate) {
    setSelectedTemplateForApply(template);
    setShowApplyDialog(true);
  }

  const columns: ColumnDefinition<IProjectTemplate>[] = [
    {
      title: t('templates.list.columns.name', 'Name'),
      dataIndex: 'template_name',
      width: '25%',
      render: (value, row) => (
        <Link
          id={`view-template-${row.template_id}`}
          href={`/msp/projects/templates/${row.template_id}`}
          className="text-blue-600 hover:underline block truncate"
          title={value as string}
        >
          {value as string}
        </Link>
      )
    },
    {
      title: t('templates.list.columns.description', 'Description'),
      dataIndex: 'description',
      keep: 2,
      width: '30%',
      render: (value) => (
        <span className="block truncate" title={(value as string) || ''}>
          {(value as string) || '-'}
        </span>
      )
    },
    {
      title: t('templates.list.columns.category', 'Category'),
      dataIndex: 'category',
      keep: 1,
      render: (value) => (value as string) || '-'
    },
    {
      title: t('templates.list.columns.timesUsed', 'Times used'),
      dataIndex: 'use_count',
      keep: 3,
      render: (value) => value as number
    },
    {
      title: t('templates.list.columns.lastUsed', 'Last used'),
      dataIndex: 'last_used_at',
      keep: 4,
      render: (value) =>
        value
          ? formatDate(new Date(value as string), { dateStyle: 'medium' })
          : t('templates.list.neverUsed', 'Never')
    },
    {
      title: t('templates.list.columns.actions', 'Actions'),
      dataIndex: 'template_id',
      keep: 'always',
      render: (_value, row) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`template-actions-${row.template_id}`}
              variant="ghost"
              size="sm"
              onClick={(e) => e.stopPropagation()}
              aria-label={t('common:actions.openMenu', 'Open menu')}
            >
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <DropdownMenuItem
              onClick={() => router.push(`/msp/projects/templates/${row.template_id}`)}
            >
              <Pencil className="mr-2 h-4 w-4" />
              {t('templates.list.edit', 'Edit')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => handleApply(row)}>
              <Play className="mr-2 h-4 w-4" />
              {t('templates.list.applyTemplate', 'Apply template')}
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => setDeleteConfirmation({ templateId: row.template_id, templateName: row.template_name })}
              className="text-destructive"
            >
              <Trash className="mr-2 h-4 w-4" />
              {t('common:actions.delete', 'Delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )
    }
  ];

  return (
    <>
      {deleteConfirmation && (
        <ConfirmationDialog
          isOpen={true}
          onClose={() => setDeleteConfirmation(null)}
          onConfirm={handleDelete}
          title={t('templates.list.deleteTitle', 'Delete template')}
          message={t('templates.list.deleteMessage', 'Are you sure you want to delete template "{{templateName}}"? This action cannot be undone.', {
            templateName: deleteConfirmation.templateName,
          })}
          confirmLabel={t('common:actions.delete', 'Delete')}
          cancelLabel={t('common:actions.cancel', 'Cancel')}
        />
      )}

      {showCreateDialog && (
        <CreateTemplateDialog
          onClose={() => setShowCreateDialog(false)}
          onTemplateCreated={(templateId) => {
            loadData();
            router.push(`/msp/projects/templates/${templateId}`);
          }}
        />
      )}

      {showAddDialog && (
        <AddTemplateDialog
          onClose={() => setShowAddDialog(false)}
          onTemplateCreated={(templateId) => {
            loadData();
            router.push(`/msp/projects/templates/${templateId}`);
          }}
        />
      )}

      <ApplyTemplateDialog
        open={showApplyDialog}
        onClose={() => {
          setShowApplyDialog(false);
          setSelectedTemplateForApply(null);
        }}
        onSuccess={(projectId) => {
          setShowApplyDialog(false);
          setSelectedTemplateForApply(null);
          loadData(); // Refresh to update use_count
          router.push(`/msp/projects/${projectId}`);
        }}
        initialTemplateId={selectedTemplateForApply?.template_id}
      />

      <ListPage>
        <ListPageHeading
          title={t('templates.list.title', 'Project templates')}
          actions={
            <ListPageActions
              id="project-templates-page"
              secondary={[
                {
                  id: 'apply-template',
                  icon: Play,
                  label: t('templates.list.applyTemplate', 'Apply template'),
                  onSelect: () => {
                    setSelectedTemplateForApply(null);
                    setShowApplyDialog(true);
                  },
                },
                {
                  id: 'create-template-from-project',
                  icon: Plus,
                  label: t('templates.list.createFromProject', 'Create from project'),
                  onSelect: () => setShowCreateDialog(true),
                },
              ]}
              primary={
                <Button id="add-template" onClick={() => setShowAddDialog(true)}>
                  <Wand2 className="h-4 w-4 mr-2" />
                  {t('templates.list.addTemplate', 'Add template')}
                </Button>
              }
            />
          }
        />

        <ListCard>
          <ListToolbarSurface>
            <ListToolbarRow>
              <div className="w-80">
                <SearchInput
                  id="search-templates"
                  placeholder={t('templates.list.searchPlaceholder', 'Search templates...')}
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  onClear={() => setSearchTerm('')}
                  className="w-full text-sm"
                />
              </div>
              <div className="w-64">
                <CustomSelect
                  id="category-filter"
                  value={selectedCategory}
                  onValueChange={setSelectedCategory}
                  options={[
                    { value: '', label: t('templates.list.allCategories', 'All categories') },
                    ...categories.map(cat => ({ value: cat, label: cat }))
                  ]}
                  placeholder={t('templates.list.categoryPlaceholder', 'Filter by category')}
                />
              </div>
            </ListToolbarRow>
          </ListToolbarSurface>
          <ListCardBody>
            {loading ? (
              <div>{t('templates.list.loading', 'Loading...')}</div>
            ) : (
              <DataTable
                id="project-templates-table"
                persistPageSize={false}
                data={templates}
                columns={columns}
                pagination={true}
                currentPage={currentPage}
                onPageChange={setCurrentPage}
                pageSize={pageSize}
                onItemsPerPageChange={handlePageSizeChange}
              />
            )}
          </ListCardBody>
        </ListCard>
      </ListPage>
    </>
  );
}
