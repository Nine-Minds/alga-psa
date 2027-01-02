'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Switch } from '@alga-psa/ui/components/Switch';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarRow,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import type { ColumnDefinition, IQuoteListItem, QuoteStatus } from '@alga-psa/types';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { getQuoteApprovalSettings, listQuotes, updateQuoteApprovalSettings, updateQuoteEmailLinkReviewSettings } from '../../../actions/quoteActions';
import QuoteDetail from './QuoteDetail';
import QuoteSoleApproverNotice from './QuoteSoleApproverNotice';
import QuoteStatusBadge from './QuoteStatusBadge';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';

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
  const returnFilters = searchParams?.get('returnFilters');
  const [quotes, setQuotes] = useState<IQuoteListItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const list = useListController({
    id: 'quote-approvals',
    filters: [
      selectFilter({
        key: 'status',
        name: t('quoteApproval.filters.status', { defaultValue: 'Status' }),
        defaultValue: 'pending_approval',
        options: [
          { value: 'pending_approval', label: t('quoteApproval.filters.pendingApproval', { defaultValue: 'Pending approval' }) },
          { value: 'approved', label: t('quoteApproval.filters.approved', { defaultValue: 'Approved' }) },
        ],
      }),
    ],
    address: embedded ? { prefix: 'approvals.', keep: ['subtab'] } : {},
  });
  const statusFilter = list.query.values.status;
  const [approvalRequired, setApprovalRequired] = useState(false);
  // True when the current user is the tenant's only possible quote approver, so they
  // can approve their own quotes (alga-2026-0002597).
  const [isSoleApprover, setIsSoleApprover] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [emailLinkReviewEnabled, setEmailLinkReviewEnabled] = useState(true);
  // Saved lifetime (null = default) and the text currently in the input.
  const [savedLifetimeHours, setSavedLifetimeHours] = useState<number | null>(null);
  const [lifetimeHours, setLifetimeHours] = useState<number | null>(null);
  const lifetimeHoursRef = useRef<number | null>(null);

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
      setLifetimeHours(result.emailLinkReview?.linkLifetimeHours ?? null);
    }
  };

  const saveEmailLinkReview = async (enabled: boolean, hours: number | null) => {
    try {
      setIsSavingSettings(true);
      const result = await updateQuoteEmailLinkReviewSettings({ enabled, linkLifetimeHours: hours });
      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }
      setEmailLinkReviewEnabled(result.enabled);
      setSavedLifetimeHours(result.linkLifetimeHours);
      setLifetimeHours(result.linkLifetimeHours);
      setError(null);
    } catch (settingsError) {
      // Roll the inputs back to what is saved.
      setLifetimeHours(savedLifetimeHours);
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
      kind: 'identifier',
      render: (value: string | null | undefined) => value || '—',
    },
    {
      title: t('common.columns.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name' as const,
      kind: 'person' as const,
      keep: 1,
      render: (value, record) => <ClientNameCell clientName={value as string | null | undefined} clientId={record.client_id} logoUrl={record.logoUrl ?? null} />,
    },
    {
      title: t('common.columns.title', { defaultValue: 'Title' }),
      dataIndex: 'title' as const,
      kind: 'name' as const,
      keep: 3,
      render: (value: string | null | undefined) => value || '—',
    },
    {
      title: t('common.columns.amount', { defaultValue: 'Amount' }),
      dataIndex: 'total_amount',
      kind: 'number',
      keep: 2,
      render: (value: number, record) => formatCurrency(Number(value ?? 0) / 100, record.currency_code || 'USD'),
    },
    {
      title: t('common.columns.status', { defaultValue: 'Status' }),
      dataIndex: 'status',
      kind: 'status',
      keep: 4,
      render: (value: string | null | undefined) => <QuoteStatusBadge status={(value || 'draft') as QuoteStatus} />,
    },
    {
      title: t('common.columns.quoteDate', { defaultValue: 'Quote date' }),
      dataIndex: 'quote_date',
      kind: 'date',
      keep: 6,
      render: (value: string | null | undefined) => value ? formatCalendarDate(value) : '—',
    },
    {
      title: t('common.columns.validUntil', { defaultValue: 'Valid until' }),
      dataIndex: 'valid_until',
      kind: 'date',
      keep: 5,
      render: (value: string | null | undefined) => value ? formatCalendarDate(value) : '—',
    },
  ]), [formatCurrency, formatCalendarDate, t]);

  if (selectedQuoteId) {
    return (
      <QuoteDetail
        quoteId={selectedQuoteId}
        onBack={() => router.push(`/msp/quote-approvals${returnFilters ? `?${decodeURIComponent(returnFilters)}` : ''}`)}
        backTo="quoteApprovals"
        onSelectVersion={(quoteVersionId) => router.push(`/msp/quote-approvals?quoteId=${quoteVersionId}${returnFilters ? `&returnFilters=${encodeURIComponent(returnFilters)}` : ''}`)}
      />
    );
  }

  const handleRowClickNavigation = (record: IQuoteListItem) => {
    if (embedded) {
      list.openRecord(`/msp/billing?tab=quotes&quoteId=${record.quote_id}&mode=detail`);
    } else {
      list.openRecord(`/msp/quote-approvals?quoteId=${record.quote_id}`);
    }
  };

  const approvalControls = (
    <ListToolbarRow className="items-start gap-x-block">
      <div className="space-y-label">
        <div className="text-sm font-medium text-foreground">
          {t('quoteApproval.settings.label', { defaultValue: 'Approval required before sending' })}
        </div>
        <div className="flex items-center gap-toolbar">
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
      <div className="space-y-label">
        <div className="flex items-center gap-toolbar">
          <Switch
            id="quote-email-link-review-switch"
            checked={emailLinkReviewEnabled}
            onCheckedChange={(checked) => void saveEmailLinkReview(checked, lifetimeHours)}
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
            <NumericInput
              id="quote-email-link-review-lifetime"
              label={t('quoteApproval.emailLinkReview.lifetimeLabel', { defaultValue: 'Link lifetime (hours)' })}
              placeholder={t('quoteApproval.emailLinkReview.lifetimePlaceholder', {
                defaultValue: 'Default: until the quote expires',
              })}
              disabled={isSavingSettings}
              onBlur={() => {
                // The ref already has the bounds the field applied as it was left.
                if (lifetimeHoursRef.current !== savedLifetimeHours) {
                  void saveEmailLinkReview(emailLinkReviewEnabled, lifetimeHoursRef.current);
                }
              }}
              maxDecimals={0}
              min={24}
              max={2160}
              value={lifetimeHours ?? undefined}
              onChange={(hours) => {
                lifetimeHoursRef.current = hours ?? null;
                setLifetimeHours(hours ?? null);
              }}
            />
            <p className="mt-label text-xs text-muted-foreground">
              {t('quoteApproval.emailLinkReview.lifetimeHelp', {
                defaultValue: 'Between 24 and 2160 hours. Leave empty to use the quote expiry date (30 days when it has none).',
              })}
            </p>
          </div>
        )}
      </div>
    </ListToolbarRow>
  );

  const content = (
    <ListCard>
      <ListToolbarSurface className="space-y-head">
        {approvalControls}
        <ListFilterToolbar controller={list} />
      </ListToolbarSurface>
      <ListCardBody>
        {approvalRequired && isSoleApprover && (
          <QuoteSoleApproverNotice id="quote-approvals-sole-approver-notice" context="settings" />
        )}

        {error ? (
          <Alert variant="destructive">
            <AlertTitle>{t('quoteApproval.title', { defaultValue: 'Quote approvals' })}</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : isLoading ? (
          <LoadingIndicator
            className="p-card text-muted-foreground"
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
            {...list.paging}
            columns={columns}
            pagination
            onRowClick={handleRowClickNavigation}
            rowClassName={() => 'cursor-pointer'}
          />
        )}
      </ListCardBody>
    </ListCard>
  );

  if (embedded) {
    return content;
  }

  return (
    <ListPage>
      <ListPageHeading
        back={<BackNav id="quote-approvals-back-billing" href="/msp/billing?tab=quotes" backTo="quotes" />}
        title={t('quoteApproval.title', { defaultValue: 'Quote approvals' })}
      />
      {content}
    </ListPage>
  );
};

export default QuoteApprovalDashboard;
