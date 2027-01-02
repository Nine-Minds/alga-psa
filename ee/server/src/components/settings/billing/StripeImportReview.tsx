'use client';

/**
 * One row per Stripe customer. Stripe is read once per customer; choosing is
 * local, through the same classifier the server runs again at import.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Upload } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { SettingsRow } from '@alga-psa/ui/components/SettingsSection';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import type { ColumnDefinition } from '@alga-psa/types';
import {
  executeStripeImportAction,
  getStripeImportReviewAction,
  readStripeImportCustomersAction,
} from '@ee/lib/actions/stripe-import-actions';
import {
  classifyImport, rowFingerprint,
  type AlgaState, type MatchOutcome, type MethodPlan, type RowPlan, type RowTarget, type StripeCustomerSnapshot,
} from '@ee/lib/payments/stripeImportClassifier';
import type { BillingEmailGaps, ImportRowResult } from '@ee/lib/payments/StripeCustomerImportService';
import { StripeImportChoice } from './StripeImportChoice';
import {
  CUSTOMER_ID_PATTERN, STATUS_FILTERS, fillFromFile, filterOf, importOutcome, indexBillingEmailGaps, initialChoice,
  initialOrder, missingBillingEmail, rowStatus, stubCustomer,
  type ImportOutcome, type ReadState, type RowStatus, type StatusFilter,
} from './stripeImportReviewModel';

/** Customers per request: small enough that progress moves, large enough to use the server's fan-out. */
export const READ_BATCH = 10;

const CSV_PLACEHOLDER = 'client,billing_profile,customer_id\nAcme Corp,Default,cus_ABC123';

interface Row {
  id: string;
  customer: StripeCustomerSnapshot;
  choice: RowTarget;
  plan: RowPlan;
  status: RowStatus;
  read: ReadState | undefined;
  linked: { clientId: string; billingProfileId: string } | null;
}

interface Listing {
  order: string[];
  customers: Record<string, StripeCustomerSnapshot>;
  matches: Record<string, MatchOutcome>;
  truncated: boolean;
  listed: number;
}

const nameOf = (customer: StripeCustomerSnapshot) =>
  customer.name || customer.email || (CUSTOMER_ID_PATTERN.test(customer.id) ? customer.id : '—');

