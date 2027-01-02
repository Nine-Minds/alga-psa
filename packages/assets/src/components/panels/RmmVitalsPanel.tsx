import React from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '@alga-psa/ui/components/Card';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import { Button } from '@alga-psa/ui/components/Button';
import { Badge } from '@alga-psa/ui/components/Badge';
import { RefreshCw, WifiOff } from 'lucide-react';
import type { Asset, AssetFact, RmmCachedData } from '@alga-psa/types';
import { StatusBadge } from '../shared/StatusBadge';
import { formatRelativeDateTime } from '@alga-psa/core';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface RmmVitalsPanelProps {
  asset: Asset;
  assetFacts: AssetFact[] | undefined;
  data: RmmCachedData | null | undefined;
  isLoading: boolean;
  onRefresh: () => void;
  isRefreshing: boolean;
}

const VitalRow = ({ label, value }: { label: string, value: React.ReactNode }) => (
  <div className="flex items-start gap-toolbar min-h-6">
    <span className="text-sm font-bold text-gray-700 w-32 shrink-0">{label}:</span>
    <div className="flex-1">
      {typeof value === 'string' ? <span className="text-sm text-gray-900">{value}</span> : value}
    </div>
  </div>
);

export const RmmVitalsPanel: React.FC<RmmVitalsPanelProps> = ({
  asset,
  assetFacts,
  data,
  isLoading,
  onRefresh,
  isRefreshing
}) => {
  const { t } = useTranslation('msp/assets');
  const formatUptime = (seconds: number | null) => {
    if (!seconds) {
      return t('common.states.na', { defaultValue: 'N/A' });
    }
    const days = Math.floor(seconds / (3600 * 24));
    const hours = Math.floor((seconds % (3600 * 24)) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return t('rmmVitalsPanel.uptime', {
      defaultValue: '{{days}} days, {{hours}} hours, {{minutes}} minutes',
      days,
      hours,
      minutes
    });
  };

  if (isLoading) {
    return <Skeleton className="h-64" />;
  }

  const extensionData = asset.workstation ?? asset.server;

  const fallbackManagedData: RmmCachedData | null = asset.rmm_provider && asset.rmm_device_id
    ? {
        provider: asset.rmm_provider,
        agent_status: asset.agent_status || 'unknown',
        last_check_in: asset.last_seen_at || null,
        last_rmm_sync_at: asset.last_rmm_sync_at || null,
        current_user: extensionData?.current_user || null,
        uptime_seconds: extensionData?.uptime_seconds || null,
        lan_ip: extensionData?.lan_ip || null,
        wan_ip: extensionData?.wan_ip || null,
        cpu_utilization_percent: asset.workstation?.cpu_utilization_percent || asset.server?.cpu_usage_percent || null,
        memory_utilization_percent: extensionData?.memory_usage_percent || null,
        memory_used_gb: extensionData?.memory_used_gb || null,
        memory_total_gb: extensionData?.ram_gb || null,
        storage: extensionData?.disk_usage || [],
      }
    : null;

  const effectiveData = data ?? fallbackManagedData;
  const taniumCriticalityFact = assetFacts?.find((fact) =>
    fact.provider === 'tanium' &&
    fact.namespace === 'tanium' &&
    fact.fact_key === 'criticality' &&
    fact.is_available
  );
  const criticalityLabel = taniumCriticalityFact?.value_text?.trim() || null;

  const criticalityBadgeVariant = (() => {
    switch (criticalityLabel?.toLowerCase()) {
      case 'critical':
        return 'error' as const;
      case 'high':
        return 'warning' as const;
      case 'medium':
        return 'secondary' as const;
      case 'low':
        return 'default' as const;
      default:
        return 'outline' as const;
    }
  })();

  if (!effectiveData) {
    return (
      <Card className="bg-white">
        <CardHeader>
          <CardTitle>{t('rmmVitalsPanel.empty.title', { defaultValue: 'RMM vitals' })}</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col items-center justify-center h-48 text-gray-400">
            <WifiOff size={48} className="mb-head" />
            <span className="text-sm">
              {t('rmmVitalsPanel.empty.notConnected', { defaultValue: 'Not connected to RMM' })}
            </span>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="bg-white">
      <CardHeader>
        <div className="flex flex-row items-center justify-between">
          <CardTitle>
            {t('rmmVitalsPanel.title', { defaultValue: 'RMM vitals & connectivity' })}
          </CardTitle>
          <Button 
            id="refresh-rmm-vitals-btn"
            variant="ghost" 
            size="sm" 
            className="text-primary-600 hover:text-primary-700 hover:bg-primary-50"
            onClick={onRefresh}
            disabled={isRefreshing}
          >
            {isRefreshing ? (
              <RefreshCw size={14} className="animate-spin" />
            ) : (
              <RefreshCw size={14} />
            )}
            {t('rmmVitalsPanel.actions.refresh', { defaultValue: 'Refresh' })}
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <div className="flex flex-col gap-head">
          <VitalRow 
            label={t('rmmVitalsPanel.fields.agentStatus', { defaultValue: 'Agent status' })}
            value={
              <div className="flex items-center gap-toolbar">
                <StatusBadge status={(effectiveData.agent_status as any) || 'unknown'} size="sm" showIcon={false} />
                {effectiveData.last_check_in && (
                  <span className="text-sm text-gray-500">
                    {t('rmmVitalsPanel.fields.lastCheckIn', {
                      defaultValue: '(Last check-in: {{value}})',
                      value: formatRelativeDateTime(new Date(effectiveData.last_check_in), Intl.DateTimeFormat().resolvedOptions().timeZone)
                    })}
                  </span>
                )}
              </div>
            } 
          />

          <VitalRow
            label={t('rmmVitalsPanel.fields.currentUser', { defaultValue: 'Current user' })}
            value={effectiveData.current_user || t('common.states.none', { defaultValue: 'None' })}
          />
          
          <VitalRow
            label={t('rmmVitalsPanel.fields.uptime', { defaultValue: 'Uptime' })}
            value={formatUptime(effectiveData.uptime_seconds)}
          />
          
          <VitalRow 
            label={t('rmmVitalsPanel.fields.lastSync', { defaultValue: 'Last RMM sync' })}
            value={effectiveData.last_rmm_sync_at 
              ? formatRelativeDateTime(new Date(effectiveData.last_rmm_sync_at), Intl.DateTimeFormat().resolvedOptions().timeZone) 
              : t('rmmVitalsPanel.values.never', { defaultValue: 'Never' })
            } 
          />

          <VitalRow 
            label={t('rmmVitalsPanel.fields.network', { defaultValue: 'Network' })}
            value={t('rmmVitalsPanel.fields.networkValue', {
              defaultValue: 'LAN IP: {{lan}} | WAN IP: {{wan}}',
              lan: effectiveData.lan_ip || t('common.states.na', { defaultValue: 'N/A' }),
              wan: effectiveData.wan_ip || t('common.states.na', { defaultValue: 'N/A' })
            })}
          />

          {taniumCriticalityFact && (
            <VitalRow
              label={t('rmmVitalsPanel.fields.taniumCriticality', { defaultValue: 'Tanium criticality' })}
              value={
                <Badge variant={criticalityBadgeVariant}>
                  {criticalityLabel?.replace(/^./, (letter) => letter.toUpperCase()) || (taniumCriticalityFact.value_number != null ? String(taniumCriticalityFact.value_number) : t('rmmVitalsPanel.values.unknown', { defaultValue: 'Unknown' }))}
                </Badge>
              }
            />
          )}
        </div>
      </CardContent>
    </Card>
  );
};
