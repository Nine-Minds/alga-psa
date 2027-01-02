// Overview.tsx - Updated to use hierarchical report system
'use client'
import React, { useState, useEffect } from 'react';
import { Card, CardHeader, CardContent } from '@alga-psa/ui/components/Card';
import {
  FileSpreadsheet,
  Building2,
  CreditCard,
  Clock,
  Calendar,
  Coins,
  FileText,
  AlertCircle,
  TrendingUp,
  Users
} from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Button } from '@alga-psa/ui/components/Button';
import { getBillingOverview } from '@alga-psa/reporting';
import type { ReportResult, FormattedMetricValue } from '@alga-psa/reporting';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { ContractCadenceFrequencyAuditPanel } from './contracts/ContractCadenceFrequencyAuditPanel';

interface MetricCardProps {
  title: string;
  value: any;
  icon: React.ComponentType<{ className?: string }>;
  loading?: boolean;
  error?: boolean;
  subtitle?: string;
}

const MetricCard: React.FC<MetricCardProps> = ({ 
  title, 
  value, 
  icon: Icon, 
  loading = false, 
  error = false,
  subtitle 
}) => {
  const { t } = useTranslation('msp/billing');
  const getDisplayValue = () => {
    if (loading) return t('overview.states.ellipsis', { defaultValue: '...' });
    if (error) return t('overview.states.error', { defaultValue: 'Error' });
    
    // Handle formatted metric values
    if (value && typeof value === 'object' && 'formatted' in value) {
      return (value as FormattedMetricValue).formatted;
    }
    
    // Handle raw values
    if (typeof value === 'number') {
      return value.toLocaleString();
    }
    
    return value || t('overview.states.zero', { defaultValue: '0' });
  };

  return (
    <Card className={error ? 'border-destructive' : ''}>
      <CardHeader>
        <h3 className="text-lg font-semibold">{title}</h3>
      </CardHeader>
      <CardContent>
        <div className="flex items-center space-x-toolbar">
          <div className="p-toolbar rounded-full" style={{ background: 'rgb(var(--color-primary-50))' }}>
            {loading ? (
              <Spinner size="md" className="text-[rgb(var(--color-primary-500))]" />
            ) : (
              <Icon className="h-6 w-6 text-[rgb(var(--color-primary-500))]" />
            )}
          </div>
          <div>
            <p className={`text-2xl font-bold ${error ? 'text-destructive' : ''}`}>
              {getDisplayValue()}
            </p>
            <p className="text-sm text-muted-foreground">{subtitle || title}</p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
};

const FeatureCard = ({ icon: Icon, title, description }: { icon: any, title: string, description: string }) => (
  <div className="rounded-lg border border-[rgb(var(--color-border-200))] bg-card card-elevated card-elevated-hover transition-shadow p-card">
    <div className="flex items-start space-x-toolbar">
      <div className="p-toolbar rounded-lg" style={{ background: 'rgb(var(--color-primary-50))' }}>
        <Icon className="h-6 w-6" style={{ color: 'rgb(var(--color-primary-500))' }} />
      </div>
      <div>
        <h3 className="font-semibold mb-title" style={{ color: 'rgb(var(--color-text-900))' }}>{title}</h3>
        <p className="text-sm" style={{ color: 'rgb(var(--color-text-500))' }}>{description}</p>
      </div>
    </div>
  </div>
);

const Overview = () => {
  const { t } = useTranslation('msp/billing');
  const [reportData, setReportData] = useState<ReportResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function fetchBillingOverview() {
      try {
        setLoading(true);
        setError(null);
        const data = await getBillingOverview();
        if (isActionMessageError(data) || isActionPermissionError(data)) {
          // E.g. a client-restricted user: the report is refused with its reason.
          setError(getErrorMessage(data));
          return;
        }
        setReportData(data);
      } catch (err) {
        console.error('Error fetching billing overview:', err);
        setError(err instanceof Error
          ? err.message
          : t('overview.errors.loadData', { defaultValue: 'Failed to load billing data' }));
      } finally {
        setLoading(false);
      }
    }

    fetchBillingOverview();
  }, [t]);

  const metrics = reportData?.metrics || {};
  const hasError = !!error;

  return (
    <div className="space-y-block">
      {/* Error Alert */}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>
            <p className="font-medium">
              {t('overview.errors.loadTitle', { defaultValue: 'Unable to load billing data' })}
            </p>
            <p className="text-sm">{error}</p>
          </AlertDescription>
        </Alert>
      )}

      {/* Lines whose stored frequency is not what they actually bill. Listed,
          never rewritten: each is resolved by an explicit choice on the line. */}
      <ContractCadenceFrequencyAuditPanel />

      {/* Primary Billing Metrics */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-block">
        <MetricCard
          title={t('overview.metrics.activeContractLines.title', { defaultValue: 'Active contract lines' })}
          value={metrics.active_plans_count}
          icon={FileSpreadsheet}
          loading={loading}
          error={hasError}
          subtitle={t('overview.metrics.activeContractLines.subtitle', { defaultValue: 'Active contract lines' })}
        />
        <MetricCard
          title={t('overview.metrics.billingClients.title', { defaultValue: 'Billing clients' })}
          value={metrics.active_clients_count}
          icon={Building2}
          loading={loading}
          error={hasError}
          subtitle={t('overview.metrics.billingClients.subtitle', { defaultValue: 'Total clients' })}
        />
        <MetricCard
          title={t('overview.metrics.monthlyRevenue.title', { defaultValue: 'Monthly revenue' })}
          value={metrics.monthly_revenue}
          icon={Coins}
          loading={loading}
          error={hasError}
          subtitle={t('overview.metrics.monthlyRevenue.subtitle', { defaultValue: 'Current month' })}
        />
      </div>

      {/* Secondary Metrics */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-block">
        <MetricCard
          title={t('overview.metrics.activeServices.title', { defaultValue: 'Active services' })}
          value={metrics.active_services_count}
          icon={FileText}
          loading={loading}
          error={hasError}
          subtitle={t('overview.metrics.activeServices.subtitle', { defaultValue: 'In catalog' })}
        />
        <MetricCard
          title={t('overview.metrics.outstandingAmount.title', { defaultValue: 'Outstanding amount' })}
          value={metrics.outstanding_amount}
          icon={TrendingUp}
          loading={loading}
          error={hasError}
          subtitle={t('overview.metrics.outstandingAmount.subtitle', { defaultValue: 'Unpaid invoices' })}
        />
        <MetricCard
          title={t('overview.metrics.creditBalance.title', { defaultValue: 'Credit balance' })}
          value={metrics.total_credit_balance}
          icon={CreditCard}
          loading={loading}
          error={hasError}
          subtitle={t('overview.metrics.creditBalance.subtitle', { defaultValue: 'Total credits' })}
        />
        <MetricCard
          title={t('overview.metrics.pendingApprovals.title', { defaultValue: 'Pending approvals' })}
          value={metrics.pending_time_entries}
          icon={Clock}
          loading={loading}
          error={hasError}
          subtitle={t('overview.metrics.pendingApprovals.subtitle', { defaultValue: 'Time entries' })}
        />
      </div>

      {/* Billable Hours Section */}
      <Card>
        <CardHeader>
          <h3 className="text-lg font-semibold">
            {t('overview.sections.monthlyActivity.title', { defaultValue: 'Monthly activity' })}
          </h3>
        </CardHeader>
        <CardContent>
          <div className="flex items-center space-x-toolbar">
            <div className="p-field rounded-full" style={{ background: 'rgb(var(--color-primary-50))' }}>
              <Users className="h-6 w-6" style={{ color: 'rgb(var(--color-primary-500))' }} />
            </div>
            <div>
              <p className="text-2xl font-bold">
                {loading ? t('overview.states.ellipsis', { defaultValue: '...' }) : hasError ? t('overview.states.error', { defaultValue: 'Error' }) : (
                  metrics.monthly_billable_hours?.formatted || t('overview.states.zeroHours', { defaultValue: '0 hours' })
                )}
              </p>
              <p className="text-sm text-muted-foreground">
                {t('overview.sections.monthlyActivity.subtitle', { defaultValue: 'Billable hours this month' })}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Billing Features Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-block">
        <FeatureCard
          icon={CreditCard}
          title={t('overview.features.paymentProcessing.title', { defaultValue: 'Payment processing' })}
          description={t('overview.features.paymentProcessing.description', {
            defaultValue: 'Track and manage client payments, process refunds, and handle payment disputes',
          })}
        />
        <FeatureCard
          icon={Clock}
          title={t('overview.features.billingCycles.title', { defaultValue: 'Billing cycles' })}
          description={t('overview.features.billingCycles.description', {
            defaultValue: 'Manage client billing schedules, cadence defaults, and invoice frequency settings',
          })}
        />
        <FeatureCard
          icon={Calendar}
          title={t('overview.features.servicePeriods.title', { defaultValue: 'Service periods' })}
          description={t('overview.features.servicePeriods.description', {
            defaultValue: 'Review recurring service periods and understand how invoice windows group them',
          })}
        />
        <FeatureCard
          icon={FileText}
          title={t('overview.features.invoiceManagement.title', { defaultValue: 'Invoice management' })}
          description={t('overview.features.invoiceManagement.description', {
            defaultValue: 'Generate invoice windows for recurring service periods and create manual or prepayment documents when financial handling differs from recurring coverage',
          })}
        />
        <FeatureCard
          icon={AlertCircle}
          title={t('overview.features.overduePayments.title', { defaultValue: 'Overdue payments' })}
          description={t('overview.features.overduePayments.description', {
            defaultValue: 'Monitor and follow up on overdue payments and payment reminders',
          })}
        />
        <FeatureCard
          icon={FileSpreadsheet}
          title={t('overview.features.serviceCatalog.title', { defaultValue: 'Service catalog' })}
          description={t('overview.features.serviceCatalog.description', {
            defaultValue: 'Manage your service offerings, pricing, and contracts',
          })}
        />
      </div>

      {/* Service Catalog Quick Access */}
      <Card>
        <CardHeader>
          <h3 className="text-lg font-semibold">
            {t('overview.sections.serviceCatalog.title', { defaultValue: 'Service catalog management' })}
          </h3>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-muted-foreground mb-head">
                {t('overview.sections.serviceCatalog.description', {
                  defaultValue: 'Manage your service offerings, pricing, and billing configurations',
                })}
              </p>
              <p>
                <span className="font-semibold">
                  {loading ? t('overview.states.ellipsis', { defaultValue: '...' }) : hasError ? t('overview.states.error', { defaultValue: 'Error' }) : (
                    metrics.active_services_count?.formatted || 
                    metrics.active_services_count || 
                    t('overview.states.zero', { defaultValue: '0' })
                  )}
                </span>{' '}
                {t('overview.sections.serviceCatalog.activeServicesLabel', { defaultValue: 'Active services' })}
              </p>
            </div>
            <Button
              id='manage-service-catalog-button'
              onClick={() => document.querySelector<HTMLButtonElement>('button[data-state="inactive"][value="service-catalog"]')?.click()}
              className="ml-toolbar"
            >
              {t('overview.sections.serviceCatalog.button', { defaultValue: 'Manage service catalog' })}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Debug info in development */}
      {reportData && process.env.NODE_ENV === 'development' && (
        <div className="text-xs text-muted-foreground p-tile bg-muted rounded">
          <p>
            {t('overview.debug.reportExecuted', { defaultValue: 'Report executed:' })} {reportData.executedAt}
          </p>
          <p>
            {t('overview.debug.executionTime', { defaultValue: 'Execution time:' })} {reportData.metadata.executionTime}ms
          </p>
          <p>
            {t('overview.debug.reportVersion', { defaultValue: 'Report version:' })} {reportData.metadata.version}
          </p>
        </div>
      )}
    </div>
  );
};

export default Overview;
