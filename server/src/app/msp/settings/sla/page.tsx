'use client';

import { Suspense, useState, useCallback, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { CustomTabs } from '@alga-psa/ui/components/CustomTabs';
import { SlaPolicyList } from '@alga-psa/sla/components/SlaPolicyList';
import { SlaPolicyForm } from '@alga-psa/sla/components/SlaPolicyForm';
import { SlaPauseSettings } from '@alga-psa/sla/components/SlaPauseSettings';
import { BusinessHoursSettings } from '@alga-psa/sla/components/BusinessHoursSettings';
import { EscalationManagerSettings } from '@alga-psa/sla/components/EscalationManagerSettings';
import { SlaMetricsCards } from '@alga-psa/sla/components/dashboard/SlaMetricsCards';
import { SlaComplianceGauge } from '@alga-psa/sla/components/dashboard/SlaComplianceGauge';
import { SlaTrendChart } from '@alga-psa/sla/components/dashboard/SlaTrendChart';
import { SlaBreachChart } from '@alga-psa/sla/components/dashboard/SlaBreachChart';
import { SlaBreachesTable } from '@alga-psa/sla/components/dashboard/SlaBreachesTable';
import { SlaTicketsAtRisk } from '@alga-psa/sla/components/dashboard/SlaTicketsAtRisk';
import {
  canReadSlaReports,
  getSlaOverview,
  getSlaTrend,
  getBreachRateByPriority,
  getRecentBreaches,
  getTicketsAtRisk
} from '@alga-psa/sla/actions/slaReportingActions';
import {
  ISlaPolicy,
  ISlaOverview,
  ISlaTrendDataPoint,
  ISlaBreachRateByDimension,
  ISlaRecentBreach,
  ISlaTicketAtRisk,
  ISlaReportingFilters
} from '@alga-psa/sla/types';
import { getAllBoards } from '@alga-psa/reference-data/actions/boardActions';
import { Button } from '@alga-psa/ui/components/Button';
import { ArrowLeft, RefreshCw, Calendar } from 'lucide-react';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const DEFAULT_TAB = 'dashboard';
const SLA_TAB_IDS = ['dashboard', 'policies', 'business-hours', 'pause-rules', 'escalation'] as const;

type DateRangeOption = '7d' | '14d' | '30d' | '90d';

const DATE_RANGE_OPTIONS: { value: DateRangeOption; label: string }[] = [
  { value: '7d', label: 'Last 7 days' },
  { value: '14d', label: 'Last 14 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: '90d', label: 'Last 90 days' }
];

export default function SlaSettingsPage() {
  const { t } = useTranslation('common');
  const searchParams = useSearchParams();
  const tabParam = searchParams?.get('tab');

  // State for policy form management
  const [editingPolicy, setEditingPolicy] = useState<ISlaPolicy | null>(null);
  const [isAddingPolicy, setIsAddingPolicy] = useState(false);

  // Board reference data for SlaPolicyForm (clients are searched on the server by the form's picker)
  const [boardOptions, setBoardOptions] = useState<{ board_id: string; name: string }[]>([]);

  // Dashboard state
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [dateRange, setDateRange] = useState<DateRangeOption>('30d');
  const [overview, setOverview] = useState<ISlaOverview | null>(null);
  const [trendData, setTrendData] = useState<ISlaTrendDataPoint[]>([]);
  const [breachByPriority, setBreachByPriority] = useState<ISlaBreachRateByDimension[]>([]);
  const [recentBreaches, setRecentBreaches] = useState<ISlaRecentBreach[]>([]);
  const [atRiskTickets, setAtRiskTickets] = useState<ISlaTicketAtRisk[]>([]);
  // The dashboard reads tenant-wide SLA statistics, which need reports:read and
  // ticket:read. Anyone else gets the refusal on the page rather than an empty
  // dashboard that looks like "no SLA data". A refusal replaces the dashboard —
  // there is nothing to retry; a load failure is shown above the controls so
  // Refresh and the date range survive it.
  const [dashboardError, setDashboardError] = useState<{ message: string; refused: boolean } | null>(null);

  // Determine initial tab from URL
  const getInitialTab = (): string => {
    const requestedTab = tabParam?.toLowerCase();
    return requestedTab && SLA_TAB_IDS.includes(requestedTab as typeof SLA_TAB_IDS[number])
      ? requestedTab
      : DEFAULT_TAB;
  };

  const [currentTab, setCurrentTab] = useState<string>(getInitialTab());

  // Sync state when URL changes
  useEffect(() => {
    const newTab = getInitialTab();
    if (newTab !== currentTab) {
      setCurrentTab(newTab);
      // Reset form state when switching tabs
      setEditingPolicy(null);
      setIsAddingPolicy(false);
    }
  }, [tabParam]);

  // Update URL when tab changes
  const updateURL = useCallback((tabId: string) => {
    const currentSearchParams = new URLSearchParams(window.location.search);

    if (tabId !== DEFAULT_TAB) {
      currentSearchParams.set('tab', tabId);
    } else {
      currentSearchParams.delete('tab');
    }

    const newUrl = currentSearchParams.toString()
      ? `${window.location.pathname}?${currentSearchParams.toString()}`
      : window.location.pathname;

    window.history.pushState({}, '', newUrl);
  }, []);

  // Handle tab change
  const handleTabChange = useCallback((newTab: string) => {
    if (newTab === currentTab) return;
    setCurrentTab(newTab);
    updateURL(newTab);
    // Reset form state when switching tabs
    setEditingPolicy(null);
    setIsAddingPolicy(false);
  }, [currentTab, updateURL]);

  // Policy form handlers
  const handleAddPolicy = useCallback(() => {
    setEditingPolicy(null);
    setIsAddingPolicy(true);
  }, []);

  const handleEditPolicy = useCallback((policy: ISlaPolicy) => {
    setEditingPolicy(policy);
    setIsAddingPolicy(false);
  }, []);

  const handleFormSave = useCallback(() => {
    setEditingPolicy(null);
    setIsAddingPolicy(false);
  }, []);

  const handleFormCancel = useCallback(() => {
    setEditingPolicy(null);
    setIsAddingPolicy(false);
  }, []);

  // Dashboard data fetching
  const getFilters = useCallback((): ISlaReportingFilters => {
    const days = parseInt(dateRange.replace('d', ''));
    const dateFrom = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    return { dateFrom };
  }, [dateRange]);

  const fetchDashboardData = useCallback(async () => {
    try {
      setDashboardLoading(true);
      setDashboardError(null);
      const filters = getFilters();
      const days = parseInt(dateRange.replace('d', ''));

      // Asked as a value first: the actions below throw on refusal, and Next
      // redacts a Server Action's message in production, so catching them would
      // only ever let us say "could not load" to a reader whose actual problem
      // is that they are not allowed to see this.
      if (!(await canReadSlaReports())) {
        setDashboardError({
          message: t('pages.sla.dashboardPermissionDenied', {
            defaultValue: 'You do not have permission to view SLA statistics.',
          }),
          refused: true,
        });
        return;
      }

      const [
        overviewData,
        trendResult,
        breachByPriorityResult,
        recentBreachesResult,
        atRiskResult
      ] = await Promise.all([
        getSlaOverview(filters),
        getSlaTrend(filters, days),
        getBreachRateByPriority(filters),
        getRecentBreaches(filters, 10),
        getTicketsAtRisk(10)
      ]);

      setOverview(overviewData);
      setTrendData(trendResult);
      setBreachByPriority(breachByPriorityResult);
      setRecentBreaches(recentBreachesResult);
      setAtRiskTickets(atRiskResult);
    } catch (error) {
      console.error('Error fetching SLA dashboard data:', error);
      const message = error instanceof Error ? error.message : '';
      const refused = message.startsWith('Permission denied');
      setDashboardError({
        message: refused
          ? t('pages.sla.dashboardPermissionDenied', {
              defaultValue: 'You do not have permission to view SLA statistics.',
            })
          : t('pages.sla.dashboardLoadFailed', { defaultValue: 'Could not load the SLA dashboard.' }),
        refused,
      });
    } finally {
      setDashboardLoading(false);
    }
  }, [getFilters, dateRange, t]);

  // Fetch dashboard data when switching to Dashboard tab or when date range changes
  useEffect(() => {
    if (currentTab === 'dashboard') {
      fetchDashboardData();
    }
  }, [currentTab, dateRange, fetchDashboardData]);

  // Fetch board/client data when the policy form is about to be shown
  useEffect(() => {
    if (isAddingPolicy || editingPolicy !== null) {
      getAllBoards(true).then(boards => boards
        .filter((b): b is typeof b & { board_id: string; board_name: string } => !!b.board_id && !!b.board_name)
        .map(b => ({ board_id: b.board_id, name: b.board_name }))
      ).then(setBoardOptions);
    }
  }, [isAddingPolicy, editingPolicy]);

  // Determine if we're showing the form or the list for the Policies tab
  const showPolicyForm = isAddingPolicy || editingPolicy !== null;

  // Render the policies tab content based on state
  const renderPoliciesContent = () => {
    if (showPolicyForm) {
      return (
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <Button
              id="back-to-policies-list"
              variant="ghost"
              size="sm"
              onClick={handleFormCancel}
              className="gap-1"
            >
              <ArrowLeft className="h-4 w-4" />
              Back to Policies
            </Button>
            <h2 className="text-lg font-medium">
              {editingPolicy ? 'Edit SLA Policy' : 'Create SLA Policy'}
            </h2>
          </div>
          <SlaPolicyForm
            policyId={editingPolicy?.sla_policy_id}
            boards={boardOptions}
            onSave={handleFormSave}
            onCancel={handleFormCancel}
          />
        </div>
      );
    }

    return (
      <Suspense fallback={
        <div className="flex items-center justify-center py-8">
          <LoadingIndicator
            layout="stacked"
            text="Loading SLA policies..."
            spinnerProps={{ size: 'md' }}
          />
        </div>
      }>
        <SlaPolicyList
          onAddPolicy={handleAddPolicy}
          onEditPolicy={handleEditPolicy}
        />
      </Suspense>
    );
  };

  // Render the dashboard tab content
  const renderDashboardContent = () => {
    // A refusal is final: the widgets below would only repeat it five times, and
    // there is nothing for Refresh to fix.
    if (dashboardError?.refused) {
      return (
        <p id="sla-dashboard-error" role="alert" className="py-8 text-sm text-[rgb(var(--color-destructive))]">
          {dashboardError.message}
        </p>
      );
    }

    if (dashboardLoading && !overview) {
      return (
        <div className="flex items-center justify-center py-8">
          <LoadingIndicator
            layout="stacked"
            text="Loading SLA dashboard..."
            spinnerProps={{ size: 'md' }}
          />
        </div>
      );
    }

    return (
      <div className="space-y-6 pt-4">
        {/* A transient failure keeps the controls: Refresh is the fix for it. */}
        {dashboardError ? (
          <p id="sla-dashboard-error" role="alert" className="text-sm text-[rgb(var(--color-destructive))]">
            {dashboardError.message}
          </p>
        ) : null}

        {/* Header with date range and refresh */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Calendar className="h-4 w-4 text-gray-500" />
            <CustomSelect
              options={DATE_RANGE_OPTIONS}
              value={dateRange}
              onValueChange={(value) => setDateRange(value as DateRangeOption)}
              placeholder={t('pages.actions.selectDateRange', { defaultValue: 'Select date range' })}
            />
          </div>
          <Button
            id="refresh-sla-dashboard"
            variant="outline"
            size="sm"
            onClick={fetchDashboardData}
            disabled={dashboardLoading}
            className="gap-1"
          >
            <RefreshCw className={`h-4 w-4 ${dashboardLoading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>

        {/* Metrics Cards */}
        <SlaMetricsCards data={overview} loading={dashboardLoading} />

        {/* Charts Row */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <SlaTrendChart data={trendData} loading={dashboardLoading} />
          <SlaComplianceGauge
            overallRate={overview?.compliance?.overallRate ?? 0}
            responseRate={overview?.compliance?.responseRate ?? 0}
            resolutionRate={overview?.compliance?.resolutionRate ?? 0}
            loading={dashboardLoading}
          />
        </div>

        {/* Breach Chart */}
        <SlaBreachChart data={breachByPriority} loading={dashboardLoading} />

        {/* Tables Row */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <SlaTicketsAtRisk data={atRiskTickets} loading={dashboardLoading} />
          <SlaBreachesTable data={recentBreaches} loading={dashboardLoading} />
        </div>
      </div>
    );
  };

  const tabs = [
    {
      id: 'dashboard',
      label: 'Dashboard',
      content: renderDashboardContent(),
    },
    {
      id: 'policies',
      label: 'Policies',
      content: renderPoliciesContent(),
    },
    {
      id: 'business-hours',
      label: 'Business Hours',
      content: (
        <Suspense fallback={
          <div className="flex items-center justify-center py-8">
            <LoadingIndicator
              layout="stacked"
              text="Loading business hours..."
              spinnerProps={{ size: 'md' }}
            />
          </div>
        }>
          <BusinessHoursSettings />
        </Suspense>
      ),
    },
    {
      id: 'pause-rules',
      label: 'Pause Rules',
      content: (
        <Suspense fallback={
          <div className="flex items-center justify-center py-8">
            <LoadingIndicator
              layout="stacked"
              text="Loading pause settings..."
              spinnerProps={{ size: 'md' }}
            />
          </div>
        }>
          <SlaPauseSettings />
        </Suspense>
      ),
    },
    {
      id: 'escalation',
      label: 'Escalation',
      content: (
        <Suspense fallback={
          <div className="flex items-center justify-center py-8">
            <LoadingIndicator
              layout="stacked"
              text="Loading escalation settings..."
              spinnerProps={{ size: 'md' }}
            />
          </div>
        }>
          <EscalationManagerSettings />
        </Suspense>
      ),
    },
  ];

  return (
    <div className="container mx-auto p-6">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold">{t('pages.titles.slaSettings')}</h1>
        <p className="text-gray-600 text-sm mt-1">
          Configure service level agreement policies, business hours, and pause rules
        </p>
      </div>
      <CustomTabs
        tabs={tabs}
        value={currentTab}
        onTabChange={handleTabChange}
        idPrefix="sla-settings"
      />
    </div>
  );
}
