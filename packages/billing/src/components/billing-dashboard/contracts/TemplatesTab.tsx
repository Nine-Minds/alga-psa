'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { MoreVertical } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { ColumnDefinition } from '@alga-psa/types';
import { IContract } from '@alga-psa/types';
import {
  deleteContract,
  getContractTemplates,
} from '@alga-psa/billing/actions/contractActions';
import { TemplateWizard } from './template-wizard/TemplateWizard';
import { toast } from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { PageHeaderActions } from '@alga-psa/ui/components/PageHeaderActions';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface TemplatesTabProps {
  onRefreshNeeded?: () => void;
  refreshTrigger?: number;
}

const TemplatesTab: React.FC<TemplatesTabProps> = ({ onRefreshNeeded, refreshTrigger }) => {
  const { t } = useTranslation('msp/contracts');
  const router = useRouter();
  const [templateContracts, setTemplateContracts] = useState<IContract[]>([]);
  const [showTemplateWizard, setShowTemplateWizard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [templateSearchTerm, setTemplateSearchTerm] = useState('');

  useEffect(() => {
    void fetchTemplates();
  }, [refreshTrigger]);

  const fetchTemplates = async () => {
    try {
      setIsLoading(true);
      const fetchedTemplates = await getContractTemplates();
      if (isReturnedActionError(fetchedTemplates)) {
        setError(getErrorMessage(fetchedTemplates));
        return;
      }
      setTemplateContracts(fetchedTemplates);
      setError(null);
    } catch (err) {
      console.error('Error fetching templates:', err);
      setError(t('templatesTab.errors.failedToFetchTemplates', { defaultValue: 'Failed to fetch templates' }));
    } finally {
      setIsLoading(false);
    }
  };

  const handleDeleteContract = async (contractId: string) => {
    try {
      const result = await deleteContract(contractId);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      await fetchTemplates();
      onRefreshNeeded?.();
    } catch (err) {
      const message = err instanceof Error
        ? err.message
        : t('templatesTab.errors.failedToDeleteContract', { defaultValue: 'Failed to delete contract' });
      toast.error(message);
    }
  };

  const navigateToContract = (contractId?: string) => {
    if (contractId) {
      const params = new URLSearchParams();
      params.set('tab', 'contract-templates');
      params.set('contractId', contractId);
      router.push(`/msp/billing?${params.toString()}`);
    }
  };

  const renderStatusBadge = (status: string) => {
    const normalized = (status || 'draft').toLowerCase();
    const statusConfig: Record<string, { variant: 'success' | 'default-muted' | 'warning' | 'error' | 'info'; label: string }> = {
      active: { variant: 'success', label: t('templatesTab.status.active', { defaultValue: 'Active' }) },
      draft: { variant: 'default-muted', label: t('templatesTab.status.draft', { defaultValue: 'Draft' }) },
      terminated: { variant: 'warning', label: t('templatesTab.status.terminated', { defaultValue: 'Terminated' }) },
      expired: { variant: 'error', label: t('templatesTab.status.expired', { defaultValue: 'Expired' }) },
      published: { variant: 'success', label: t('templatesTab.status.published', { defaultValue: 'Published' }) },
      archived: { variant: 'default-muted', label: t('templatesTab.status.archived', { defaultValue: 'Archived' }) },
    };
    const config = statusConfig[normalized] ?? statusConfig.draft;
    return <Badge variant={config.variant}>{config.label}</Badge>;
  };

  const templateColumns: ColumnDefinition<IContract>[] = [
    {
      title: t('templatesTab.columns.templateName', { defaultValue: 'Template name' }),
      dataIndex: 'contract_name',
    },
    {
      title: t('templatesTab.columns.description', { defaultValue: 'Description' }),
      dataIndex: 'contract_description',
      keep: 2,
      render: (value: string | null) =>
        typeof value === 'string' && value.trim().length > 0
          ? value
          : t('templatesTab.values.noDescription', { defaultValue: 'No description' }),
    },
    {
      title: t('templatesTab.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'status',
      keep: 1,
      render: renderStatusBadge,
    },
    {
      title: t('templatesTab.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'contract_id',
      keep: 'always',
      render: (value, record) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id="contract-actions-menu"
              variant="ghost"
              className="h-8 w-8 p-0"
              onClick={(event) => event.stopPropagation()}
            >
              <span className="sr-only">{t('common.actions.openMenu', { defaultValue: 'Open menu' })}</span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              id="edit-contract-menu-item"
              onClick={(event) => {
                event.stopPropagation();
                if (record.contract_id) {
                  router.push(`/msp/billing?tab=contract-templates&contractId=${record.contract_id}`);
                }
              }}
            >
              {t('templatesTab.actions.edit', { defaultValue: 'Edit' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id="delete-contract-menu-item"
              className="text-red-600 focus:text-red-600"
              onClick={(event) => {
                event.stopPropagation();
                if (record.contract_id) {
                  void handleDeleteContract(record.contract_id);
                }
              }}
            >
              {t('templatesTab.actions.delete', { defaultValue: 'Delete' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  const filteredTemplateContracts = templateContracts.filter((contract) => {
    if (!templateSearchTerm) {
      return true;
    }
    const search = templateSearchTerm.toLowerCase();
    return (
      contract.contract_name?.toLowerCase().includes(search) ||
      contract.contract_description?.toLowerCase().includes(search)
    );
  });

  if (isLoading) {
    return (
      <Card>
        <div className="p-card">
          <LoadingIndicator
            className="text-muted-foreground"
            layout="stacked"
            spinnerProps={{ size: 'md' }}
            text={t('templatesTab.loading', { defaultValue: 'Loading templates...' })}
            textClassName="text-muted-foreground"
          />
        </div>
      </Card>
    );
  }

  if (error) {
    return (
      <Card>
        <div className="p-card">
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        </div>
      </Card>
    );
  }

  return (
    <ListPage edge="shell">
      <PageHeaderActions>
        <CreateButton
          id="create-template-button"
          onClick={() => setShowTemplateWizard(true)}
          label={t('templatesTab.actions.createTemplate', { defaultValue: 'New template' })}
        />
      </PageHeaderActions>
      <ListCard>
        <ListToolbarSurface>
          <ListToolbarRow>
            <div className="relative max-w-md w-full">
              <SearchInput
                placeholder={t('templatesTab.search.placeholder', { defaultValue: 'Search templates...' })}
                value={templateSearchTerm}
                onChange={(event) => setTemplateSearchTerm(event.target.value)}
                onClear={() => setTemplateSearchTerm('')}
                className="w-full text-sm"
                aria-label={t('templatesTab.search.ariaLabel', { defaultValue: 'Search contract templates' })}
              />
            </div>
          </ListToolbarRow>
        </ListToolbarSurface>
        <ListCardBody>
          {filteredTemplateContracts.length === 0 ? (
            <div className="rounded-md border border-dashed border-[rgb(var(--color-border-300))] p-card text-center">
              <p className="text-sm font-medium text-muted-foreground">
                {templateSearchTerm
                  ? t('templatesTab.empty.noSearchMatches', { defaultValue: 'No templates match your search' })
                  : t('templatesTab.empty.noTemplates', { defaultValue: 'No templates yet' })}
              </p>
              <p className="mt-label text-xs text-muted-foreground">
                {templateSearchTerm
                  ? t('templatesTab.empty.tryDifferentSearch', { defaultValue: 'Try a different search term.' })
                  : t('templatesTab.empty.createFirstTemplate', { defaultValue: 'Create your first template to get started.' })}
              </p>
            </div>
          ) : (
            <DataTable id="contract-templates-table"
              data={filteredTemplateContracts}
              columns={templateColumns}
              pagination
              onRowClick={(record) => navigateToContract(record.contract_id)}
              rowClassName={() => 'cursor-pointer'}
            />
          )}
        </ListCardBody>
      </ListCard>
      <TemplateWizard
        open={showTemplateWizard}
        onOpenChange={setShowTemplateWizard}
        onComplete={() => {
          setShowTemplateWizard(false);
          void fetchTemplates();
          onRefreshNeeded?.();
        }}
      />
    </ListPage>
  );
};

export default TemplatesTab;
