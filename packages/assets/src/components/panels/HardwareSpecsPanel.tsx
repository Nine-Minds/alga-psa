import React from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '@alga-psa/ui/components/Card';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import type { RmmCachedData, Asset } from '@alga-psa/types';
import { UtilizationBar } from '../shared/UtilizationBar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface HardwareSpecsPanelProps {
  data: RmmCachedData | null | undefined;
  asset?: Asset;
  isLoading: boolean;
}

export const HardwareSpecsPanel: React.FC<HardwareSpecsPanelProps> = ({
  data,
  asset,
  isLoading
}) => {
  const { t } = useTranslation('msp/assets');
  if (isLoading) {
    return <Skeleton className="h-64" />;
  }

  const fallbackData = asset?.workstation || asset?.server
    ? {
        cpu_utilization_percent: asset?.workstation?.cpu_utilization_percent ?? asset?.server?.cpu_usage_percent ?? null,
        memory_utilization_percent: asset?.workstation?.memory_usage_percent ?? asset?.server?.memory_usage_percent ?? null,
        memory_used_gb: asset?.workstation?.memory_used_gb ?? asset?.server?.memory_used_gb ?? null,
        memory_total_gb: asset?.workstation?.ram_gb ?? asset?.server?.ram_gb ?? null,
        storage: asset?.workstation?.disk_usage ?? asset?.server?.disk_usage ?? [],
      }
    : null;

  const effectiveData = data ?? fallbackData;

  if (!effectiveData) {
    return (
      <Card className="bg-white">
        <CardHeader>
          <CardTitle>{t('hardwareSpecsPanel.title', { defaultValue: 'Hardware specifications' })}</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-gray-400 text-center py-empty">
            {t('hardwareSpecsPanel.empty', { defaultValue: 'No hardware data available' })}
          </p>
        </CardContent>
      </Card>
    );
  }

  const cpuModel = asset?.workstation?.cpu_model || asset?.server?.cpu_model || t('hardwareSpecsPanel.values.unknownCpu', {
    defaultValue: 'Unknown CPU'
  });

  return (
    <Card className="bg-white">
      <CardHeader>
        <CardTitle>{t('hardwareSpecsPanel.title', { defaultValue: 'Hardware specifications' })}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="flex flex-col gap-block">
          {/* CPU */}
          <div className="flex flex-col sm:flex-row sm:items-center gap-toolbar">
            <span className="text-sm font-bold text-gray-700 w-12 shrink-0">
              {t('hardwareSpecsPanel.fields.cpu', { defaultValue: 'CPU' })}:
            </span>
            <div className="flex-1 flex flex-col sm:flex-row sm:items-center gap-toolbar">
               <span className="text-sm text-gray-900 min-w-[120px]">{cpuModel}</span>
               <div className="flex items-center gap-toolbar flex-1">
                 <span className="text-sm text-gray-500">
                   {t('hardwareSpecsPanel.fields.utilization', { defaultValue: 'Utilization' })}:
                 </span>
                 <div className="w-32">
                   <UtilizationBar 
                     value={effectiveData.cpu_utilization_percent} 
                     showLabel={false}
                     size="sm"
                   />
                 </div>
                 <span className="text-sm text-gray-900">{effectiveData.cpu_utilization_percent ?? '—'}{effectiveData.cpu_utilization_percent != null ? '%' : ''}</span>
               </div>
            </div>
          </div>

          {/* Memory */}
          <div className="flex flex-col sm:flex-row sm:items-center gap-toolbar">
            <span className="text-sm font-bold text-gray-700 w-12 shrink-0">
              {t('hardwareSpecsPanel.fields.ram', { defaultValue: 'RAM' })}:
            </span>
            <div className="flex-1 flex flex-col sm:flex-row sm:items-center gap-toolbar">
               <span className="text-sm text-gray-900 min-w-[120px]">
                 {effectiveData.memory_total_gb
                   ? t('hardwareSpecsPanel.values.unifiedMemory', {
                     defaultValue: '{{size}}GB unified memory',
                     size: effectiveData.memory_total_gb
                   })
                   : t('hardwareSpecsPanel.values.unknown', { defaultValue: 'Unknown' })}
               </span>
               <div className="flex items-center gap-toolbar flex-1">
                 <span className="text-sm text-gray-500">
                   {t('hardwareSpecsPanel.fields.utilization', { defaultValue: 'Utilization' })}:
                 </span>
                 <div className="w-32">
                   <UtilizationBar 
                     value={effectiveData.memory_utilization_percent} 
                     showLabel={false}
                     size="sm"
                   />
                 </div>
                 <span className="text-sm text-gray-900">
                   {effectiveData.memory_utilization_percent ?? '—'}{effectiveData.memory_utilization_percent != null ? '%' : ''} 
                   {effectiveData.memory_used_gb
                     ? t('hardwareSpecsPanel.values.memoryUsed', {
                       defaultValue: ' ({{size}}GB used)',
                       size: effectiveData.memory_used_gb.toFixed(1)
                     })
                     : ''}
                 </span>
               </div>
            </div>
          </div>

          {/* Storage */}
          <div>
             {effectiveData.storage.map((drive, index) => (
              <div key={index} className="flex flex-col sm:flex-row sm:items-center gap-toolbar mb-head last:mb-0">
                 <span className="text-sm font-bold text-gray-700 w-16 shrink-0">
                   {t('hardwareSpecsPanel.fields.storage', { defaultValue: 'Storage' })}:
                 </span>
                 <div className="flex-1 flex flex-col sm:flex-row sm:items-center gap-toolbar">
                   <span className="text-sm text-gray-900 min-w-[120px]">{drive.name}</span>
                   <div className="flex items-center gap-toolbar flex-1">
                     <div className="w-32">
                       <UtilizationBar 
                         value={drive.utilization_percent ?? null} 
                         showLabel={false}
                         size="sm"
                       />
                     </div>
                     <span className="text-sm text-gray-900">
                       {drive.free_gb != null
                         ? t('hardwareSpecsPanel.values.freeStorage', {
                             defaultValue: '{{size}} GB free',
                             size: drive.free_gb.toFixed(1)
                           })
                         : t('hardwareSpecsPanel.values.totalStorage', {
                             defaultValue: '{{size}} GB',
                             size: drive.total_gb.toFixed(1)
                           })}
                     </span>
                   </div>
                 </div>
              </div>
             ))}
             {effectiveData.storage.length === 0 && (
               <p className="text-sm text-gray-500">
                 {t('hardwareSpecsPanel.emptyStorage', { defaultValue: 'No storage drives detected' })}
               </p>
             )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
};
