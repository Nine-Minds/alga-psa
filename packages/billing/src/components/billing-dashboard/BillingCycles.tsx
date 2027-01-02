'use client'

// BillingCycles.tsx
import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import ClientNameCell from '@alga-psa/ui/components/ClientNameCell';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import {
  getAllBillingCycles
} from '@alga-psa/billing/actions/billingCycleActions';
import { getClientBillingScheduleSummaries } from '@alga-psa/billing/actions/billingScheduleActions';
import {
  getAllClientsPaginatedForBilling,
  getClientsWithBillingCycleRangePaginatedForBilling,
  getActiveClientContractsByClientIdsForBilling,
} from '@alga-psa/billing/actions/billingClientsActions';
// BillingCycleDateRange type defined locally to avoid circular dependency
type BillingCycleDateRange = { from?: string; to?: string };
import { getContracts } from '@alga-psa/billing/actions/contractActions';
import { BillingCycleType, IClient } from '@alga-psa/types';
import { ColumnDefinition } from '@alga-psa/types';
import { IContract } from '@alga-psa/types';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { dateRangeFilter, type ListDateRange } from '@alga-psa/ui/components/ListFilters';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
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
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const getDefaultStartDate = () => {
  const date = new Date();
  date.setDate(date.getDate() - 7);
  return dateToString(date);
};

const buildDateRangeFilter = (range: ListDateRange): BillingCycleDateRange | undefined => {
  if (!range.from && !range.to) {
    return undefined;
  }

  const to = dateFromString(range.to);
  to?.setHours(23, 59, 59, 999);
  return { from: dateFromString(range.from)?.toISOString(), to: to?.toISOString() };
};

const MONTH_KEY_BY_NUMBER = {
  1: 'january',
  2: 'february',
  3: 'march',
  4: 'april',
  5: 'may',
  6: 'june',
  7: 'july',
  8: 'august',
  9: 'september',
  10: 'october',
  11: 'november',
  12: 'december',
} as const;