const StripeImportReview: React.FC = () => {
  const { t } = useTranslation('msp/billing-settings');
  const [listing, setListing] = useState<Listing | null>(null);
  const [alga, setAlga] = useState<AlgaState | null>(null);
  const [emailGaps, setEmailGaps] = useState<BillingEmailGaps>({ billingProfileIds: [], clientIds: [] });
  const [listError, setListError] = useState<string | null>(null);
  const [reads, setReads] = useState<Record<string, ReadState>>({});
  const [choices, setChoices] = useState<Record<string, RowTarget>>({});
  const [notes, setNotes] = useState<Record<string, string[]>>({});
  const [attested, setAttested] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<Record<string, ImportRowResult>>({});
  const [report, setReport] = useState<Array<{ id: string; result?: ImportRowResult }> | null>(null);
  const [filter, setFilter] = useState<{ status: StatusFilter; ids: Set<string> } | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [importing, setImporting] = useState(false);
  const [csv, setCsv] = useState('');
  // Bumped by Start over and unmount so a superseded load stops writing.
  const generation = useRef(0);

  const readBatch = useCallback(async (ids: string[], run = generation.current) => {
    const mark = (next: Record<string, ReadState>) => {
      if (run === generation.current) setReads((previous) => ({ ...previous, ...next }));
    };
    const failAll = (error: string) => mark(Object.fromEntries(ids.map((id) => [id, { state: 'failed', error }])));
    mark(Object.fromEntries(ids.map((id) => [id, { state: 'reading' }])));
    try {
      const res = await readStripeImportCustomersAction({ customerIds: ids });
      if (!res.success || !res.data) { failAll(res.error ?? ''); return; }
      mark(Object.fromEntries(res.data.customers.map((read): [string, ReadState] => [read.customerId,
        read.error ? { state: 'failed', error: read.error } : { state: 'done', snapshot: read.snapshot }])));
    } catch (error) {
      failAll(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const readAll = useCallback(async (ids: string[]) => {
    const run = generation.current;
    setReads((previous) => ({ ...previous, ...Object.fromEntries(ids.map((id) => [id, { state: 'reading' as const }])) }));
    for (let start = 0; start < ids.length && run === generation.current; start += READ_BATCH) {
      await readBatch(ids.slice(start, start + READ_BATCH), run);
    }
  }, [readBatch]);

  const load = useCallback(async () => {
    const run = ++generation.current;
    setListing(null); setListError(null); setReads({}); setChoices({}); setNotes({}); setAttested(new Set());
    setResults({}); setReport(null); setFilter(null); setPage(1); setCsv('');
    try {
      const res = await getStripeImportReviewAction();
      if (run !== generation.current) return;
      if (!res.success || !res.data) { setListError(res.error ?? ''); return; }
      const { customers, matches, truncated, alga: state, billingEmailGaps } = res.data;
      const order = initialOrder(customers, matches, state);
      setAlga(state);
      setEmailGaps(billingEmailGaps);
      setListing({ order, matches, truncated, listed: customers.length, customers: Object.fromEntries(customers.map((c) => [c.id, c])) });
      setChoices(Object.fromEntries(order.map((id) => [id, initialChoice(matches[id])])));
      await readAll(order);
    } catch (error) {
      if (run === generation.current) setListError(error instanceof Error ? error.message : String(error));
    }
  }, [readAll]);

  useEffect(() => {
    void load();
    return () => { generation.current += 1; };
  }, [load]);

  const rows = useMemo<Row[]>(() => {
    if (!listing || !alga) return [];
    const linked = new Map(alga.mappings.map((mapping) => [mapping.customerId, mapping]));
    const customers = listing.order.map((id) => {
      const read = reads[id];
      return (read?.state === 'done' && read.snapshot) || listing.customers[id] || stubCustomer(id);
    });
    const plan = classifyImport({
      rows: listing.order.map((id) => ({
        rowId: id, customerId: id, target: choices[id] ?? { kind: 'unset' }, pending: reads[id]?.state !== 'done',
      })),
      // A customer Stripe says it does not have must not be judged from a stale listing.
      customers: customers.filter((customer) => {
        const read = reads[customer.id];
        return read?.state === 'done' ? !!read.snapshot : !!listing.customers[customer.id];
      }),
      alga,
    }).rows;
    return listing.order.map((id, index) => ({
      id, customer: customers[index], choice: choices[id] ?? { kind: 'unset' }, plan: plan[index], read: reads[id],
      linked: linked.get(id) ?? null, status: rowStatus(plan[index], reads[id], linked.has(id)),
    }));
  }, [listing, alga, reads, choices]);

  const gapIndex = useMemo(() => indexBillingEmailGaps(emailGaps, alga?.profiles ?? []), [emailGaps, alga]);
  const byId = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const names = (ids: string[] | undefined) => (ids ?? []).map((id) => {
    const row = byId.get(id);
    return row ? nameOf(row.customer) : id;
  });
  const knownClients = useMemo(
    () => (alga?.clients ?? []).map((client) => ({ client_id: client.clientId, client_name: client.clientName, is_inactive: client.isInactive })),
    [alga],
  );
  const chosenProfiles = useMemo(() => new Map(rows.flatMap((row) =>
    row.choice.kind === 'profile' ? [[row.choice.billingProfileId, nameOf(row.customer)] as [string, string]] : [])), [rows]);

  const choose = (id: string, choice: RowTarget) => {
    setChoices((previous) => ({ ...previous, [id]: choice }));
    // An authorization was confirmed for one destination; it does not follow the row elsewhere.
    setAttested((previous) => { const next = new Set(previous); next.delete(id); return next; });
    setResults((previous) => { const next = { ...previous }; delete next[id]; return next; });
  };

  const attest = (id: string, on: boolean) => setAttested((previous) => {
    const next = new Set(previous);
    if (on) next.add(id); else next.delete(id);
    return next;
  });

  const canEnroll = (row: Row) => row.plan.enrollable && row.read?.state === 'done' && (row.status === 'ready' || row.status === 'linked');
  const sendable = rows.filter((row) => (row.status === 'ready' && row.plan.action === 'adopt') || (attested.has(row.id) && canEnroll(row)));
  const reading = rows.filter((row) => row.read?.state === 'reading').length;
  const needsChoice = rows.filter((row) => row.status === 'needs-choice').length;
  const blockedReason = importing ? t('payment.import.disabled.importing', { defaultValue: 'Importing…' })
    : reading > 0 ? t('payment.import.disabled.reading', { defaultValue: 'Payment methods are still being read from Stripe.' })
    : sendable.length > 0 ? null
    : needsChoice > 0 ? t('payment.import.disabled.needsChoice', { defaultValue: 'No row is ready. {{count}} rows still need a choice.', count: needsChoice })
    : t('payment.import.disabled.nothing', { defaultValue: 'There is nothing to import.' });

  const handleImport = async () => {
    const sent = sendable;
    const run = generation.current;
    setImporting(true);
    let imported = false;
    try {
      const res = await executeStripeImportAction({ rows: sent.map((row) => ({
        rowId: row.id, customerId: row.id, target: row.choice, digest: rowFingerprint(row.plan), attested: attested.has(row.id) && canEnroll(row),
      })) });
      if (run !== generation.current) return;
      if (!res.success || !res.data) { toast.error(res.error || t('payment.import.errors.execute', { defaultValue: 'Import failed' })); return; }
      const outcome = new Map(res.data.results.map((result) => [result.rowId, result]));
      // New clients that now exist: rows still asking to create them point at them instead.
      const created = new Map(res.data.results.flatMap((result) =>
        result.createdClient ? [[result.createdClient.name.trim().toLowerCase(), result.createdClient.clientId] as [string, string]] : []));
      setChoices((previous) => {
        const next = { ...previous };
        for (const [id, choice] of Object.entries(previous)) {
          const result = outcome.get(id);
          if (result && (result.status === 'imported' || result.status === 'unchanged')) next[id] = { kind: 'skip' };
          else if (result?.clientId && result.billingProfileId && (result.createdClient || result.createdProfile)) {
            next[id] = { kind: 'profile', clientId: result.clientId, billingProfileId: result.billingProfileId };
          } else if (choice.kind === 'new-client' && created.has(choice.name.trim().toLowerCase())) {
            const clientId = created.get(choice.name.trim().toLowerCase())!;
            next[id] = choice.profileName.trim() ? { kind: 'new-profile', clientId, profileName: choice.profileName } : { kind: 'unset', clientId };
          }
        }
        return next;
      });
      setAlga(res.data.alga);
      if (res.data.billingEmailGaps) setEmailGaps(res.data.billingEmailGaps);
      setResults(Object.fromEntries(outcome));
      setReport(rows.filter((row) => outcome.has(row.id) || (!row.linked && row.status !== 'linked'))
        .map((row) => ({ id: row.id, result: outcome.get(row.id) })));
      setAttested((previous) => new Set([...previous].filter((id) => !outcome.has(id))));
      const summary = importOutcome(res.data.results);
      if (summary.kind === 'succeeded') toast.success(t('payment.import.done', { defaultValue: 'Import finished' }));
      else if (summary.kind === 'partial') toast(outcomeText(summary), { icon: '⚠️' });
      else toast.error(outcomeText(summary));
      imported = true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('payment.import.errors.execute', { defaultValue: 'Import failed' }));
    } finally {
      setImporting(false);
    }
    // Importing stamps Stripe, so what was read for these customers is out of date. The list stays usable meanwhile.
    if (imported) await readAll(sent.map((row) => row.id));
  };

  const handleFill = async () => {
    if (!alga || !listing) return;
    const fill = fillFromFile(csv, alga);
    if (fill.ids.length === 0) { toast.error(t('payment.import.errors.noRows', { defaultValue: 'Add at least one row' })); return; }
    const added = fill.ids.filter((id) => !listing.order.includes(id));
    setListing({ ...listing, order: [...added, ...listing.order] });
    // An existing link cannot be moved, so an unresolved line leaves a linked row as it is.
    const linked = new Set(alga.mappings.map((mapping) => mapping.customerId));
    setChoices((previous) => ({ ...previous, ...Object.fromEntries(Object.entries(fill.choices)
      .map(([id, choice]) => [id, linked.has(id) && choice.kind === 'unset' ? { kind: 'skip' } as const : choice])) }));
    setNotes(fill.notes);
    setAttested((previous) => new Set([...previous].filter((id) => !fill.choices[id])));
    setFilter(null); setPage(1);
    if (added.length) await readAll(added);
  };

  if (listError !== null) {
    return (
      <Alert variant="destructive">
        <AlertDescription>
          <div>{listError || t('payment.import.errors.list', { defaultValue: 'Stripe customers could not be listed' })}</div>
          <Button id="stripe-import-retry-list" variant="outline" size="sm" onClick={() => void load()}>
            {t('payment.import.retry', { defaultValue: 'Retry' })}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (!listing || !alga) return <p className="text-sm">{t('payment.import.listing', { defaultValue: 'Listing Stripe customers…' })}</p>;

  const statusLabel = (status: RowStatus | StatusFilter) => ({
    'needs-choice': t('payment.import.status.needsChoice', { defaultValue: 'Needs a choice' }),
    ready: t('payment.import.status.ready', { defaultValue: 'Ready' }),
    blocked: t('payment.import.status.blocked', { defaultValue: "Can't import" }),
    linked: t('payment.import.status.linked', { defaultValue: 'Already linked' }),
    'not-importing': t('payment.import.status.notImporting', { defaultValue: 'Not importing' }),
    reading: t('payment.import.status.reading', { defaultValue: 'Reading from Stripe…' }),
    'read-failed': t('payment.import.status.readFailed', { defaultValue: "Can't import" }),
  })[status];
  const reasonLabel = (reason: string) => t(`payment.import.reasons.${reason}`, { defaultValue: reason });

  const methodLine = (method: MethodPlan) => (
    <div key={method.externalPaymentMethodId} className="text-xs">
      {method.type === 'us_bank_account' ? (method.bankName ?? t('payment.import.bankAccount', { defaultValue: 'US bank account' })) : (method.brand ?? method.type)}{' '}
      {method.last4 ? `•••• ${method.last4}` : ''} &middot; {t(`payment.import.methodActions.${method.action}`, { defaultValue: method.action })}
      {method.reason ? ` (${t(`payment.import.methodReasons.${method.reason}`, { defaultValue: method.reason })})` : ''}
      {method.usdRequiredForAutopay && (method.action === 'import' || method.action === 'already-imported') &&
        <span>{' '}{t('payment.import.bankUsdOnly', { defaultValue: 'USD billing is required for default selection and auto-pay.' })}</span>}
      {method.setAsDefault ? ` · ${t('payment.import.default', { defaultValue: 'default' })}` : ''}
      {method.scaRisk && (method.action === 'import' || method.action === 'already-imported') && (
        <span className="text-[rgb(var(--badge-warning-text))]">
          {' '}
          {t('payment.import.scaRisk', { defaultValue: 'SCA risk: no proof it was saved for off-session use' })}
        </span>
      )}
    </div>
  );

  /** Before a destination is chosen there is no verdict per method, only what Stripe holds. */
  const savedMethods = (row: Row) => {
    if (row.plan.methods.length) return row.plan.methods.map(methodLine);
    if (row.customer.paymentMethods.length === 0) return <span className="text-xs">&mdash;</span>;
    return row.customer.paymentMethods.map((method) => (
      <div key={method.id} className="text-xs">
        {method.card?.brand ?? method.bank?.name ?? method.type} {method.card?.last4 ?? method.bank?.last4
          ? `•••• ${method.card?.last4 ?? method.bank?.last4}` : ''}
      </div>
    ));
  };

  const matchNote = (row: Row) => {
    const outcome = listing.matches[row.id];
    if (outcome?.kind === 'candidates') return t(`payment.import.candidates.${outcome.reason}`, { defaultValue: outcome.reason });
    if (outcome?.kind === 'none') return t('payment.import.candidates.none', { defaultValue: 'No matching client' });
    return null;
  };

  const resultText = (result: ImportRowResult) => [
    t(`payment.import.resultStatus.${result.status}`, { defaultValue: result.status }),
    result.reason ? reasonLabel(result.reason) : null,
    result.methodsImported > 0 ? t('payment.import.methodsImported', { defaultValue: '{{count}} payment methods imported', count: result.methodsImported }) : null,
    result.enrollment !== 'not-requested' ? t(`payment.import.enrollment.${result.enrollment}`, { defaultValue: result.enrollment }) : null,
    result.createdClient ? t('payment.import.createdClient', { defaultValue: 'Created client {{name}}', name: result.createdClient.name }) : null,
    result.createdProfile ? t('payment.import.createdProfile', { defaultValue: 'Created billing profile {{name}}', name: result.createdProfile.name }) : null,
    result.bankMethodsRequireUsd ? t('payment.import.bankUsdOnly', { defaultValue: 'USD billing is required for default selection and auto-pay.' }) : null,
    result.error ?? null,
  ].filter(Boolean).join(' · ');

  const outcomeText = ({ kind, succeeded, failed }: ImportOutcome) => kind === 'none'
    ? t('payment.import.noneImported', { defaultValue: 'Import failed. No customers were imported. Failed: {{failed}}.', failed })
    : t('payment.import.doneWithFailures', { defaultValue: 'Import finished with failures. Succeeded: {{succeeded}}. Failed: {{failed}}.', succeeded, failed });

  const reportOutcome = importOutcome(report?.flatMap(({ result }) => result ?? []) ?? []);

  const columns: ColumnDefinition<Row>[] = [
    {
      title: t('payment.import.table.customer', { defaultValue: 'Stripe customer' }), dataIndex: 'id', kind: 'name', id: 'customer', sortable: false,
      render: (_value, row) => (
        <div className="whitespace-normal [overflow-wrap:anywhere]">
          <div className="font-medium">{nameOf(row.customer)}</div>
          {row.customer.name && row.customer.email && <div className="text-xs">{row.customer.email}</div>}
          {CUSTOMER_ID_PATTERN.test(row.id) && <div className="text-xs text-[rgb(var(--color-text-500))]">{row.id}</div>}
          {notes[row.id]?.map((line, index) => (
            <div key={index} className="text-xs text-[rgb(var(--badge-warning-text))]">
              {t('payment.import.fromFile', { defaultValue: 'From your file: {{line}}', line })}
            </div>
          ))}
        </div>
      ),
    },
    {
      title: t('payment.import.table.importTo', { defaultValue: 'Import to' }), dataIndex: 'id', kind: 'control', id: 'choice', sortable: false,
      render: (_value, row) => (
        <StripeImportChoice
          customer={row.customer} choice={row.choice} plan={row.plan} outcome={listing.matches[row.id]} linked={row.linked}
          alga={alga} knownClients={knownClients} chosenProfiles={chosenProfiles} sharedWith={names(row.plan.sharedWith)}
          disabled={importing} onChange={(choice) => choose(row.id, choice)}
        />
      ),
    },
    {
      title: t('payment.import.table.methods', { defaultValue: 'Saved payment methods' }), dataIndex: 'id', kind: 'longText', id: 'methods', sortable: false,
      render: (_value, row) => {
        if (row.read?.state === 'reading') return <span className="text-xs">{statusLabel('reading')}</span>;
        if (row.read?.state === 'failed') {
          return (
            <div className="text-xs space-y-help whitespace-normal">
              <div>{row.read.error || t('payment.import.errors.read', { defaultValue: 'This customer could not be read from Stripe' })}</div>
              <Button id={`stripe-import-retry-${row.id}`} variant="outline" size="sm" onClick={() => void readBatch([row.id])}>
                {t('payment.import.retry', { defaultValue: 'Retry' })}
              </Button>
            </div>
          );
        }
        return <div className="whitespace-normal">{savedMethods(row)}</div>;
      },
    },
    {
      title: t('payment.import.table.status', { defaultValue: 'Status' }), dataIndex: 'id', kind: 'status', id: 'status', sortable: false,
      render: (_value, row) => (
        <div id={`stripe-import-status-${row.id}`} className="whitespace-normal">
          <div className="font-medium">{statusLabel(row.status)}</div>
          {row.plan.reason && row.status !== 'reading' && row.status !== 'read-failed' && (
            <div className="text-xs">
              {reasonLabel(row.plan.reason)}
              {!!row.plan.conflictsWith?.length && (
                <div>
                  {row.plan.reason === 'shared-client-email-invalid'
                    ? t('payment.import.fixOn', { defaultValue: 'Fix it on: {{names}}', names: names(row.plan.conflictsWith).join(', ') })
                    : t('payment.import.alsoOn', { defaultValue: 'Also on: {{names}}', names: names(row.plan.conflictsWith).join(', ') })}
                </div>
              )}
            </div>
          )}
          {row.status === 'needs-choice' && !row.plan.reason && matchNote(row) && <div className="text-xs">{matchNote(row)}</div>}
          {missingBillingEmail(row.plan, gapIndex) && (
            <div className="text-xs text-[rgb(var(--badge-warning-text))]">
              {t('payment.import.warnings.no-billing-email', { defaultValue: 'No billing email found. Payment links will fail until you add one.' })}
            </div>
          )}
          {row.read?.state === 'done' && row.plan.warnings.map((warning) => (
            <div key={warning} className="text-xs text-[rgb(var(--badge-warning-text))]">{t(`payment.import.warnings.${warning}`, { defaultValue: warning })}</div>
          ))}
          {results[row.id] && <div className="text-xs">{resultText(results[row.id])}</div>}
        </div>
      ),
    },
    {
      title: t('payment.import.table.enroll', { defaultValue: 'Auto-pay' }), dataIndex: 'id', kind: 'longText', id: 'autopay', sortable: false,
      render: (_value, row) => {
        if (canEnroll(row)) {
          return (
            <div className="whitespace-normal">
              <Checkbox
                id={`stripe-import-enroll-${row.id}`}
                checked={attested.has(row.id)}
                disabled={importing}
                onChange={(e) => attest(row.id, e.target.checked)}
                label={t('payment.import.methodAttest', { defaultValue: 'The client has authorized recurring payments with this payment method' })}
              />
            </div>
          );
        }
        return row.plan.alreadyEnrolled
          ? <span className="text-xs">{t('payment.import.alreadyEnrolled', { defaultValue: 'Already enrolled' })}</span>
          : <span className="text-xs">&mdash;</span>;
      },
    },
  ];

  const visible = filter ? rows.filter((row) => filter.ids.has(row.id)) : rows;
  const showFilter = (status: StatusFilter | null) => {
    // Membership is fixed when picked, so a row does not vanish while it is being edited.
    setFilter(status ? { status, ids: new Set(rows.filter((row) => filterOf(row.status) === status).map((row) => row.id)) } : null);
    setPage(1);
  };
  const filterButton = (status: StatusFilter | null, label: string, count: number) => (
    <Button key={status ?? 'all'} id={`stripe-import-filter-${status ?? 'all'}`} size="sm"
      variant={(filter?.status ?? null) === status ? 'default' : 'outline'} aria-pressed={(filter?.status ?? null) === status}
      onClick={() => showFilter(status)}>
      {label} ({count})
    </Button>
  );

  return (
    <div className="space-y-field">
      {listing.truncated && (
        <Alert>
          <AlertDescription>
            {t('payment.import.truncated', { defaultValue: 'Only the first {{count}} Stripe customers are listed. To import the others, add them with a file.', count: listing.listed })}
          </AlertDescription>
        </Alert>
      )}
      {reading > 0 && (
        <p id="stripe-import-progress" role="status" className="text-sm">
          {t('payment.import.progress', { defaultValue: 'Reading {{done}} of {{total}} customers', done: rows.length - reading, total: rows.length })}
        </p>
      )}
      <SettingsRow>
        {filterButton(null, t('payment.import.status.all', { defaultValue: 'All' }), rows.length)}
        {STATUS_FILTERS.map((status) => filterButton(status, statusLabel(status), rows.filter((row) => filterOf(row.status) === status).length))}
      </SettingsRow>
      <div id="stripe-import-table">
        <DataTable<Row>
          id="stripe-import-review"
          data={visible}
          columns={columns}
          pagination
          currentPage={page}
          onPageChange={setPage}
          pageSize={pageSize}
          onItemsPerPageChange={(size) => { setPageSize(size); setPage(1); }}
        />
      </div>

      <SettingsRow>
        <Button id="stripe-import-execute" onClick={() => void handleImport()} disabled={!!blockedReason}>
          {t('payment.import.execute', { defaultValue: 'Import' })}
        </Button>
        <Button id="stripe-import-reset" variant="outline" onClick={() => void load()} disabled={importing}>
          {t('payment.import.reset', { defaultValue: 'Start over' })}
        </Button>
        <span id="stripe-import-execute-note" className="text-sm text-[rgb(var(--color-text-600))]">
          {blockedReason ?? t('payment.import.readyCount', { defaultValue: '{{count}} rows will be imported', count: sendable.length })}
        </span>
      </SettingsRow>

      {report && (
        <Alert variant={reportOutcome.kind === 'partial' ? 'warning' : reportOutcome.kind === 'none' ? 'destructive' : undefined}>
          {reportOutcome.kind !== 'succeeded' && <AlertTitle id="stripe-import-summary">{outcomeText(reportOutcome)}</AlertTitle>}
          <AlertDescription>
            <div id="stripe-import-results" className="space-y-fact max-h-80 overflow-y-auto">
              {report.map(({ id, result }) => {
                const row = byId.get(id);
                const who = result?.customerName ?? (row ? nameOf(row.customer) : id);
                return (
                  <div key={id} className="text-sm">
                    <span className="font-medium">{who}</span>
                    {result?.clientName ? ` → ${result.clientName}${result.profileName ? ` / ${result.profileName}` : ''}` : ''}
                    {': '}
                    {result ? resultText(result) : t('payment.import.resultStatus.skipped', { defaultValue: 'Not imported' })}
                  </div>
                );
              })}
            </div>
          </AlertDescription>
        </Alert>
      )}

      <div className="space-y-field">
        <TextArea
          id="stripe-import-csv"
          label={t('payment.import.csv.label', { defaultValue: 'Or fill in choices from a file (client, billing profile, Stripe customer id)' })}
          value={csv}
          placeholder={CSV_PLACEHOLDER}
          onChange={(e) => setCsv(e.target.value)}
          rows={4}
        />
        <SettingsRow>
          <label className="inline-flex min-h-control items-center gap-toolbar text-sm cursor-pointer">
            <Upload className="h-4 w-4" />
            <span>{t('payment.import.csv.upload', { defaultValue: 'Upload CSV' })}</span>
            <input id="stripe-import-file" type="file" accept=".csv,text/csv" className="hidden"
              onChange={(e) => { const file = e.target.files?.[0]; if (file) void file.text().then(setCsv); }} />
          </label>
          <Button id="stripe-import-fill" variant="outline" onClick={() => void handleFill()} disabled={importing || !csv.trim()}>
            {t('payment.import.csv.fill', { defaultValue: 'Fill in from file' })}
          </Button>
        </SettingsRow>
      </div>
    </div>
  );
};

export default StripeImportReview;
