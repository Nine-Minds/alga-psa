'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Card } from '@alga-psa/ui/components/Card';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { CustomTabs } from '@alga-psa/ui/components/CustomTabs';
import { useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DEFAULT_SENDER_SELECTION } from '@alga-psa/email/senderSelection';
import { listSelectableSenders } from '@alga-psa/email/senderActions';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { ListPage } from '@alga-psa/ui/components/ListToolbar';
import { PageHeaderActions } from '@alga-psa/ui/components/PageHeaderActions';
import { MoreVertical, Edit, Send, Copy, Download, Trash2, RefreshCw, Bell, FileText, XCircle, FilePenLine } from 'lucide-react';
import { REVISABLE_QUOTE_STATUSES, type ColumnDefinition, type IQuoteDocumentTemplate, type IQuoteListItem, type QuoteStatus } from '@alga-psa/types';
import { listQuotes, downloadQuotePdf, deleteQuote, duplicateQuote, sendQuote, resendQuote, sendQuoteReminder, createQuoteRevision } from '../../../actions/quoteActions';
import { warnAboutImagesLeftOut } from './quoteImagesLeftOut';
import { getQuoteDocumentTemplates } from '../../../actions/quoteDocumentTemplates';
import QuoteApprovalDashboard from './QuoteApprovalDashboard';
import QuoteForm from './QuoteForm';
import QuotePreviewPanel from './QuotePreviewPanel';
import { QuoteSendDialog, type QuoteSendDialogPayload } from './QuoteSendDialog';
import QuoteStatusBadge from './QuoteStatusBadge';

type QuoteSubTab = 'active' | 'sent' | 'closed' | 'approval';

const QUOTE_SUBTABS: readonly QuoteSubTab[] = ['active', 'sent', 'closed', 'approval'];

const SUBTAB_STATUSES: Partial<Record<QuoteSubTab, QuoteStatus[]>> = {
  active: ['draft', 'pending_approval', 'approved'],
  sent: ['sent'],
  closed: ['accepted', 'rejected', 'expired', 'converted', 'cancelled', 'superseded', 'archived'],
};

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface QuoteSubTabContentProps {
  quotes: IQuoteListItem[];
  subtab: QuoteSubTab;
  selectedQuoteId: string | null;
  templates: IQuoteDocumentTemplate[];
  onRowClick: (quote: IQuoteListItem) => void;
  onOpen: () => void;
  onDownload: () => Promise<void>;
  onEdit: (quoteId: string) => void;
  onSend: (quote: IQuoteListItem) => void;
  onResend: (quoteId: string) => Promise<void>;
  onSendReminder: (quoteId: string) => Promise<void>;
  onRevise: (quoteId: string) => Promise<void>;
  onDuplicate: (quoteId: string) => Promise<void>;
  onDownloadPdf: (quoteId: string) => Promise<void>;
  onDelete: (quoteId: string) => void;
}