const BillingCycles: React.FC = () => {
  const { t } = useTranslation('msp/invoicing');
  const [billingCycles, setBillingCycles] = useState<{ [clientId: string]: BillingCycleType }>({});
  const [billingSchedules, setBillingSchedules] = useState<{
    [clientId: string]: { billingCycle: BillingCycleType; anchor: { dayOfMonth: number | null; monthOfYear: number | null; dayOfWeek: number | null; referenceDate: string | null } }
  }>({});
  const [clients, setClients] = useState<Partial<IClient>[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [totalCount, setTotalCount] = useState<number>(0);
  const [clientContracts, setClientContracts] = useState<{
    [clientId: string]: Array<{ clientContractId: string; contractId: string }>;
  }>({});
  const [contracts, setContracts] = useState<{ [contractId: string]: IContract }>({});

  const [defaultDateRange] = useState<ListDateRange>(() => ({ from: getDefaultStartDate(), to: '' }));
  const list = useListController({
    id: 'billing-cycles',
    search: { placeholder: t('billingCycles.searchPlaceholder', { defaultValue: 'Search clients...' }) },
    filters: [
      dateRangeFilter({
        key: 'dates',
        name: t('billingCycles.dateRange', { defaultValue: 'Billing cycle date range' }),
        defaultValue: defaultDateRange,
      }),
    ],
    defaultSort: { by: 'client_name', direction: 'asc' },
    address: { prefix: 'cycles.' },
  });

  useEffect(() => {
    fetchData();
  }, [list.query]);

  const fetchData = async () => {
    setLoading(true);
    try {
      const { search, values: { dates }, sort, page, pageSize } = list.query;
      const clientQuery = { page, pageSize, searchTerm: search, includeInactive: true, sortBy: sort?.by, sortDirection: sort?.direction };
      const rangeFilter = buildDateRangeFilter(dates);
      const clientsPromise = rangeFilter
        ? getClientsWithBillingCycleRangePaginatedForBilling({ ...clientQuery, dateRange: rangeFilter })
        : getAllClientsPaginatedForBilling(clientQuery);

      const [cycles, clientsResponse, allContracts] = await Promise.all([
        getAllBillingCycles(),
        clientsPromise,
        getContracts()
      ]);

      const expectedLoadError = [cycles, clientsResponse, allContracts].find(isReturnedActionError);
      if (expectedLoadError) {
        setError(getErrorMessage(expectedLoadError));
        setLoading(false);
        return;
      }

      setBillingCycles(cycles);
      setClients(clientsResponse.clients);
      setTotalCount(clientsResponse.totalCount);

      // Create a map of contracts by contract_id
      const contractsMap: { [contractId: string]: IContract } = {};
      (allContracts as unknown as IContract[]).forEach(contract => {
        if (contract.contract_id) {
          contractsMap[contract.contract_id] = contract;
        }
      });
      setContracts(contractsMap);

      const clientIds = clientsResponse.clients
        .map(client => client.client_id)
        .filter((clientId): clientId is string => Boolean(clientId));

      if (clientIds.length === 0) {
        setClientContracts({});
        setBillingSchedules({});
        setError(null);
        return;
      }

      const [clientAssignedContracts, scheduleSummaries] = await Promise.all([
        getActiveClientContractsByClientIdsForBilling(clientIds),
        getClientBillingScheduleSummaries(clientIds)
      ]);

      if (isReturnedActionError(clientAssignedContracts)) {
        setError(getErrorMessage(clientAssignedContracts));
        return;
      }
      if (isReturnedActionError(scheduleSummaries)) {
        setError(getErrorMessage(scheduleSummaries));
        return;
      }

      // Build active assignment map per client.
      const clientContractsMap: {
        [clientId: string]: Array<{ clientContractId: string; contractId: string }>;
      } = {};
      clientAssignedContracts.forEach(contract => {
        if (!contract.client_id || !contract.contract_id || !contract.client_contract_id) {
          return;
        }

        const existingAssignments = clientContractsMap[contract.client_id] ?? [];
        if (existingAssignments.some((assignment) => assignment.clientContractId === contract.client_contract_id)) {
          return;
        }

        existingAssignments.push({
          clientContractId: contract.client_contract_id,
          contractId: contract.contract_id,
        });
        clientContractsMap[contract.client_id] = existingAssignments;
      });

      setClientContracts(clientContractsMap);

      const scheduleMap: typeof billingSchedules = {};
      for (const [id, summary] of Object.entries(scheduleSummaries)) {
        scheduleMap[id] = {
          billingCycle: summary.billingCycle,
          anchor: {
            dayOfMonth: summary.anchor.dayOfMonth ?? null,
            monthOfYear: summary.anchor.monthOfYear ?? null,
            dayOfWeek: summary.anchor.dayOfWeek ?? null,
            referenceDate: summary.anchor.referenceDate ? summary.anchor.referenceDate.slice(0, 10) : null
          }
        };
      }
      setBillingSchedules(scheduleMap);

      setError(null);
    } catch (error) {
      console.error('Error fetching data:', error);
      setError(t('billingCycles.errors.loadFailed', {
        defaultValue: 'Failed to fetch data. Please try again later.',
      }));
    } finally {
      setLoading(false);
    }
  };

  const formatAnchorSummary = (clientId: string): string => {
    const schedule = billingSchedules[clientId];
    if (!schedule) {
      return t('billingCycles.values.dash', { defaultValue: '—' });
    }
    const cycle = schedule.billingCycle;
    const anchor = schedule.anchor;

    switch (cycle) {
      case 'weekly':
        return anchor.dayOfWeek
          ? t('billingCycles.values.weekday', {
            day: anchor.dayOfWeek,
            defaultValue: 'Weekday {{day}}',
          })
          : t('billingCycles.values.rolling', { defaultValue: 'Rolling' });
      case 'bi-weekly':
        return anchor.referenceDate
          ? t('billingCycles.values.starts', {
            date: anchor.referenceDate,
            defaultValue: 'Starts {{date}}',
          })
          : t('billingCycles.values.rolling', { defaultValue: 'Rolling' });
      case 'monthly':
        return t('billingCycles.values.day', {
          day: anchor.dayOfMonth ?? 1,
          defaultValue: 'Day {{day}}',
        });
      case 'quarterly':
      case 'semi-annually':
      case 'annually': {
        const monthNumber = anchor.monthOfYear ?? 1;
        const monthKey = MONTH_KEY_BY_NUMBER[monthNumber as keyof typeof MONTH_KEY_BY_NUMBER];
        const monthLabel = monthKey
          ? t(`billingCycles.months.${monthKey}`, {
            defaultValue: monthKey.charAt(0).toUpperCase() + monthKey.slice(1),
          })
          : String(monthNumber);
        return t('billingCycles.values.monthDay', {
          month: monthLabel,
          day: anchor.dayOfMonth ?? 1,
          defaultValue: '{{month}} {{day}}',
        });
      }
      default:
        return t('billingCycles.values.dash', { defaultValue: '—' });
    }
  };

  const formatBillingCycle = (cycle: BillingCycleType): string =>
    t(`billingCycles.cycles.${cycle}`, {
      defaultValue: cycle.charAt(0).toUpperCase() + cycle.slice(1),
    });

  const columns: ColumnDefinition<Partial<IClient>>[] = [
    {
      title: t('billingCycles.columns.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name',
      kind: 'name',
      render: (value, record) => <ClientNameCell clientName={value as string | null | undefined} clientId={record.client_id} logoUrl={record.logoUrl ?? null} />,
    },
    {
      title: t('billingCycles.columns.contract', { defaultValue: 'Contract' }),
      dataIndex: 'client_id',
      kind: 'text',
      keep: 3,
      render: (value: string) => {
        const assignments = clientContracts[value] ?? [];
        if (assignments.length === 0) {
          return (
            <span className="text-muted-foreground">
              {t('billingCycles.values.noActiveAssignments', {
                defaultValue: 'No active assignments',
              })}
            </span>
          );
        }

        return (
          <div className="space-y-fact">
            {assignments.map((assignment) => {
              const contractName = contracts[assignment.contractId]?.contract_name ?? t('billingCycles.values.unknown', {
                defaultValue: 'Unknown',
              });
              return (
                <div key={assignment.clientContractId} className="space-y-title">
                  <div>{contractName}</div>
                  <div className="text-xs text-muted-foreground">
                    {t('billingCycles.values.assignmentId', {
                      id: assignment.clientContractId.slice(0, 8),
                      defaultValue: 'Assignment {{id}}',
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        );
      },
    },
    {
      title: t('billingCycles.columns.currentBillingCycle', {
        defaultValue: 'Current billing cycle',
      }),
      id: 'current_billing_cycle',
      dataIndex: 'client_id',
      kind: 'text',
      keep: 1,
      sortable: false,
      render: (value: string) => {
        const cycle = billingSchedules[value]?.billingCycle ?? billingCycles[value];
        if (!cycle) {
          return t('billingCycles.values.notSet', { defaultValue: 'Not set' });
        }

        return formatBillingCycle(cycle);
      },
    },
    {
      title: t('billingCycles.columns.anchor', { defaultValue: 'Anchor' }),
      id: 'billing_anchor',
      dataIndex: 'client_id',
      kind: 'text',
      keep: 2,
      sortable: false,
      render: (value: string) => formatAnchorSummary(value),
    },
    {
      title: t('billingCycles.columns.actions', { defaultValue: 'Actions' }),
      id: 'client_billing_link',
      dataIndex: 'client_id',
      kind: 'actions',
      keep: 'always',
      // Row buttons cannot end in "…": wide enough for them in every language.
      minWidth: '310px',
      sortable: false,
      render: (value: string) => (
        <div className="flex items-center gap-toolbar">
          <Button id="billing-cycles-view-client" asChild variant="outline" size="sm">
            <Link href={`/msp/clients/${value}?tab=Billing`}>
              {t('billingCycles.actions.viewClientBilling', {
                defaultValue: 'View client billing',
              })}
            </Link>
          </Button>
        </div>
      ),
    },
  ];

  return (
    <ListPage edge="shell">
      <p className="mb-head text-sm text-muted-foreground">
        {t('billingCycles.description', {
          defaultValue: 'Client billing schedules define invoice windows for recurring lines that invoice on the client billing schedule. A billing profile can set its own cycle; this list shows the one the client\'s default profile bills on. Contract-anniversary lines can follow their own cadence and are not previewed here.',
        })}
      </p>
      <ListCard>
        <ListToolbarSurface>
          <ListFilterToolbar controller={list} />
        </ListToolbarSurface>
        <ListCardBody>
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {loading ? (
            <LoadingIndicator
              layout="stacked"
              className="text-muted-foreground"
              spinnerProps={{ size: 'md' }}
              text={t('billingCycles.loading', {
                defaultValue: 'Loading billing cycles',
              })}
            />
          ) : (
            <DataTable
              id="billing-cycles-table"
              data={clients}
              columns={columns}
              pagination={true}
              {...list.table}
              totalItems={totalCount}
            />
          )}
        </ListCardBody>
      </ListCard>
    </ListPage>
  );
};

export default BillingCycles;
