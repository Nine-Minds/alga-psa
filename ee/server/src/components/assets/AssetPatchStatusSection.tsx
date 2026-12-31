'use client';

/**
 * Asset Patch Status Section - EE Component
 *
 * Displays patch status information for workstations and servers
 * managed by an RMM integration like NinjaOne.
 */

import React, { useState } from 'react';
import { Shield, AlertCircle, CheckCircle, Clock, ChevronDown, ChevronUp, RefreshCw } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { Asset, WorkstationAsset, ServerAsset } from '@/interfaces/asset.interfaces';

interface AssetPatchStatusSectionProps {
  asset: Asset;
  className?: string;
}

type RelativeTimeTranslator = (key: string, options?: Record<string, unknown>) => string;

function formatRelativeTime(
  isoString: string | null | undefined,
  t: RelativeTimeTranslator,
): string {
  if (!isoString) return t('assetPatchStatusSection.relativeTime.never');

  const date = new Date(isoString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMinutes = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffMinutes < 1) {
    return t('assetPatchStatusSection.relativeTime.justNow');
  } else if (diffMinutes < 60) {
    return t('assetPatchStatusSection.relativeTime.minutesAgo', { count: diffMinutes });
  } else if (diffHours < 24) {
    return t('assetPatchStatusSection.relativeTime.hoursAgo', { count: diffHours });
  } else if (diffDays < 7) {
    return t('assetPatchStatusSection.relativeTime.daysAgo', { count: diffDays });
  } else {
    return date.toLocaleDateString();
  }
}

/**
 * Get patch data from asset extension
 */
function getPatchData(asset: Asset): {
  pendingOsPatches: number;
  pendingSoftwarePatches: number;
  failedPatches: number;
  lastPatchScan: string | null;
  antivirusStatus: string | null;
  antivirusProduct: string | null;
} | null {
  // Check if this is a workstation or server
  const extension = asset.workstation || asset.server;

  if (!extension) {
    return null;
  }

  const ext = extension as WorkstationAsset | ServerAsset;

  // Use granular fields if available, otherwise fall back to total
  const pendingOsPatches = ext.pending_os_patches ?? Math.floor((ext.pending_patches || 0) * 0.6);
  const pendingSoftwarePatches = ext.pending_software_patches ?? Math.floor((ext.pending_patches || 0) * 0.4);

  return {
    pendingOsPatches,
    pendingSoftwarePatches,
    failedPatches: ext.failed_patches || 0,
    lastPatchScan: ext.last_patch_scan_at || null,
    antivirusStatus: ext.antivirus_status || null,
    antivirusProduct: ext.antivirus_product || null,
  };
}

function getComplianceStatus(
  patchData: ReturnType<typeof getPatchData>,
  t: RelativeTimeTranslator,
): {
  status: 'compliant' | 'warning' | 'critical';
  label: string;
  color: string;
} {
  if (!patchData) {
    return {
      status: 'warning',
      label: t('assetPatchStatusSection.compliance.unknown'),
      color: 'text-gray-600 bg-gray-500/15',
    };
  }

  const totalPending = patchData.pendingOsPatches + patchData.pendingSoftwarePatches;

  if (patchData.failedPatches > 0) {
    return {
      status: 'critical',
      label: t('assetPatchStatusSection.compliance.actionRequired'),
      color: 'text-red-600 bg-red-500/15',
    };
  } else if (totalPending > 10) {
    return {
      status: 'warning',
      label: t('assetPatchStatusSection.compliance.updatesAvailable'),
      color: 'text-amber-600 bg-amber-500/15',
    };
  } else if (totalPending > 0) {
    return {
      status: 'warning',
      label: t('assetPatchStatusSection.compliance.minorUpdates'),
      color: 'text-blue-600 bg-blue-500/15',
    };
  }

  return {
    status: 'compliant',
    label: t('assetPatchStatusSection.compliance.upToDate'),
    color: 'text-emerald-600 bg-emerald-500/15',
  };
}

/**
 * Asset Patch Status Section
 */