const QuoteSubTabContent: React.FC<QuoteSubTabContentProps> = ({
  quotes,
  subtab,
  selectedQuoteId,
  templates,
  onRowClick,
  onOpen,
  onDownload,
  onEdit,
  onSend,
  onResend,
  onSendReminder,
  onRevise,
  onDuplicate,
  onDownloadPdf,
  onDelete,
}) => {
  const { t } = useTranslation('msp/quotes');
  const { formatCurrency, formatCalendarDate } = useFormatters();
  const [clientFilter, setClientFilter] = useState('all');
  const [tableKey, setTableKey] = useState(0);

  const allowedStatuses = SUBTAB_STATUSES[subtab] ?? [];
  const filteredByStatus = useMemo(
    () => quotes.filter((q) => allowedStatuses.includes(q.status as QuoteStatus)),
    [quotes, allowedStatuses]
  );

  const clientOptions = useMemo(() => {
    return Array.from(
      new Set(filteredByStatus.map((q) => q.client_name).filter((v): v is string => Boolean(v)))
    ).sort((a, b) => a.localeCompare(b));
  }, [filteredByStatus]);

  const filteredQuotes = useMemo(() => {
    if (clientFilter === 'all') return filteredByStatus;
    return filteredByStatus.filter((q) => q.client_name === clientFilter);
  }, [filteredByStatus, clientFilter]);

  const columns = useMemo((): ColumnDefinition<IQuoteListItem>[] => [
    {
      title: t('common.columns.quoteNumber', { defaultValue: 'Quote #' }),
      dataIndex: 'display_quote_number',
      kind: 'identifier',
    },
    {
      title: t('common.columns.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name',
      keep: 1,
      render: (value, record) => <ClientNameCell clientName={value as string | null | undefined} clientId={record.client_id} logoUrl={record.logoUrl ?? null} />,
    },
    {
      title: t('common.columns.title', { defaultValue: 'Title' }),
      dataIndex: 'title',
      keep: 4,
    },
    {
      title: t('common.columns.total', { defaultValue: 'Total' }),
      dataIndex: 'total_amount',
      kind: 'number',
      keep: 2,
      render: (value: number, record: IQuoteListItem) => formatCurrency(Number(value ?? 0) / 100, record.currency_code || 'USD'),
    },
    {
      title: t('common.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'status',
      kind: 'status',
      keep: 3,
      render: (value: string | null | undefined) => <QuoteStatusBadge status={(value || 'draft') as QuoteStatus} />,
    },
    {
      title: t('common.columns.date', { defaultValue: 'Date' }),
      dataIndex: 'quote_date',
      kind: 'date',
      keep: 5,
      render: (value: string | null | undefined) => value ? formatCalendarDate(value) : '—',
    },
    {
      title: t('common.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'quote_id',
      keep: 'always',
      width: '5%',
      render: (_: unknown, record: IQuoteListItem) => {
        const status = record.status as QuoteStatus;

        return (
          <div onClick={(e) => e.stopPropagation()}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  id={`quote-row-actions-${record.quote_id}`}
                  variant="ghost"
                  className="h-8 w-8 p-0"
                  aria-label={t('quotesTab.actions.quoteActions', { defaultValue: 'Quote actions' })}
                >
                  <MoreVertical className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onClick={() => onEdit(record.quote_id)}
                  className="flex items-center gap-2"
                  id={`open-quote-${record.quote_id}-menu-item`}
                >
                  <FileText className="h-4 w-4" />
                  {t('common.actions.open', { defaultValue: 'Open' })}
                </DropdownMenuItem>
                {['draft', 'approved'].includes(status) && (
                  <DropdownMenuItem
                    onClick={() => onSend(record)}
                    className="flex items-center gap-2"
                    id={`send-quote-${record.quote_id}-menu-item`}
                  >
                    <Send className="h-4 w-4" />
                    {t('common.actions.sendToClient', { defaultValue: 'Send to client' })}
                  </DropdownMenuItem>
                )}
                {status === 'sent' && (
                  <DropdownMenuItem
                    onClick={() => void onResend(record.quote_id)}
                    className="flex items-center gap-2"
                    id={`resend-quote-${record.quote_id}-menu-item`}
                  >
                    <RefreshCw className="h-4 w-4" />
                    {t('common.actions.resend', { defaultValue: 'Resend' })}
                  </DropdownMenuItem>
                )}
                {status === 'sent' && (
                  <DropdownMenuItem
                    onClick={() => void onSendReminder(record.quote_id)}
                    className="flex items-center gap-2"
                    id={`remind-quote-${record.quote_id}-menu-item`}
                  >
                    <Bell className="h-4 w-4" />
                    {t('common.actions.sendReminder', { defaultValue: 'Send reminder' })}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onClick={() => void onDownloadPdf(record.quote_id)}
                  className="flex items-center gap-2"
                  id={`download-quote-${record.quote_id}-menu-item`}
                >
                  <Download className="h-4 w-4" />
                  {t('common.actions.downloadPdf', { defaultValue: 'Download PDF' })}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => void onDuplicate(record.quote_id)}
                  className="flex items-center gap-2"
                  id={`duplicate-quote-${record.quote_id}-menu-item`}
                >
                  <Copy className="h-4 w-4" />
                  {t('common.actions.duplicate', { defaultValue: 'Duplicate' })}
                </DropdownMenuItem>
                {REVISABLE_QUOTE_STATUSES.includes(status) && (
                  <DropdownMenuItem
                    onClick={() => void onRevise(record.quote_id)}
                    className="flex items-center gap-2"
                    id={`revise-quote-${record.quote_id}-menu-item`}
                  >
                    <FilePenLine className="h-4 w-4" />
                    {t('common.actions.revise', { defaultValue: 'Revise' })}
                  </DropdownMenuItem>
                )}
                {status === 'draft' && (
                  <DropdownMenuItem
                    onClick={() => onDelete(record.quote_id)}
                    className="flex items-center gap-2 text-destructive focus:text-destructive"
                    id={`delete-quote-${record.quote_id}-menu-item`}
                  >
                    <Trash2 className="h-4 w-4" />
                    {t('common.actions.delete', { defaultValue: 'Delete' })}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        );
      },
    },
  ], [formatCurrency, formatCalendarDate, onDelete, onDownloadPdf, onDuplicate, onEdit, onResend, onRevise, onSend, onSendReminder, t]);

  if (filteredByStatus.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-border p-card text-center text-sm text-muted-foreground">
        {t('quotesTab.empty.byCategory', { defaultValue: 'No quotes in this category.' })}
      </div>
    );
  }

  return (
    <PanelGroup direction="horizontal" className="min-h-[600px]">
      <Panel defaultSize={60} minSize={30} onResize={() => setTableKey((prev) => prev + 1)}>
        <div className="space-y-head pe-label">
          {clientOptions.length > 1 && (
            <div className="flex flex-col gap-label text-sm font-medium text-foreground">
              <label htmlFor={`quotes-client-filter-${subtab}`}>{t('quotesTab.filters.client', { defaultValue: 'Client' })}</label>
              <div className="w-fit min-w-[220px]">
                <CustomSelect
                  id={`quotes-client-filter-${subtab}`}
                  value={clientFilter}
                  onValueChange={(value) => setClientFilter(value)}
                  options={[
                    { value: 'all', label: t('quotesTab.filters.allClients', { defaultValue: 'All clients' }) },
                    ...clientOptions.map((name) => ({ value: name, label: name })),
                  ]}
                />
              </div>
            </div>
          )}

          <DataTable id="quotes-table"
            key={tableKey}
            data={filteredQuotes}
            columns={columns}
            pagination
            onRowClick={onRowClick}
            rowClassName={(record) =>
              `cursor-pointer ${record.quote_id === selectedQuoteId ? 'bg-primary/5' : ''}`
            }
          />
        </div>
      </Panel>

      <PanelResizeHandle className="w-2 hover:bg-primary/10 transition-colors relative flex items-center justify-center group">
        <div className="h-8 w-1 rounded-full bg-border group-hover:bg-primary/40 transition-colors" />
      </PanelResizeHandle>

      <Panel defaultSize={40} minSize={25}>
        <div className="ps-label">
          <QuotePreviewPanel
            key={`preview-${selectedQuoteId}`}
            quoteId={selectedQuoteId}
            templates={templates}
            selectedTemplateId={quotes.find((q) => q.quote_id === selectedQuoteId)?.template_id ?? null}
            onOpen={onOpen}
            onDownload={onDownload}
          />
        </div>
      </Panel>
    </PanelGroup>
  );
};

const QuotesTab: React.FC = () => {
  const { t } = useTranslation('msp/quotes');
  const router = useRouter();
  const searchParams = useSearchParams();
  const [quotes, setQuotes] = useState<IQuoteListItem[]>([]);
  const [templates, setTemplates] = useState<IQuoteDocumentTemplate[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deleteDialogState, setDeleteDialogState] = useState<{ isOpen: boolean; quoteId: string | null }>({ isOpen: false, quoteId: null });
  const [isDeleting, setIsDeleting] = useState(false);
  const [sendDialogState, setSendDialogState] = useState<{ isOpen: boolean; quoteId: string | null; clientId: string | null }>({ isOpen: false, quoteId: null, clientId: null });
  const [isSending, setIsSending] = useState(false);
  const [quoteSenders, setQuoteSenders] = useState<Array<{ sender_id: string; email_address: string }>>([]);
  const [quoteEffectiveSenderAddress, setQuoteEffectiveSenderAddress] = useState('');
  const [quoteSenderId, setQuoteSenderId] = useState(DEFAULT_SENDER_SELECTION);
  const selectedQuoteId = searchParams?.get('quoteId');
  const selectedMode = searchParams?.get('mode');
  const requestedSubtab = searchParams?.get('subtab');
  const isTemplateParam = searchParams?.get('isTemplate') === 'true';
  const opportunityId = searchParams?.get('opportunityId') ?? undefined;
  const opportunityClientId = searchParams?.get('clientId') ?? undefined;
  const opportunityContactId = searchParams?.get('contactId') ?? undefined;
  const opportunityTitle = searchParams?.get('title') ?? undefined;
  const sourceTemplateId = searchParams?.get('sourceTemplateId') ?? undefined;
  const activeSubTab = requestedSubtab && QUOTE_SUBTABS.includes(requestedSubtab as QuoteSubTab)
    ? (requestedSubtab as QuoteSubTab)
    : 'active';

  const isQuoteFormOpen = selectedQuoteId === 'new'
    || Boolean(selectedQuoteId && (selectedMode === 'edit' || selectedMode === 'detail'));

  // Plain text for the top bar: the tabs themselves carry counts.
  const tabCrumbs: Record<QuoteSubTab, string> = {
    active: t('quotesTab.tabCrumbs.active', { defaultValue: 'Active' }),
    sent: t('quotesTab.tabCrumbs.sent', { defaultValue: 'Sent' }),
    closed: t('quotesTab.tabCrumbs.closed', { defaultValue: 'Closed' }),
    approval: t('quotesTab.tabs.approval', { defaultValue: 'Approval queue' }),
  };
  useTabCrumb(isQuoteFormOpen ? null : tabCrumbs[activeSubTab]);

  useEffect(() => {
    if (!isQuoteFormOpen) {
      void loadData();
    }
  }, [isQuoteFormOpen]);

  useEffect(() => {
    if (!sendDialogState.isOpen) return;
    void listSelectableSenders({ mailClass: 'sales' }).then((result) => {
      setQuoteSenders(result.senders);
      setQuoteEffectiveSenderAddress(result.effectiveSenderAddress);
      setQuoteSenderId(DEFAULT_SENDER_SELECTION);
    }).catch((reason) => setError(reason instanceof Error ? reason.message : t('quoteForm.errors.loadSenders', {
      defaultValue: 'Could not load sender addresses.',
    })));
  }, [sendDialogState.isOpen]);

  const loadData = async (options?: { background?: boolean }) => {
    const isBackground = options?.background === true;
    try {
      if (!isBackground) {
        setIsLoading(true);
      }
      const [quotesResult, templatesResult] = await Promise.all([
        listQuotes({ is_template: false, pageSize: 200 }),
        getQuoteDocumentTemplates(),
      ]);

      if (isActionPermissionError(quotesResult)) {
        setError(getErrorMessage(quotesResult));
        setQuotes([]);
      } else {
        setQuotes(quotesResult.data);
        setError(null);
      }

      setTemplates(Array.isArray(templatesResult) ? templatesResult : []);
    } catch (loadError) {
      console.error('Error loading quotes:', loadError);
      setError(
        loadError instanceof Error
          ? loadError.message
          : t('quotesTab.errors.load', { defaultValue: 'Failed to load quotes' }),
      );
    } finally {
      if (!isBackground) {
        setIsLoading(false);
      }
    }
  };

  const handleSubTabChange = (tabId: string) => {
    if (tabId === activeSubTab) return;
    const params = new URLSearchParams();
    params.set('tab', 'quotes');
    params.set('subtab', tabId);
    router.push(`/msp/billing?${params.toString()}`);
  };

  const handleRowClick = (record: IQuoteListItem) => {
    const params = new URLSearchParams();
    params.set('tab', 'quotes');
    params.set('subtab', activeSubTab);
    if (selectedQuoteId === record.quote_id) {
      router.push(`/msp/billing?${params.toString()}`);
    } else {
      params.set('quoteId', record.quote_id);
      router.push(`/msp/billing?${params.toString()}`);
    }
  };

  const handleOpenQuote = () => {
    if (selectedQuoteId) {
      router.push(`/msp/billing?tab=quotes&quoteId=${selectedQuoteId}&mode=edit`);
    }
  };

  const triggerPdfDownload = async (quoteId: string) => {
    const result = await downloadQuotePdf(quoteId);
    if (isReturnedActionError(result)) {
      setError(getErrorMessage(result));
      return;
    }
    const { pdfData, fileName } = result as { pdfData: number[]; fileName: string };
    // LEVERAGE: pattern pdf-blob-download — keep this established download flow aligned with the other quote screens.
    const blob = new Blob([new Uint8Array(pdfData)], { type: 'application/pdf' });
    const blobUrl = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.setAttribute('download', fileName);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.URL.revokeObjectURL(blobUrl);
  };

  const handleDownloadPdf = async () => {
    if (!selectedQuoteId) return;
    await triggerPdfDownload(selectedQuoteId);
  };

  const handleConfirmSendQuote = async (payload: QuoteSendDialogPayload) => {
    const quoteId = sendDialogState.quoteId;
    if (!quoteId) return;

    setIsSending(true);
    setError(null);
    try {
      const result = await sendQuote(quoteId, payload);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
      } else {
        warnAboutImagesLeftOut(result, t);
        void loadData();
      }
      setSendDialogState({ isOpen: false, quoteId: null, clientId: null });
    } catch (err) {
      console.error('Failed to send quote:', err);
      setError(
        err instanceof Error
          ? err.message
          : t('quotesTab.errors.send', { defaultValue: 'Failed to send quote.' }),
      );
    } finally {
      setIsSending(false);
    }
  };

  const handleDuplicateQuote = async (quoteId: string) => {
    try {
      const result = await duplicateQuote(quoteId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      void loadData();
    } catch (err) {
      console.error('Failed to duplicate quote:', err);
      setError(
        err instanceof Error
          ? err.message
          : t('quotesTab.errors.duplicate', { defaultValue: 'Failed to duplicate quote.' }),
      );
    }
  };

  const handleResendQuote = async (quoteId: string) => {
    setError(null);
    try {
      const result = await resendQuote(quoteId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      void loadData();
    } catch (err) {
      console.error('Failed to resend quote:', err);
      setError(
        err instanceof Error
          ? err.message
          : t('quotesTab.errors.resend', { defaultValue: 'Failed to resend quote.' }),
      );
    }
  };

  const handleSendReminder = async (quoteId: string) => {
    setError(null);
    try {
      const result = await sendQuoteReminder(quoteId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      void loadData();
    } catch (err) {
      console.error('Failed to send quote reminder:', err);
      setError(
        err instanceof Error
          ? err.message
          : t('quotesTab.errors.sendReminder', { defaultValue: 'Failed to send quote reminder.' }),
      );
    }
  };

  const handleReviseQuote = async (quoteId: string) => {
    setError(null);
    try {
      const result = await createQuoteRevision(quoteId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      router.push(`/msp/billing?tab=quotes&quoteId=${result.quote_id}&mode=edit`);
      void loadData();
    } catch (err) {
      console.error('Failed to revise quote:', err);
      setError(
        err instanceof Error
          ? err.message
          : t('quoteDetail.errors.revise', { defaultValue: 'Failed to create quote revision' }),
      );
    }
  };

  const handleDeleteQuote = async () => {
    const quoteId = deleteDialogState.quoteId;
    if (!quoteId) return;

    setIsDeleting(true);
    setError(null);
    try {
      const result = await deleteQuote(quoteId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
      } else if (!result.deleted) {
        // Validation refusals come back as a result, not an error; don't swallow them.
        setError(
          result.message
            || t('quoteDetail.errors.deleteUnavailable', { defaultValue: 'Quote could not be deleted' }),
        );
      } else {
        void loadData();
      }
      setDeleteDialogState({ isOpen: false, quoteId: null });
    } catch (err) {
      console.error('Failed to delete quote:', err);
      setError(
        err instanceof Error
          ? err.message
          : t('quotesTab.errors.delete', { defaultValue: 'Failed to delete quote.' }),
      );
    } finally {
      setIsDeleting(false);
    }
  };

  const subtabCounts = useMemo(() => {
    const counts: Record<QuoteSubTab, number> = { active: 0, sent: 0, closed: 0, approval: 0 };
    for (const quote of quotes) {
      for (const [tab, statuses] of Object.entries(SUBTAB_STATUSES)) {
        if (statuses.includes(quote.status as QuoteStatus)) {
          counts[tab as QuoteSubTab]++;
        }
      }
    }
    return counts;
  }, [quotes]);

  if (isQuoteFormOpen) {
    return (
      <QuoteForm
        quoteId={selectedQuoteId}
        initialIsTemplate={isTemplateParam}
        initialContext={{
          clientId: opportunityClientId,
          contactId: opportunityContactId,
          opportunityId,
          title: opportunityTitle,
          sourceTemplateId,
        }}
        onCancel={() => opportunityId
          ? router.push(`/msp/opportunities/${opportunityId}`)
          : isTemplateParam
            ? router.push('/msp/billing?tab=quote-business-templates')
            : router.push('/msp/billing?tab=quotes')}
        backTo={opportunityId ? 'opportunity' : isTemplateParam ? 'quoteTemplates' : 'quotes'}
        onSaved={(savedQuoteId) => {
          // Reload the list when it is shown again. Starting server actions here
          // can interrupt this navigation and remount a blank new-quote form.
          if (opportunityId) {
            router.push(`/msp/opportunities/${opportunityId}`);
          } else if (isTemplateParam) {
            router.push('/msp/billing?tab=quote-business-templates');
          } else {
            // LEVERAGE: friction query-navigation — server actions can discard a
            // concurrent router navigation even when only client-side query state changes.
            // Next synchronizes useSearchParams with the native history API.
            window.history.pushState(null, '', `/msp/billing?tab=quotes&quoteId=${savedQuoteId}&mode=edit`);
          }
        }}
        onQuoteStatusChanged={() => loadData({ background: true })}
      />
    );
  }

  if (isLoading) {
    return (
      <Card>
        <div className="p-card">
          <LoadingIndicator
            className="text-muted-foreground"
            layout="stacked"
            spinnerProps={{ size: 'md' }}
            text={t('quotesTab.loading', { defaultValue: 'Loading quotes...' })}
            textClassName="text-muted-foreground"
          />
        </div>
      </Card>
    );
  }

  return (
    <ListPage edge="shell">
      <PageHeaderActions>
        <CreateButton
          id="quotes-new-quote"
          onClick={() => router.push('/msp/billing?tab=quotes&quoteId=new')}
          label={t('common.actions.newQuote', { defaultValue: 'New quote' })}
        />
      </PageHeaderActions>

      {error && (
        <Alert variant="destructive" className="mb-block">
          <AlertTitle>{t('quotesTab.title', { defaultValue: 'Quotes' })}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <CustomTabs
          tabs={[
            {
              id: 'active',
              label: t('quotesTab.tabs.active', { defaultValue: 'Active ({{count}})', count: subtabCounts.active }),
              content: (
                <QuoteSubTabContent
                  quotes={quotes}
                  subtab="active"
                  selectedQuoteId={selectedQuoteId}
                  templates={templates}
                  onRowClick={handleRowClick}
                  onOpen={handleOpenQuote}
                  onDownload={handleDownloadPdf}
                  onEdit={(id) => router.push(`/msp/billing?tab=quotes&quoteId=${id}&mode=edit`)}
                  onSend={(quote) => setSendDialogState({ isOpen: true, quoteId: quote.quote_id, clientId: quote.client_id ?? null })}
                  onResend={handleResendQuote}
                  onSendReminder={handleSendReminder}
                  onRevise={handleReviseQuote}
                  onDuplicate={handleDuplicateQuote}
                  onDownloadPdf={triggerPdfDownload}
                  onDelete={(id) => setDeleteDialogState({ isOpen: true, quoteId: id })}
                />
              ),
            },
            {
              id: 'sent',
              label: t('quotesTab.tabs.sent', { defaultValue: 'Sent ({{count}})', count: subtabCounts.sent }),
              content: (
                <QuoteSubTabContent
                  quotes={quotes}
                  subtab="sent"
                  selectedQuoteId={selectedQuoteId}
                  templates={templates}
                  onRowClick={handleRowClick}
                  onOpen={handleOpenQuote}
                  onDownload={handleDownloadPdf}
                  onEdit={(id) => router.push(`/msp/billing?tab=quotes&quoteId=${id}&mode=edit`)}
                  onSend={(quote) => setSendDialogState({ isOpen: true, quoteId: quote.quote_id, clientId: quote.client_id ?? null })}
                  onResend={handleResendQuote}
                  onSendReminder={handleSendReminder}
                  onRevise={handleReviseQuote}
                  onDuplicate={handleDuplicateQuote}
                  onDownloadPdf={triggerPdfDownload}
                  onDelete={(id) => setDeleteDialogState({ isOpen: true, quoteId: id })}
                />
              ),
            },
            {
              id: 'closed',
              label: t('quotesTab.tabs.closed', { defaultValue: 'Closed ({{count}})', count: subtabCounts.closed }),
              content: (
                <QuoteSubTabContent
                  quotes={quotes}
                  subtab="closed"
                  selectedQuoteId={selectedQuoteId}
                  templates={templates}
                  onRowClick={handleRowClick}
                  onOpen={handleOpenQuote}
                  onDownload={handleDownloadPdf}
                  onEdit={(id) => router.push(`/msp/billing?tab=quotes&quoteId=${id}&mode=edit`)}
                  onSend={(quote) => setSendDialogState({ isOpen: true, quoteId: quote.quote_id, clientId: quote.client_id ?? null })}
                  onResend={handleResendQuote}
                  onSendReminder={handleSendReminder}
                  onRevise={handleReviseQuote}
                  onDuplicate={handleDuplicateQuote}
                  onDownloadPdf={triggerPdfDownload}
                  onDelete={(id) => setDeleteDialogState({ isOpen: true, quoteId: id })}
                />
              ),
            },
            {
              id: 'approval',
              label: tabCrumbs.approval,
              content: <QuoteApprovalDashboard embedded />,
            },
          ]}
          defaultTab={activeSubTab}
          onTabChange={handleSubTabChange}
        />

      <ConfirmationDialog
        id="delete-quote-confirmation"
        isOpen={deleteDialogState.isOpen}
        onClose={() => setDeleteDialogState({ isOpen: false, quoteId: null })}
        onConfirm={handleDeleteQuote}
        title={t('quotesTab.dialogs.delete.title', { defaultValue: 'Delete quote' })}
        message={t('quotesTab.dialogs.delete.description', {
          defaultValue: 'This action cannot be undone.',
        })}
        confirmLabel={t('common.actions.delete', { defaultValue: 'Delete' })}
        cancelLabel={t('common.actions.cancel', { defaultValue: 'Cancel' })}
        isConfirming={isDeleting}
      />

      <QuoteSendDialog
        idPrefix="send-quote"
        isOpen={sendDialogState.isOpen}
        clientId={sendDialogState.clientId}
        isSending={isSending}
        senders={quoteSenders}
        effectiveSenderAddress={quoteEffectiveSenderAddress}
        senderId={quoteSenderId}
        onSenderChange={setQuoteSenderId}
        onClose={() => setSendDialogState({ isOpen: false, quoteId: null, clientId: null })}
        onConfirm={(payload) => void handleConfirmSendQuote(payload)}
      />
    </ListPage>
  );
};

export default QuotesTab;
