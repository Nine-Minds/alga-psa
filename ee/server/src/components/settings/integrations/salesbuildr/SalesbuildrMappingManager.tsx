'use client';

import { FormField } from '@alga-psa/ui/components/FormField';
import { Form } from '@alga-psa/ui/components/Form';
import React, { useEffect, useRef, useState } from 'react';
import type { ColumnDefinition } from '@alga-psa/types';
import type { RecordDecision, RecordFilter, SalesbuildrRecordRow } from '@alga-psa/ee-salesbuildr/lib/admin';
import type { SalesbuildrEntity } from '@alga-psa/ee-salesbuildr/lib/contracts';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { CustomTabs } from '@alga-psa/ui/components/CustomTabs';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useAddressView } from '@alga-psa/ui/hooks/useAddressView';
import { useListController, type ListRows } from '@alga-psa/ui/hooks/useListController';
import { SettingsList, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  confirmSalesbuildrMatches,
  decideSalesbuildrRecord,
  listSalesbuildrRecords,
  searchSalesbuildrRecords,
  type SalesbuildrStatus,
} from '../../../../lib/actions/integrations/salesbuildrActions';
import { SalesbuildrOpportunityConflictDialog } from './SalesbuildrOpportunityConflictDialog';

const ENTITIES = ['client', 'contact', 'service'] as const satisfies readonly SalesbuildrEntity[];
const FILTERS: RecordFilter[] = ['all', 'review', 'pending', 'linked', 'attention', 'excluded'];
const PAGE_SIZE = 25;

const STATUS_VARIANT: Record<SalesbuildrRecordRow['status'], BadgeVariant> = {
  proposed: 'warning', create: 'secondary', confirmed: 'secondary', excluded: 'outline', synced: 'success', error: 'error', inactive: 'outline', conflict: 'warning',
};

interface Props {
  counts: SalesbuildrStatus['counts'];
  showOpportunities: boolean;
  /** Changes when a run finishes, so the open page is read again. */
  refreshKey: string;
  describeError: (result: { error: string; detail?: string }) => string;
  formatTime: (value: string) => string;
  onChanged: () => Promise<void>;
  /** A decision that starts a run at once; the page then follows it. */
  onRunRequested: () => Promise<void>;
}

export function SalesbuildrMappingManager({ counts, showOpportunities, ...props }: Props): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const entities: readonly ['client', ...SalesbuildrEntity[]] = showOpportunities ? [...ENTITIES, 'opportunity'] : ENTITIES;
  const [entity, setEntity] = useAddressView<SalesbuildrEntity>('salesbuildr.view', entities);
  const tabs = entities.map((id) => ({
    id,
    label: (
      <span className="flex items-center gap-2">
        {t(`integrations.salesbuildr.phases.${id}`)}
        {(counts?.[id].review ?? 0) > 0 && <Badge variant="warning" size="sm">{counts![id].review}</Badge>}
      </span>
    ),
    // Only the open tab queries; each tab starts from its own filters.
    content: id === entity ? <RecordsTable key={id} entity={id} counts={counts?.[id] ?? null} {...props} /> : null,
  }));
  return (
    <SettingsSection
      id="salesbuildr-mapping-card"
      wide
      title={t('integrations.salesbuildr.records.title')}
      description={t('integrations.salesbuildr.records.description')}
    >
      <CustomTabs idPrefix="salesbuildr-mapping" tabs={tabs} value={entity} onTabChange={(value) => setEntity(value as SalesbuildrEntity)} />
    </SettingsSection>
  );
}

