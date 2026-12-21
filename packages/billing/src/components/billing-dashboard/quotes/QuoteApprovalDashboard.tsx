'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Card } from '@alga-psa/ui/components/Card';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import type { ColumnDefinition, IQuoteListItem, QuoteStatus } from '@alga-psa/types';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { getQuoteApprovalSettings, listQuotes, updateQuoteApprovalSettings, updateQuoteEmailLinkReviewSettings } from '../../../actions/quoteActions';
import QuoteDetail from './QuoteDetail';
import QuoteSoleApproverNotice from './QuoteSoleApproverNotice';
import QuoteStatusBadge from './QuoteStatusBadge';

interface QuoteApprovalDashboardProps {
  embedded?: boolean;
}

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const QuoteApprovalDashboard: React.FC<QuoteApprovalDashboardProps> = ({ embedded = false }) => {
  const { t } = useTranslation('msp/quotes');
  const { formatCurrency, formatCalendarDate } = useFormatters();
  const router = useRouter();
  const searchParams = useSearchParams();
  const selectedQuoteId = embedded ? null : searchParams?.get('quoteId');
  const [quotes, setQuotes] = useState<IQuoteListItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'pending_approval' | 'approved'>('pending_approval');
  const [approvalRequired, setApprovalRequired] = useState(false);
  // True when the current user is the tenant's only possible quote approver, so they
  // can approve their own quotes (alga-2026-0002597).
  const [isSoleApprover, setIsSoleApprover] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [emailLinkReviewEnabled, setEmailLinkReviewEnabled] = useState(true);
  // Saved lifetime (null = default) and the text currently in the input.
  const [savedLifetimeHours, setSavedLifetimeHours] = useState<number | null>(null);
  const [lifetimeInput, setLifetimeInput] = useState('');

  useEffect(() => {
    void loadQuotes(statusFilter);
    void loadSettings();
  }, [statusFilter]);

  const loadQuotes = async (status: 'pending_approval' | 'approved') => {
    try {
      setIsLoading(true);
      const result = await listQuotes({
        is_template: false,
        status,
        pageSize: 200,
        sortBy: 'quote_date',
        sortOrder: 'desc',
      });

      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        setQuotes([]);
        return;
      }

      setQuotes(result.data);
      setError(null);
    } catch (loadError) {
      console.error('Error loading quote approvals:', loadError);
      setError(loadError instanceof Error ? loadError.message : t('quoteApproval.errors.load', {
        defaultValue: 'Failed to load quote approvals',
      }));
    } finally {
      setIsLoading(false);
    }
  };

  const loadSettings = async () => {
    const result = await getQuoteApprovalSettings();
    if (!isReturnedActionError(result)) {
      setApprovalRequired(result.approvalRequired === true);
      setIsSoleApprover(result.currentUserIsSoleApprover === true);
      setEmailLinkReviewEnabled(result.emailLinkReview?.enabled !== false);
      setSavedLifetimeHours(result.emailLinkReview?.linkLifetimeHours ?? null);
      setLifetimeInput(result.emailLinkReview?.linkLifetimeHours?.toString() ?? '');
    }
  };

  const saveEmailLinkReview = async (enabled: boolean, lifetimeText: string) => {
    const trimmed = lifetimeText.trim();
    const hours = trimmed === '' ? null : Number(trimmed);
    try {
      setIsSavingSettings(true);
      const result = await updateQuoteEmailLinkReviewSettings({ enabled, linkLifetimeHours: hours });
      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }
      setEmailLinkReviewEnabled(result.enabled);
      setSavedLifetimeHours(result.linkLifetimeHours);
      setLifetimeInput(result.linkLifetimeHours?.toString() ?? '');
      setError(null);
    } catch (settingsError) {
      // Roll the inputs back to what is saved.
      setLifetimeInput(savedLifetimeHours?.toString() ?? '');
      setError(settingsError instanceof Error ? settingsError.message : t('quoteApproval.errors.settings', {
        defaultValue: 'Failed to update quote approval settings',
      }));
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handleApprovalRequiredChange = async (checked: boolean) => {
    try {
      setIsSavingSettings(true);
      const result = await updateQuoteApprovalSettings(checked);
      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }
      setApprovalRequired(result.approvalRequired);
      // Whether the user is the sole approver only matters (and is only computed) while
      // approval is required, so refresh it after the toggle changes.
      await loadSettings();
    } catch (settingsError) {
      setError(settingsError instanceof Error ? settingsError.message : t('quoteApproval.errors.settings', {
        defaultValue: 'Failed to update quote approval settings',
      }));
    } finally {
      setIsSavingSettings(false);
    }
  };

  const columns: ColumnDefinition<IQuoteListItem>[] = useMemo(() => ([
    {
      title: t('common.columns.quoteNumber', { defaultValue: 'Quote #' }),
      dataIndex: 'display_quote_number' as const,
      render: (value: string | null | undefined) => value || '—',
    },
    {
      title: t('common.columns.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name' as const,
      render: (value, record) => <ClientNameCell clientName={value as string | null | undefined} clientId={record.client_id} logoUrl={record.logoUrl ?? null} />,
    },
    {
      title: t('common.columns.title', { defaultValue: 'Title' }),
      dataIndex: 'title' as const,
      render: (value: string | null | undefined) => value || '—',
    },
    {
      title: t('common.columns.amount', { defaultValue: 'Amount' }),
      dataIndex: 'total_amount',
      render: (value: number, record) => formatCurrency(Number(value ?? 0) / 100, record.currency_code || 'USD'),
    },
    {
      title: t('common.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'status',
      render: (value: string | null | undefined) => <QuoteStatusBadge status={(value || 'draft') as QuoteStatus} />,
    },
    {
      title: t('common.columns.quoteDate', { defaultValue: 'Quote Date' }),
      dataIndex: 'quote_date',
      render: (value: string | null | undefined) => value ? formatCalendarDate(value) : '—',
    },
    {
      title: t('common.columns.validUntil', { defaultValue: 'Valid Until' }),
      dataIndex: 'valid_until',
      render: (value: string | null | undefined) => value ? formatCalendarDate(value) : '—',
    },
  ]), [formatCurrency, formatCalendarDate, t]);

  if (selectedQuoteId) {
    return (
      <QuoteDetail
        quoteId={selectedQuoteId}
        onBack={() => router.push('/msp/quote-approvals')}
        onSelectVersion={(quoteVersionId) => router.push(`/msp/quote-approvals?quoteId=${quoteVersionId}`)}
      />
    );
  }

  const handleRowClickNavigation = (record: IQuoteListItem) => {
    if (embedded) {
      router.push(`/msp/billing?tab=quotes&quoteId=${record.quote_id}&mode=detail`);
    } else {
      router.push(`/msp/quote-approvals?quoteId=${record.quote_id}`);
    }
  };

  const content = (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
        <div>
          {!embedded && (
            <h1 className="text-2xl font-semibold text-foreground">
              {t('quoteApproval.title', { defaultValue: 'Quote Approvals' })}
            </h1>
          )}
          <p className="text-sm text-muted-foreground">
            {t('quoteApproval.description', {
              defaultValue: 'Review quotes waiting for manager approval before they can be sent to clients.',
            })}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-4">
          <div className="space-y-1">
            <div className="text-sm font-medium text-foreground">
              {t('quoteApproval.settings.label', { defaultValue: 'Approval required before sending' })}
            </div>
            <div className="flex items-center gap-3">
              <Switch
                checked={approvalRequired}
                onCheckedChange={handleApprovalRequiredChange}
                disabled={isSavingSettings}
              />
              <span className="text-sm text-muted-foreground">
                {approvalRequired
                  ? t('quoteApproval.settings.enabled', {
                    defaultValue: 'Draft quotes must be approved before sending.',
                  })
                  : t('quoteApproval.settings.disabled', {
                    defaultValue: 'Draft quotes can be sent without approval.',
                  })}
              </span>
            </div>
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-3">
              <Switch
                id="quote-email-link-review-switch"
                checked={emailLinkReviewEnabled}
                onCheckedChange={(checked) => void saveEmailLinkReview(checked, lifetimeInput)}
                disabled={isSavingSettings}
              />
              <label htmlFor="quote-email-link-review-switch" className="text-sm font-medium text-foreground">
                {t('quoteApproval.emailLinkReview.label', {
                  defaultValue: 'Let clients review and approve quotes from the email link without signing in',
                })}
              </label>
            </div>
            {emailLinkReviewEnabled && (
              <div className="max-w-[260px]">
                <Input
                  id="quote-email-link-review-lifetime"
                  type="number"
                  min={24}
                  max={2160}
                  step={1}
                  label={t('quoteApproval.emailLinkReview.lifetimeLabel', { defaultValue: 'Link lifetime (hours)' })}
                  placeholder={t('quoteApproval.emailLinkReview.lifetimePlaceholder', {
                    defaultValue: 'Default: until the quote expires',
                  })}
                  value={lifetimeInput}
                  disabled={isSavingSettings}
                  onChange={(event) => setLifetimeInput(event.target.value)}
                  onBlur={() => {
                    if (lifetimeInput.trim() !== (savedLifetimeHours?.toString() ?? '')) {
                      void saveEmailLinkReview(emailLinkReviewEnabled, lifetimeInput);
                    }
                  }}
                />
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('quoteApproval.emailLinkReview.lifetimeHelp', {
                    defaultValue: 'Between 24 and 2160 hours. Leave empty to use the quote expiry date (30 days when it has none).',
                  })}
                </p>
              </div>
            )}
          </div>
          <div className="flex flex-col gap-1 text-sm font-medium text-foreground">
            <label htmlFor="quote-approvals-status-filter">
              {t('quoteApproval.filters.status', { defaultValue: 'Status' })}
            </label>
            <div className="min-w-[180px]">
              <CustomSelect
                id="quote-approvals-status-filter"
                value={statusFilter}
                onValueChange={(value) => setStatusFilter(value as 'pending_approval' | 'approved')}
                options={[
                  {
                    value: 'pending_approval',
                    label: t('quoteApproval.filters.pendingApproval', { defaultValue: 'Pending Approval' }),
                  },
                  {
                    value: 'approved',
                    label: t('quoteApproval.filters.approved', { defaultValue: 'Approved' }),
                  },
                ]}
              />
            </div>
          </div>
          {!embedded && (
            <Button id="quote-approvals-back-billing" variant="outline" onClick={() => router.push('/msp/billing?tab=quotes')}>
              {t('quoteApproval.actions.backToQuotes', { defaultValue: 'Back to Quotes' })}
            </Button>
          )}
        </div>
      </div>

      {approvalRequired && isSoleApprover && (
        <QuoteSoleApproverNotice id="quote-approvals-sole-approver-notice" context="settings" />
      )}

      {error ? (
        <Alert variant="destructive">
          <AlertTitle>{t('quoteApproval.title', { defaultValue: 'Quote Approvals' })}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : isLoading ? (
        <LoadingIndicator
          className="py-12 text-muted-foreground"
          layout="stacked"
          spinnerProps={{ size: 'md' }}
          text={t('quoteApproval.loading', { defaultValue: 'Loading approval queue...' })}
          textClassName="text-muted-foreground"
        />
      ) : quotes.length === 0 ? (
        <Alert>
          <AlertTitle>{t('quoteApproval.empty.title', { defaultValue: 'No quotes found' })}</AlertTitle>
          <AlertDescription>
            {statusFilter === 'pending_approval'
              ? t('quoteApproval.empty.pendingApproval', {
                defaultValue: 'There are no quotes in the pending approval queue right now.',
              })
              : t('quoteApproval.empty.approved', {
                defaultValue: 'There are no quotes in the approved queue right now.',
              })}
          </AlertDescription>
        </Alert>
      ) : (
        <DataTable id="quote-approvals-table"
          data={quotes}
          columns={columns}
          pagination
          onRowClick={handleRowClickNavigation}
          rowClassName={() => 'cursor-pointer'}
        />
      )}
    </div>
  );

  if (embedded) {
    return content;
  }

  return (
    <Card>
      <div className="p-4">
        {content}
      </div>
    </Card>
  );
};

export default QuoteApprovalDashboard;