export function AssetPatchStatusSection({ asset, className = '' }: AssetPatchStatusSectionProps) {
  const { t } = useTranslation('msp/assets');
  const [isExpanded, setIsExpanded] = useState(true);

  // Only render for workstations and servers that are RMM-managed
  if (!asset.rmm_provider || !asset.rmm_device_id) {
    return null;
  }

  if (asset.asset_type !== 'workstation' && asset.asset_type !== 'server') {
    return null;
  }

  const patchData = getPatchData(asset);

  if (!patchData) {
    return null;
  }

  const compliance = getComplianceStatus(patchData, t);
  const totalPending = patchData.pendingOsPatches + patchData.pendingSoftwarePatches;

  return (
    <div className={`bg-[rgb(var(--color-card))] rounded-lg border border-[rgb(var(--color-border-200))] ${className}`}>
      {/* Header */}
      <button
        className="w-full flex items-center justify-between p-tile text-left hover:bg-[rgb(var(--color-border-100))]"
        onClick={() => setIsExpanded(!isExpanded)}
      >
        <div className="flex items-center gap-toolbar">
          <Shield className={`h-5 w-5 ${
            compliance.status === 'compliant' ? 'text-emerald-500' :
            compliance.status === 'warning' ? 'text-amber-500' : 'text-red-500'
          }`} />
          <span className="font-medium">{t('assetPatchStatusSection.heading')}</span>
          <span className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded-full ${compliance.color}`}>
            {compliance.label}
          </span>
        </div>
        {isExpanded ? (
          <ChevronUp className="h-4 w-4 text-gray-400" />
        ) : (
          <ChevronDown className="h-4 w-4 text-gray-400" />
        )}
      </button>

      {/* Content */}
      {isExpanded && (
        <div className="border-t border-[rgb(var(--color-border-200))] p-tile">
          <div className="grid grid-cols-2 gap-block">
            {/* OS Patches */}
            <div className="flex items-start gap-block">
              <div className={`p-2 rounded-lg ${
                patchData.pendingOsPatches > 0 ? 'bg-amber-500/15' : 'bg-emerald-500/15'
              }`}>
                {patchData.pendingOsPatches > 0 ? (
                  <AlertCircle className="h-4 w-4 text-amber-600" />
                ) : (
                  <CheckCircle className="h-4 w-4 text-emerald-600" />
                )}
              </div>
              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{t('assetPatchStatusSection.labels.osPatches')}</p>
                <p className="text-lg font-semibold text-[rgb(var(--color-text-900))]">{patchData.pendingOsPatches}</p>
                <p className="text-xs text-gray-500">{t('assetPatchStatusSection.labels.pending')}</p>
              </div>
            </div>

            {/* Software Patches */}
            <div className="flex items-start gap-block">
              <div className={`p-2 rounded-lg ${
                patchData.pendingSoftwarePatches > 0 ? 'bg-blue-500/15' : 'bg-emerald-500/15'
              }`}>
                {patchData.pendingSoftwarePatches > 0 ? (
                  <AlertCircle className="h-4 w-4 text-blue-600" />
                ) : (
                  <CheckCircle className="h-4 w-4 text-emerald-600" />
                )}
              </div>
              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{t('assetPatchStatusSection.labels.software')}</p>
                <p className="text-lg font-semibold text-[rgb(var(--color-text-900))]">{patchData.pendingSoftwarePatches}</p>
                <p className="text-xs text-gray-500">{t('assetPatchStatusSection.labels.pending')}</p>
              </div>
            </div>

            {/* Failed Patches */}
            {patchData.failedPatches > 0 && (
              <div className="flex items-start gap-block">
                <div className="p-2 rounded-lg bg-red-500/15">
                  <AlertCircle className="h-4 w-4 text-red-600" />
                </div>
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{t('assetPatchStatusSection.labels.failed')}</p>
                  <p className="text-lg font-semibold text-destructive">{patchData.failedPatches}</p>
                  <p className="text-xs text-gray-500">{t('assetPatchStatusSection.labels.patches')}</p>
                </div>
              </div>
            )}

            {/* Last Scan */}
            <div className="flex items-start gap-block">
              <div className="p-2 rounded-lg bg-gray-500/15">
                <Clock className="h-4 w-4 text-gray-600" />
              </div>
              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{t('assetPatchStatusSection.labels.lastScan')}</p>
                <p className="text-sm font-medium text-[rgb(var(--color-text-900))]">
                  {formatRelativeTime(patchData.lastPatchScan, t)}
                </p>
              </div>
            </div>
          </div>

          {/* Antivirus Status */}
          {patchData.antivirusProduct && (
            <div className="mt-block pt-block border-t border-[rgb(var(--color-border-100))]">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-toolbar">
                  <Shield className={`h-4 w-4 ${
                    patchData.antivirusStatus === 'good' || patchData.antivirusStatus === 'active'
                      ? 'text-emerald-500'
                      : 'text-amber-500'
                  }`} />
                  <span className="text-sm font-medium text-[rgb(var(--color-text-700))]">{patchData.antivirusProduct}</span>
                </div>
                <span className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded-full ${
                  patchData.antivirusStatus === 'good' || patchData.antivirusStatus === 'active'
                    ? 'bg-emerald-500/15 text-emerald-600'
                    : 'bg-amber-500/15 text-amber-600'
                }`}>
                  {patchData.antivirusStatus || t('assetPatchStatusSection.compliance.unknown')}
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default AssetPatchStatusSection;