function RecordsTable({ entity, counts, refreshKey, describeError, formatTime, onChanged, onRunRequested }: Omit<Props, 'counts' | 'showOpportunities'> & {
  entity: SalesbuildrEntity;
  counts: NonNullable<SalesbuildrStatus['counts']>[SalesbuildrEntity] | null;
}): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const { t: tOpportunity } = useTranslation('msp/opportunities');
  const [error, setError] = useState<string | null>(null);
  // Apart from `error`, which belongs to a decision: a list that loads again must not hide that one.
  const [loadError, setLoadError] = useState<string | null>(null);
  const loaded = useRef<ListRows<SalesbuildrRecordRow>>({ rows: [], total: 0 });
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [relink, setRelink] = useState<SalesbuildrRecordRow | null>(null);
  const [review, setReview] = useState<SalesbuildrRecordRow | null>(null);

  const list = useListController({
    id: `salesbuildr-${entity}`,
    search: { placeholder: t('integrations.salesbuildr.records.search') },
    filters: [
      selectFilter({
        key: 'status',
        name: t('integrations.salesbuildr.records.columns.status'),
        options: FILTERS.map((value) => ({ value, label: t(`integrations.salesbuildr.records.filters.${value}`) })),
        all: 'all',
      }),
    ],
    pageSize: PAGE_SIZE,
    address: { prefix: `salesbuildr.${entity}.` },
    fetch: async ({ search, values, page, pageSize }, { signal }) => {
      try {
        const result = await listSalesbuildrRecords({ entity, filter: values.status, search, page, pageSize });
        if (result.success !== false) {
          if (!signal.aborted) {
            loaded.current = result.data;
            setLoadError(null);
          }
          return result.data;
        }
        if (!signal.aborted) setLoadError(describeError(result));
      } catch {
        if (!signal.aborted) setLoadError(t('integrations.salesbuildr.errors.internal'));
      }
      // A failed load leaves the rows on the screen.
      return loaded.current;
    },
  });

  const { refresh: reload } = list;
  const shownKey = useRef(refreshKey);
  useEffect(() => {
    if (shownKey.current === refreshKey) return;
    shownKey.current = refreshKey;
    reload();
  }, [refreshKey, reload]);

  const refresh = async () => {
    reload();
    await onChanged();
  };

  async function decide(row: SalesbuildrRecordRow, decision: RecordDecision) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await decideSalesbuildrRecord({ entity, algaId: row.algaId, decision });
      if (result.success === false) setError(describeError(result));
      else {
        setMessage(t('integrations.salesbuildr.records.saved'));
        setRelink(null);
        await refresh();
      }
    } catch {
      setError(t('integrations.salesbuildr.errors.internal'));
    } finally {
      setBusy(false);
    }
  }

  async function confirmAll() {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      let confirmed = 0;
      for (let remaining = true; remaining;) {
        const result = await confirmSalesbuildrMatches({ entity });
        if (result.success === false) {
          setError(describeError(result));
          break;
        }
        confirmed += result.data.confirmed;
        remaining = result.data.remaining;
      }
      setMessage(t('integrations.salesbuildr.records.confirmedCount', { confirmed }));
      await refresh();
    } catch {
      setError(t('integrations.salesbuildr.errors.internal'));
    } finally {
      setBusy(false);
    }
  }

  const problem = (row: SalesbuildrRecordRow): string | null => {
    if (row.error) {
      const reason = t(`integrations.salesbuildr.errors.${row.error.code}`);
      return `${row.error.detail ? `${reason} ${row.error.detail}` : reason} (${formatTime(row.error.at)})`;
    }
    if (row.issue) return t(`integrations.salesbuildr.records.issues.${row.issue}`);
    if (row.stockIssue) return t(`integrations.salesbuildr.records.stockIssues.${row.stockIssue}`);
    return null;
  };

  // A closed deal may be the same one, finished on one side only, or an earlier one of the same name.
  const outcomeBadge = (outcome: SalesbuildrRecordRow['outcome']) => outcome
    && <Badge variant="outline" size="sm" className="ml-2">{tOpportunity(`opportunities.status.${outcome}`)}</Badge>;

  const columns: ColumnDefinition<SalesbuildrRecordRow>[] = [
    {
      title: t('integrations.salesbuildr.records.columns.name'), dataIndex: 'name', kind: 'name', sortable: false,
      render: (_value, row) => (
        <div>
          <div className="font-medium">{row.name}{outcomeBadge(row.outcome)}</div>
          {row.detail && <div className="text-xs text-muted-foreground">{row.detail}</div>}
        </div>
      ),
    },
    {
      title: t('integrations.salesbuildr.records.columns.match'), dataIndex: 'externalId', kind: 'longText', keep: 1, sortable: false,
      render: (_value, row) => {
        if (row.status === 'proposed') {
          return (
            <div className="space-y-1">
              {row.candidates.map((candidate) => (
                <div key={candidate.id} className="flex items-center justify-between gap-2">
                  <span>
                    {candidate.name}
                    {outcomeBadge(candidate.outcome)}
                    {candidate.detail && <span className="ml-1 text-xs text-muted-foreground">{candidate.detail}</span>}
                  </span>
                  <Button
                    id={`salesbuildr-confirm-${row.algaId}-${candidate.id}`}
                    size="xs"
                    disabled={busy}
                    onClick={() => void decide(row, { type: 'link', externalId: candidate.id, externalName: candidate.name })}
                  >
                    {t('integrations.salesbuildr.records.actions.confirm')}
                  </Button>
                </div>
              ))}
            </div>
          );
        }
        return row.externalId ? <span title={row.externalId}>{row.externalName ?? row.externalId}</span> : '—';
      },
    },
    {
      title: t('integrations.salesbuildr.records.columns.status'), dataIndex: 'status', kind: 'status', keep: 2, sortable: false,
      render: (_value, row) => {
        const reason = problem(row);
        return (
          <div className="space-y-1">
            <Badge variant={STATUS_VARIANT[row.status]}>{t(`integrations.salesbuildr.records.statuses.${row.status}`)}</Badge>
            {row.conflict && (
              <div id={`salesbuildr-conflict-state-${row.linkId}`} className="text-xs text-muted-foreground">
                {row.conflict.applying
                  ? t('integrations.salesbuildr.records.applying')
                  : row.conflict.items.map((item) => t(`integrations.salesbuildr.conflict.items.${item}`)).join(', ')}
              </div>
            )}
            {reason && <div id={`salesbuildr-problem-${row.algaId}`} className="text-xs text-destructive">{reason}</div>}
          </div>
        );
      },
    },
    {
      title: t('integrations.salesbuildr.records.columns.actions'), dataIndex: 'algaId', kind: 'actions', keep: 'always', sortable: false,
      // Row buttons cannot end in "…": wide enough for them in every language.
      minWidth: '430px',
      render: (_value, row) => (
        <div className="flex flex-wrap gap-1">
          {row.conflict && !row.conflict.applying && (
            <Button id={`salesbuildr-opportunity-review-${row.linkId}`} size="xs" disabled={busy} onClick={() => setReview(row)}>
              {t('integrations.salesbuildr.records.actions.review')}
            </Button>
          )}
          {row.status === 'error' && (
            <Button id={`salesbuildr-retry-${row.algaId}`} size="xs" variant="outline" disabled={busy} onClick={() => void decide(row, { type: 'retry' })}>
              {t('integrations.salesbuildr.records.actions.retry')}
            </Button>
          )}
          {row.status === 'excluded' && row.externalId && (
            <Button
              id={`salesbuildr-include-${row.algaId}`} size="xs" variant="outline" disabled={busy}
              onClick={() => void decide(row, { type: 'link', externalId: row.externalId!, externalName: row.externalName })}
            >
              {t('integrations.salesbuildr.records.actions.include')}
            </Button>
          )}
          {(row.status === 'proposed' || (row.status === 'excluded' && !row.externalId)) && (
            <Button id={`salesbuildr-create-${row.algaId}`} size="xs" variant="outline" disabled={busy} onClick={() => void decide(row, { type: 'create' })}>
              {t(`integrations.salesbuildr.records.actions.${row.outcome ? 'separate' : 'create'}`)}
            </Button>
          )}
          <Button id={`salesbuildr-relink-${row.algaId}`} size="xs" variant="outline" disabled={busy} onClick={() => setRelink(row)}>
            {t('integrations.salesbuildr.records.actions.change')}
          </Button>
          {row.status !== 'excluded' && (
            <Button id={`salesbuildr-exclude-${row.algaId}`} size="xs" variant="outline" disabled={busy} onClick={() => void decide(row, { type: 'exclude' })}>
              {t('integrations.salesbuildr.records.actions.exclude')}
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-4 pt-4">
      {(error ?? loadError) && <Alert variant="destructive" id="salesbuildr-records-error"><AlertDescription>{error ?? loadError}</AlertDescription></Alert>}
      {message && <Alert variant="success" id="salesbuildr-records-message"><AlertDescription>{message}</AlertDescription></Alert>}
      {counts && (
        <p id={`salesbuildr-counts-${entity}`} className="text-sm text-muted-foreground">
          {t('integrations.salesbuildr.records.counts', counts)}
        </p>
      )}
      <SettingsList>
        <ListFilterToolbar
          controller={list}
          end={(counts?.review ?? 0) > 0 && (
            <Button id={`salesbuildr-confirm-all-${entity}`} variant="outline" disabled={busy} onClick={() => void confirmAll()}>
              {t('integrations.salesbuildr.records.confirmAll')}
            </Button>
          )}
        />
        {entity === 'client' && <p className="text-xs text-muted-foreground">{t('integrations.salesbuildr.records.companyNumberNote')}</p>}
        {!list.loading && !loadError && list.rows.length === 0 && (
          <p className="py-6 text-center text-sm text-muted-foreground">{t('integrations.salesbuildr.records.empty')}</p>
        )}
        {list.rows.length > 0 && (
          <DataTable
            id={`salesbuildr-records-${entity}`}
            columns={columns}
            pagination
            {...list.table}
          />
        )}
      </SettingsList>
      {review && (
        <SalesbuildrOpportunityConflictDialog
          linkId={review.linkId}
          name={review.name}
          describeError={describeError}
          formatTime={formatTime}
          onClose={() => setReview(null)}
          onResolved={async () => {
            setReview(null);
            setError(null);
            setMessage(t('integrations.salesbuildr.conflict.saved'));
            reload();
            await onRunRequested();
          }}
        />
      )}
      {relink && (
        <RelinkDialog
          entity={entity}
          row={relink}
          busy={busy}
          describeError={describeError}
          onClose={() => setRelink(null)}
          onSelect={(target) => void decide(relink, { type: 'link', externalId: target.id, externalName: target.name })}
        />
      )}
    </div>
  );
}

function RelinkDialog({ entity, row, busy, describeError, onClose, onSelect }: {
  entity: SalesbuildrEntity;
  row: SalesbuildrRecordRow;
  busy: boolean;
  describeError: Props['describeError'];
  onClose: () => void;
  onSelect: (target: { id: string; name: string }) => void;
}): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [query, setQuery] = useState(row.name);
  const [results, setResults] = useState<Array<{ id: string; name: string; detail: string | null }> | null>(null);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function search() {
    if (searching || query.trim().length < 2) return;
    setSearching(true);
    setError(null);
    try {
      const result = await searchSalesbuildrRecords({ entity, query });
      if (result.success === false) setError(describeError(result));
      else setResults(result.data.results);
    } catch {
      setError(t('integrations.salesbuildr.errors.internal'));
    } finally {
      setSearching(false);
    }
  }

  return (
    <Dialog
      id="salesbuildr-relink-dialog"
      isOpen
      onClose={onClose}
      title={t('integrations.salesbuildr.records.dialog.title', { name: row.name })}
      footer={<Button id="salesbuildr-relink-cancel" variant="outline" onClick={onClose}>{t('common:actions.cancel', { defaultValue: 'Cancel' })}</Button>}
    >
      <DialogContent>
        <div className="space-y-block">
          <p className="text-sm text-muted-foreground">{t('integrations.salesbuildr.records.dialog.help')}</p>
          <Form error={error} onSubmit={(event) => { event.preventDefault(); void search(); }}>
            <FormField label={t('common:form.label.search', 'Search')} required error={query.trim().length < 2 ? t('common:form.missing.twoCharacters') : null}>
              <Input
                id="salesbuildr-relink-query"
                containerClassName="flex-1"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </FormField>
            <Button id="salesbuildr-relink-search" type="submit" disabled={searching}>
              {t('integrations.salesbuildr.records.dialog.search')}
            </Button>
          </Form>
          {results?.length === 0 && <p className="text-sm text-muted-foreground">{t('integrations.salesbuildr.records.dialog.noResults')}</p>}
          <ul className="space-y-toolbar">
            {results?.map((result) => (
              <li key={result.id} className="flex items-center justify-between gap-toolbar">
                <span>
                  {result.name}
                  {result.detail && <span className="ml-2 text-xs text-muted-foreground">{result.detail}</span>}
                </span>
                <Button id={`salesbuildr-relink-select-${result.id}`} size="sm" variant="outline" disabled={busy || result.id === row.externalId} onClick={() => onSelect(result)}>
                  {t('integrations.salesbuildr.records.dialog.select')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      </DialogContent>
    </Dialog>
  );
}
