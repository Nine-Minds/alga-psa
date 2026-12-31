'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React from 'react';
import toast from 'react-hot-toast';
import { MoreVertical } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@alga-psa/ui/components/DropdownMenu';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  discardPriceBookAction,
  downloadPriceBookCsvAction,
  listPriceBooksAction,
  makePriceBookActiveAgainAction,
  previewMakePriceBookActiveAgainAction,
  withdrawPriceBookAction,
  type MakeActiveAgainPreview,
} from '@alga-psa/billing/actions/priceBookActions';
import type { PriceBookDisplayStatus, PriceBookSummary } from '@alga-psa/billing/lib/catalog/priceBooks';
import PriceBookImportDialog from './PriceBookImportDialog';

const STATUS_VARIANT: Record<PriceBookDisplayStatus, BadgeVariant> = {
  active: 'success', scheduled: 'info', superseded: 'default-muted', draft: 'warning',
};
const iso = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/**
 * Billing settings → Price books. Each price book is a named, dated group of
 * catalog prices; which one is "active" is derived from the dates, never stored.
 * No ids are shown: a price book is identified by its name and date.
 */
export default function PriceBooksTab({
  marketplaceSubscriptionsEnabled = false,
}: {
  marketplaceSubscriptionsEnabled?: boolean;
} = {}): React.JSX.Element {
  const { t } = useTranslation('msp/billing-settings');
  const { formatDate } = useFormatters();
  const format = useCurrencyFormat();
  const [books, setBooks] = React.useState<PriceBookSummary[]>([]);
  const [importOpen, setImportOpen] = React.useState(false);
  const [savedJobId, setSavedJobId] = React.useState<string | null>(null);
  const [confirm, setConfirm] = React.useState<{ kind: 'withdraw' | 'discard'; book: PriceBookSummary } | null>(null);
  const [reactivate, setReactivate] = React.useState<{ book: PriceBookSummary; name: string; date: Date; preview: MakeActiveAgainPreview | null } | null>(null);
  const reactivateRequestId = React.useRef(0);
  const [reactivatePending, setReactivatePending] = React.useState(false);
  const [reactivatePreviewKey, setReactivatePreviewKey] = React.useState<string | null>(null);
  // The impact calculation names which rule governs a metered rate; show that
  // rule in the reader's language.
  const rateSourceLabel = (source: string | undefined): string => {
    switch (source ?? 'catalog rate') {
      case 'catalog rate': return t('priceBooks.reactivate.rateSource.catalog', { defaultValue: 'catalog rate' });
      case 'contract override': return t('priceBooks.reactivate.rateSource.contractOverride', { defaultValue: 'contract override' });
      case 'configured usage tiers': return t('priceBooks.reactivate.rateSource.usageTiers', { defaultValue: 'configured usage tiers' });
      default: return source as string;
    }
  };
  const reactivationImpactColumns: ColumnDefinition<MakeActiveAgainPreview['impact']['willChange'][number]>[] = [
    { title: t('priceBooks.reactivate.columns.client', { defaultValue: 'Client' }), dataIndex: 'clientName', kind: 'name', render: (value: string | null) => value ?? '—' },
    { title: t('priceBooks.reactivate.columns.contract', { defaultValue: 'Contract' }), dataIndex: 'contractName', kind: 'text', keep: 1, render: (value: string | null) => value ?? '—' },
    { title: t('priceBooks.reactivate.columns.line', { defaultValue: 'Contract line' }), dataIndex: 'contractLineName', kind: 'text', keep: 3, render: (value: string | null) => value ?? '—' },
    { title: t('priceBooks.reactivate.columns.period', { defaultValue: 'Service period' }), dataIndex: 'servicePeriodStart', kind: 'text', keep: 4, render: (_: string, row) => `${formatDate(new Date(`${row.servicePeriodStart}T00:00:00`))} – ${formatDate(new Date(`${row.servicePeriodEnd}T00:00:00`))}` },
    { title: t('priceBooks.reactivate.columns.currency', { defaultValue: 'Currency' }), dataIndex: 'currency', kind: 'identifier', keep: 6 },
    { title: t('priceBooks.reactivate.columns.basis', { defaultValue: 'Pricing basis' }), dataIndex: 'pricingBasis', kind: 'text', keep: 5, render: (value: string | undefined) => value ? t(`priceBooks.import.basis.${value}`, { defaultValue: value }) : '—' },
    { title: t('priceBooks.reactivate.columns.rate', { defaultValue: 'Current → restored' }), dataIndex: 'currentRateCents', kind: 'text', keep: 2, render: (_: number | null, row) => `${row.currentRateCents === null ? '—' : format.money(row.currentRateCents, row.currency)} → ${row.newRateCents === null ? '—' : format.money(row.newRateCents, row.currency)}${row.currentRateCents === null && row.newRateCents === null ? ` (${row.reason ?? '—'})` : ''}` },
    { title: t('priceBooks.reactivate.columns.rateDetails', { defaultValue: 'Hourly and usage rates' }), dataIndex: 'rateImpacts', kind: 'longText', keep: 7, render: (_: unknown, row) => row.rateImpacts?.length ? <div className="space-y-1">{row.rateImpacts.map((impact) => <div key={`${impact.serviceId}-${impact.rateUnit}-${impact.rateSource ?? ''}`}>
      <div>{t('priceBooks.reactivate.rateLine', {
        defaultValue: '{{current}} → {{next}} / {{unit}} · {{source}}',
        current: impact.currentRateCents === null ? '—' : format.money(impact.currentRateCents, row.currency),
        next: impact.newRateCents === null ? '—' : format.money(impact.newRateCents, row.currency),
        unit: impact.rateUnit === 'hour'
          ? t('priceBooks.reactivate.rateUnit.hour', { defaultValue: 'hour' })
          : t('priceBooks.reactivate.rateUnit.unit', { defaultValue: 'unit' }),
        source: rateSourceLabel(impact.rateSource),
      })}</div>
      {impact.userTypeRates?.map((rate) => <div key={rate.userType} className="text-xs text-muted-foreground">{t('priceBooks.reactivate.userTypeRate', { defaultValue: '{{userType}}: {{rate}} / hour', userType: rate.userType, rate: format.money(rate.rateCents, row.currency) })}</div>)}
      {impact.tierRates?.map((tier) => <div key={`${tier.minQuantity}-${tier.maxQuantity ?? 'open'}`} className="text-xs text-muted-foreground">{t('priceBooks.reactivate.tierRate', { defaultValue: '{{min}}–{{max}}: {{rate}} / unit', min: tier.minQuantity, max: tier.maxQuantity ?? '∞', rate: format.money(tier.rateCents, row.currency) })}</div>)}
    </div>)}</div> : '—' },
  ];

  const reactivationItemColumns: ColumnDefinition<MakeActiveAgainPreview['items'][number]>[] = [
    { title: t('priceBooks.reactivate.items.item', { defaultValue: 'Item' }), dataIndex: 'serviceName', kind: 'name' },
    { title: t('priceBooks.reactivate.items.kind', { defaultValue: 'Kind' }), dataIndex: 'itemKind', kind: 'text', keep: 3, render: (value: string) => t(`priceBooks.import.kind.${value}`, { defaultValue: value }) },
    { title: t('priceBooks.reactivate.items.currency', { defaultValue: 'Currency' }), dataIndex: 'currency', kind: 'identifier', keep: 4 },
    { title: t('priceBooks.reactivate.items.current', { defaultValue: 'Current' }), dataIndex: 'currentRateMinor', kind: 'number', keep: 2, render: (value: number | null, row) => value === null ? '—' : format.money(value, row.currency) },
    { title: t('priceBooks.reactivate.items.restored', { defaultValue: 'Restored' }), dataIndex: 'restoredRateMinor', kind: 'number', keep: 1, render: (value: number, row) => format.money(value, row.currency) },
  ];

  const load = React.useCallback(async () => {
    const result = await listPriceBooksAction();
    if (Array.isArray(result)) setBooks(result);
    else handleError(result);
  }, []);
  React.useEffect(() => { void load(); }, [load]);

  const download = async (book: PriceBookSummary) => {
    const result = await downloadPriceBookCsvAction(book.price_book_id);
    if ('csv' in result) {
      const url = URL.createObjectURL(new Blob([result.csv], { type: 'text/csv;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url; link.download = result.fileName; link.click();
      URL.revokeObjectURL(url);
    } else handleError(result);
  };

  const openReactivate = async (book: PriceBookSummary) => {
    const date = new Date();
    setReactivate({ book, name: `${book.name} (re-activated ${iso(date)})`, date, preview: null });
    await refreshPreviewFor(book, date);
  };
  const refreshPreviewFor = async (book: PriceBookSummary, date: Date) => {
    const requestId = ++reactivateRequestId.current;
    const key = `${book.price_book_id}|${iso(date)}`;
    setReactivatePending(true);
    setReactivatePreviewKey(null);
    try {
      const preview = await previewMakePriceBookActiveAgainAction(book.price_book_id, iso(date));
      if (requestId !== reactivateRequestId.current) return;
      if ('impact' in preview) {
        setReactivate((current) => current && current.book.price_book_id === book.price_book_id && iso(current.date) === iso(date)
          ? { ...current, preview }
          : current);
        setReactivatePreviewKey(key);
      } else {
        setReactivate((current) => current && { ...current, preview: null });
      }
    } catch {
      if (requestId === reactivateRequestId.current) setReactivate((current) => current && { ...current, preview: null });
    } finally {
      if (requestId === reactivateRequestId.current) setReactivatePending(false);
    }
  };
  const refreshReactivatePreview = async (date: Date) => {
    if (!reactivate) return;
    setReactivate({ ...reactivate, date, preview: null });
    await refreshPreviewFor(reactivate.book, date);
  };
  const [reactivating, setReactivating] = React.useState(false);
  const previewReady = reactivate?.preview && !reactivatePending
    && reactivatePreviewKey === `${reactivate.book.price_book_id}|${iso(reactivate.date)}`
    && !reactivate.preview.conflicts?.length;
  const closeReactivate = () => {
    reactivateRequestId.current += 1;
    setReactivatePending(false);
    setReactivatePreviewKey(null);
    setReactivate(null);
  };

  const confirmReactivate = async () => {
    if (!previewReady || !reactivate?.preview || reactivating) return;
    setReactivating(true);
    try {
      const result = await makePriceBookActiveAgainAction(reactivate.book.price_book_id, {
        name: reactivate.name,
        effectiveDate: iso(reactivate.date),
        previewToken: reactivate.preview.previewToken,
      });
      if ('priceBookId' in result) {
        toast.success(t('priceBooks.toast.reactivated', { defaultValue: 'Price book created.' }));
        closeReactivate();
        await load();
      } else handleError(result);
    } finally {
      setReactivating(false);
    }
  };

  const runConfirmed = async () => {
    if (!confirm) return;
    const result = confirm.kind === 'withdraw' ? await withdrawPriceBookAction(confirm.book.price_book_id) : await discardPriceBookAction(confirm.book.price_book_id);
    if ('permissionError' in result || 'error' in result) handleError(result as never);
    else toast.success(confirm.kind === 'withdraw' ? t('priceBooks.toast.withdrawn', { defaultValue: 'Price book withdrawn.' }) : t('priceBooks.toast.discarded', { defaultValue: 'Draft discarded.' }));
    setConfirm(null);
    await load();
  };

  const columns: ColumnDefinition<PriceBookSummary>[] = [
    { title: t('priceBooks.columns.name', { defaultValue: 'Name' }), dataIndex: 'name', kind: 'name' },
    { title: t('priceBooks.columns.effectiveDate', { defaultValue: 'Effective date' }), dataIndex: 'effective_date', kind: 'date', keep: 2, render: (value: string) => formatDate(value) },
    {
      title: t('priceBooks.columns.status', { defaultValue: 'Status' }), dataIndex: 'displayStatus', kind: 'status', keep: 1,
      render: (value: PriceBookDisplayStatus) => <Badge variant={STATUS_VARIANT[value]}>{t(`priceBooks.status.${value}`, { defaultValue: value })}</Badge>,
    },
    { title: t('priceBooks.columns.items', { defaultValue: 'Items' }), dataIndex: 'itemCount', kind: 'number', keep: 3 },
    { title: t('priceBooks.columns.currencies', { defaultValue: 'Currencies' }), dataIndex: 'currencyCount', kind: 'number', keep: 4 },
    { title: t('priceBooks.columns.appliedBy', { defaultValue: 'Applied by' }), dataIndex: 'appliedByName', kind: 'person', keep: 5, render: (value: string | null) => value ?? '—' },
    { title: t('priceBooks.columns.appliedAt', { defaultValue: 'Applied' }), dataIndex: 'applied_at', kind: 'date', keep: 6, render: (value: string | null) => value ? formatDate(value) : '—' },
    {
      title: '', dataIndex: 'price_book_id', kind: 'actions', id: 'actions', sortable: false,
      render: (_: string, book: PriceBookSummary) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button id={`price-book-actions-${book.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`} variant="ghost" className="h-8 w-8 p-0" aria-label={t('priceBooks.actions.menu', { defaultValue: 'Price book actions' })}><MoreVertical className="h-4 w-4" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {book.displayStatus !== 'draft' && <DropdownMenuItem id="price-book-download" onClick={() => download(book)}>{t('priceBooks.actions.download', { defaultValue: 'Download' })}</DropdownMenuItem>}
            {book.importJobIds.map((jobId, index) => <DropdownMenuItem key={jobId} id={`price-book-import-report-${index + 1}`} onClick={() => { setSavedJobId(jobId); setImportOpen(true); }}>{book.importJobIds.length > 1
              ? t('priceBooks.actions.importRevisionReport', { defaultValue: 'View import report (revision {{revision}})', revision: book.importJobIds.length - index })
              : t('priceBooks.actions.importReport', { defaultValue: 'View import report' })}</DropdownMenuItem>)}
            {(book.displayStatus === 'superseded' || book.displayStatus === 'active') && <DropdownMenuItem id="price-book-make-active-again" onClick={() => openReactivate(book)}>{t('priceBooks.actions.makeActiveAgain', { defaultValue: 'Make active again' })}</DropdownMenuItem>}
            {book.displayStatus === 'scheduled' && <DropdownMenuItem id="price-book-withdraw" onClick={() => setConfirm({ kind: 'withdraw', book })}>{t('priceBooks.actions.withdraw', { defaultValue: 'Withdraw' })}</DropdownMenuItem>}
            {book.displayStatus === 'draft' && <DropdownMenuItem id="price-book-discard" onClick={() => setConfirm({ kind: 'discard', book })}>{t('priceBooks.actions.discard', { defaultValue: 'Discard' })}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  return (
    <SettingsSection
      wide
      title={t('tabs.priceBooks', { defaultValue: 'Price books' })}
      description={t('priceBooks.description', { defaultValue: 'A price book is a named, dated set of catalog prices. The active one is the latest whose date has arrived.' })}
    >
      <DataTable id="price-books-table" data={books} columns={columns} pagination pageSize={10} />
      <SettingsRow>
        <CreateButton
          id="price-book-new-from-csv"
          onClick={() => setImportOpen(true)}
          label={t('priceBooks.actions.newFromCsv', { defaultValue: 'New price book from CSV' })}
        />
      </SettingsRow>
      {/* Reload on close too: the upload creates the draft, so a dialog closed before Apply leaves one to list. */}
      <PriceBookImportDialog isOpen={importOpen} savedJobId={savedJobId} marketplaceSubscriptionsEnabled={marketplaceSubscriptionsEnabled} onClose={() => { setImportOpen(false); setSavedJobId(null); void load(); }} onApplied={() => void load()} />

      <ConfirmationDialog
        id="price-book-confirm-dialog"
        isOpen={confirm !== null}
        onClose={() => setConfirm(null)}
        onConfirm={runConfirmed}
        title={confirm?.kind === 'withdraw' ? t('priceBooks.confirm.withdrawTitle', { defaultValue: 'Withdraw price book' }) : t('priceBooks.confirm.discardTitle', { defaultValue: 'Discard draft' })}
        message={confirm?.kind === 'withdraw'
          ? t('priceBooks.confirm.withdrawMessage', { defaultValue: 'Withdraw "{{name}}"? Its prices have not taken effect yet and will be removed.', name: confirm?.book.name })
          : t('priceBooks.confirm.discardMessage', { defaultValue: 'Discard the draft "{{name}}"?', name: confirm?.book.name })}
        confirmLabel={confirm?.kind === 'withdraw' ? t('priceBooks.actions.withdraw', { defaultValue: 'Withdraw' }) : t('priceBooks.actions.discard', { defaultValue: 'Discard' })}
      />

      <Dialog
        id="price-book-reactivate-dialog"
        isOpen={reactivate !== null}
        onClose={closeReactivate}
        title={t('priceBooks.reactivate.title', { defaultValue: 'Make price book active again' })}
        footer={
          <FormActions
            id="price-book-reactivate-actions"
            mode="create"
            form="price-book-reactivate-form"
            cancelId="price-book-reactivate-cancel"
            saveId="price-book-reactivate-confirm"
            onCancel={closeReactivate}
            isSaving={reactivating}
          />
        }
      >
        {reactivate && (
          <Form id="price-book-reactivate-form" onSubmit={confirmReactivate}>
            <p className="text-sm text-muted-foreground">{t('priceBooks.reactivate.help', { defaultValue: 'This creates a new price book with the rates of "{{name}}". The original is not changed.', name: reactivate.book.name })}</p>
            <FormField
              label={t('priceBooks.reactivate.name', { defaultValue: 'New price book name' })}
              required
              error={reactivate.name.trim() ? null : t('common:form.missing.enterName')}
            >
              <Input id="price-book-reactivate-name" value={reactivate.name} onChange={(event) => setReactivate({ ...reactivate, name: event.target.value })} />
            </FormField>
            <FormField
              label={t('priceBooks.reactivate.date', { defaultValue: 'Effective date' })}
              error={previewReady ? null : reactivatePending
                ? t('priceBooks.reactivate.previewPending', { defaultValue: 'Updating impact preview…' })
                : reactivate.preview?.conflicts?.map((conflict) => conflict.message).join(' ')
                  || t('priceBooks.reactivate.previewFailed', { defaultValue: 'Impact preview is unavailable. Change the date to try again.' })}
            >
              <DatePicker id="price-book-reactivate-date" value={reactivate.date} onChange={(date) => void refreshReactivatePreview(date)} minDate={new Date()} />
            </FormField>
            {reactivatePending && <p id="price-book-reactivate-preview-pending" className="text-sm text-muted-foreground">{t('priceBooks.reactivate.previewPending', { defaultValue: 'Updating impact preview…' })}</p>}
            {!reactivatePending && !reactivate.preview && <p id="price-book-reactivate-preview-failed" className="text-sm text-destructive">{t('priceBooks.reactivate.previewFailed', { defaultValue: 'Impact preview is unavailable. Change the date to try again.' })}</p>}
            {reactivate.preview && reactivatePreviewKey === `${reactivate.book.price_book_id}|${iso(reactivate.date)}` && (
              <div id="price-book-reactivate-impact" className="space-y-block text-sm">
                {(reactivate.preview.conflicts?.length ?? 0) > 0 && (
                  <Alert id="price-book-reactivate-conflicts" variant="destructive">
                    <AlertDescription>
                      <ul className="list-disc pl-4">{reactivate.preview.conflicts.map((conflict) => <li key={conflict.code}>{conflict.message}</li>)}</ul>
                    </AlertDescription>
                  </Alert>
                )}
                <section id="price-book-reactivate-items" className="space-y-fact">
                  <h3 className="font-medium">{t('priceBooks.reactivate.items.title', { defaultValue: 'Restored rates by item and currency' })}</h3>
                  {(reactivate.preview.items?.length ?? 0) > 0
                    ? <DataTable id="price-book-reactivate-items-table" data={reactivate.preview.items} columns={reactivationItemColumns} pagination pageSize={10} />
                    : <p className="text-muted-foreground">{t('priceBooks.reactivate.items.empty', { defaultValue: 'This price book restores no rates.' })}</p>}
                </section>
                {(['willChange', 'custom', 'unreviewed', 'excluded'] as const).map((key) => (
                  <section key={key} id={`price-book-reactivate-${key}`} className="space-y-fact">
                    <h3 className="font-medium">{t(`priceBooks.reactivate.sections.${key}`, { defaultValue: { willChange: 'Will change', custom: 'Keep custom price', unreviewed: 'Not yet reviewed', excluded: 'Excluded' }[key] })} ({reactivate.preview!.impact[key].length})</h3>
                    {reactivate.preview!.impact[key].length > 0 && <DataTable id={`price-book-reactivate-${key}-table`} data={reactivate.preview!.impact[key]} columns={reactivationImpactColumns} pagination pageSize={5} />}
                  </section>
                ))}
                {Object.entries(reactivate.preview.impact.totalMonthlyDeltaByCurrency).map(([currency, delta]) => (
                  <p key={currency}>{t('priceBooks.reactivate.monthlyImpact', { defaultValue: 'Monthly impact ({{currency}}): {{amount}}', currency, amount: format.moneySigned(delta, currency) })}</p>
                ))}
              </div>
            )}
          </Form>
        )}
      </Dialog>
    </SettingsSection>
  );
}
