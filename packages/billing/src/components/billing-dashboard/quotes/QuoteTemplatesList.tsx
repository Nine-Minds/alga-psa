'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { MoreVertical, Edit, Trash2, Plus } from 'lucide-react';
import type { ColumnDefinition, IQuoteListItem } from '@alga-psa/types';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { ListPage } from '@alga-psa/ui/components/ListToolbar';
import { PageHeaderActions } from '@alga-psa/ui/components/PageHeaderActions';
import { listQuotes, deleteQuote } from '../../../actions/quoteActions';

interface QuoteTemplatesListProps {
  onEdit: (quoteId: string) => void;
  onCreateFromTemplate: (quoteId: string) => void;
  onNewTemplate?: () => void;
}

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const QuoteTemplatesList: React.FC<QuoteTemplatesListProps> = ({ onEdit, onCreateFromTemplate, onNewTemplate }) => {
  const { t } = useTranslation('msp/quotes');
  const { formatCurrency, formatDate } = useFormatters();
  const [templates, setTemplates] = useState<IQuoteListItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deleteDialogState, setDeleteDialogState] = useState<{ isOpen: boolean; quoteId: string | null }>({ isOpen: false, quoteId: null });
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    void loadTemplates();
  }, []);

  const loadTemplates = async () => {
    try {
      setIsLoading(true);
      const result = await listQuotes({ is_template: true, pageSize: 200 });
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        setTemplates([]);
      } else {
        setTemplates(result.data);
        setError(null);
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : t('quoteTemplates.errors.load', {
        defaultValue: 'Failed to load templates',
      }));
    } finally {
      setIsLoading(false);
    }
  };

  const handleDeleteTemplate = async () => {
    const quoteId = deleteDialogState.quoteId;
    if (!quoteId) return;

    setIsDeleting(true);
    setError(null);
    try {
      const result = await deleteQuote(quoteId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
      } else {
        void loadTemplates();
      }
      setDeleteDialogState({ isOpen: false, quoteId: null });
    } catch (err) {
      console.error('Failed to delete quote template:', err);
      setError(t('quoteTemplates.errors.delete', {
        defaultValue: 'Failed to delete template.',
      }));
    } finally {
      setIsDeleting(false);
    }
  };

  const columns: ColumnDefinition<IQuoteListItem>[] = useMemo(() => [
    {
      title: t('common.columns.title', { defaultValue: 'Title' }),
      dataIndex: 'title' as const,
      kind: 'name' as const,
      render: (value: string | null | undefined) => value || '—',
    },
    {
      title: t('common.columns.items', { defaultValue: 'Items' }),
      dataIndex: 'total_amount',
      kind: 'number',
      keep: 1,
      render: (_: unknown, record: IQuoteListItem) => formatCurrency(Number(record.total_amount ?? 0) / 100, record.currency_code || 'USD'),
    },
    {
      title: t('common.columns.currency', { defaultValue: 'Currency' }),
      dataIndex: 'currency_code',
      kind: 'identifier',
      keep: 2,
      render: (value: string | null | undefined) => value || 'USD',
    },
    {
      title: t('common.columns.created', { defaultValue: 'Created' }),
      dataIndex: 'created_at',
      kind: 'date',
      keep: 3,
      render: (value: string | null | undefined) => value ? formatDate(value) : '—',
    },
    {
      title: t('common.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'quote_id',
      kind: 'actions',
      keep: 'always',
      render: (_: unknown, record: IQuoteListItem) => (
        <div onClick={(e) => e.stopPropagation()}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                id={`template-row-actions-${record.quote_id}`}
                variant="ghost"
                className="h-control w-control p-0"
                aria-label={t('quoteTemplates.actions.templateActions', { defaultValue: 'Template actions' })}
              >
                <MoreVertical className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={() => onEdit(record.quote_id)}
                className="flex items-center gap-toolbar"
              >
                <Edit className="h-4 w-4" />
                {t('quoteTemplates.actions.editTemplate', { defaultValue: 'Edit template' })}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => onCreateFromTemplate(record.quote_id)}
                className="flex items-center gap-toolbar"
              >
                <Plus className="h-4 w-4" />
                {t('quoteTemplates.actions.createQuoteFromTemplate', { defaultValue: 'New quote from template' })}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => setDeleteDialogState({ isOpen: true, quoteId: record.quote_id })}
                className="flex items-center gap-toolbar text-destructive focus:text-destructive"
              >
                <Trash2 className="h-4 w-4" />
                {t('quoteTemplates.actions.delete', { defaultValue: 'Delete' })}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ),
    },
  ], [formatCurrency, formatDate, onCreateFromTemplate, onEdit, t]);

  if (isLoading) {
    return (
      <LoadingIndicator
        className="py-empty text-muted-foreground"
        layout="stacked"
        spinnerProps={{ size: 'md' }}
        text={t('quoteTemplates.loading', { defaultValue: 'Loading templates...' })}
        textClassName="text-muted-foreground"
      />
    );
  }

  return (
    <ListPage edge="shell">
      {onNewTemplate && (
        <PageHeaderActions>
          <CreateButton id="quote-templates-new" onClick={onNewTemplate} label={t('common.actions.newTemplate', { defaultValue: 'New template' })} />
        </PageHeaderActions>
      )}
      <p className="mb-head text-sm text-muted-foreground">
        {t('quoteTemplates.description', {
          defaultValue: 'Quote templates let you save reusable sets of line items, terms, and notes. Select a template when creating a new quote to start with prefilled data.',
        })}
      </p>

      {error && (
        <Alert variant="destructive" className="mb-block">
          <AlertTitle>{t('quoteTemplates.title', { defaultValue: 'Templates' })}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {templates.length === 0 ? (
        <div className="rounded-md border border-dashed border-border p-card text-center text-sm text-muted-foreground">
          {t('quoteTemplates.empty.inline', {
            defaultValue: 'No quote templates yet. Create a template by clicking "Save as template" from any quote\'s detail view.',
          })}
        </div>
      ) : (
        <DataTable id="quote-templates-table"
          data={templates}
          columns={columns}
          pagination
          onRowClick={(record) => onEdit(record.quote_id)}
          rowClassName={() => 'cursor-pointer'}
        />
      )}

      <ConfirmationDialog
        id="delete-template-confirmation"
        isOpen={deleteDialogState.isOpen}
        onClose={() => setDeleteDialogState({ isOpen: false, quoteId: null })}
        onConfirm={handleDeleteTemplate}
        title={t('quoteTemplates.dialogs.delete.title', { defaultValue: 'Delete template' })}
        message={t('quoteTemplates.dialogs.delete.message', {
          defaultValue: 'Are you sure you want to delete this quote template? This action cannot be undone.',
        })}
        confirmLabel={t('common.actions.delete', { defaultValue: 'Delete' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        isConfirming={isDeleting}
      />
    </ListPage>
  );
};

export default QuoteTemplatesList;
