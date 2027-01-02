'use client';

import { Asset, type AssetStatusKind } from '@alga-psa/types';
import { Card } from '@alga-psa/ui/components/Card';
import { Badge } from '@alga-psa/ui/components/Badge';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { portalAssetStatusLabel, portalAssetStatusVariant } from './portalAssetStatus';

// Extension numerics are nullable ("unknown", never 0) — show that instead of a bare "null cores".
const formatCpu = (
  model: string | null | undefined,
  cores: number | null | undefined,
  t: (key: string, options: Record<string, unknown> & { defaultValue: string }) => string,
): string => {
  const trimmedModel = model?.trim() ?? '';
  if (cores == null) return trimmedModel || t('assets.details.notProvided', { defaultValue: 'Not provided' });
  return trimmedModel
    ? t('assets.details.cpuWithModel', { defaultValue: '{{model}} ({{count}} cores)', model: trimmedModel, count: cores })
    : t('assets.details.cpuCores', { defaultValue: '{{count}} cores', count: cores });
};

interface AssetDetailsProps {
  asset: Asset;
  /** The tenant's label for the asset's status, when the caller knows it. */
  statusLabel?: string;
  /** The status's lifecycle kind, which the badge tone follows. */
  statusKind?: AssetStatusKind;
  onCreateTicket?: (asset: Asset) => void;
}

export function AssetDetails({ asset, statusLabel, statusKind, onCreateTicket }: AssetDetailsProps) {
  const { t } = useTranslation('client-portal');
  const { formatDate } = useFormatters();
  // Helper function to format dates
  const formatAssetDate = (dateString: string | undefined) => {
    if (!dateString) return t('assets.details.notAvailable', { defaultValue: 'N/A' });
    return formatDate(dateString, {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
  };

  // Helper function to render extension data
  const renderExtensionData = () => {
    if (asset.workstation) {
      return (
        <div className="mt-block">
          <h3 className="text-sm font-medium text-gray-500">{t('assets.details.workstationTitle', { defaultValue: 'Workstation details' })}</h3>
          <div className="mt-head grid grid-cols-2 gap-block">
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.os', { defaultValue: 'OS' })}</p>
              <p className="mt-fact">{asset.workstation.os_type} {asset.workstation.os_version}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.cpu', { defaultValue: 'CPU' })}</p>
              <p className="mt-fact">{formatCpu(asset.workstation.cpu_model, asset.workstation.cpu_cores, t)}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.ram', { defaultValue: 'RAM' })}</p>
              <p className="mt-fact">{asset.workstation.ram_gb != null ? `${asset.workstation.ram_gb}GB` : t('assets.details.notProvided', { defaultValue: 'Not provided' })}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.storage', { defaultValue: 'Storage' })}</p>
              <p className="mt-fact">{asset.workstation.storage_capacity_gb != null ? `${asset.workstation.storage_type} ${asset.workstation.storage_capacity_gb}GB` : (asset.workstation.storage_type || t('assets.details.notProvided', { defaultValue: 'Not provided' }))}</p>
            </div>
          </div>
        </div>
      );
    }

    if (asset.network_device) {
      return (
        <div className="mt-block">
          <h3 className="text-sm font-medium text-gray-500">{t('assets.details.networkDeviceTitle', { defaultValue: 'Network device details' })}</h3>
          <div className="mt-head grid grid-cols-2 gap-block">
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.deviceType', { defaultValue: 'Device type' })}</p>
              <p className="mt-fact">{asset.network_device.device_type}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.ipAddress', { defaultValue: 'IP address' })}</p>
              <p className="mt-fact">{asset.network_device.management_ip}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.ports', { defaultValue: 'Ports' })}</p>
              <p className="mt-fact">{asset.network_device.port_count ?? t('assets.details.notProvided', { defaultValue: 'Not provided' })}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.firmware', { defaultValue: 'Firmware' })}</p>
              <p className="mt-fact">{asset.network_device.firmware_version}</p>
            </div>
          </div>
        </div>
      );
    }

    if (asset.server) {
      return (
        <div className="mt-block">
          <h3 className="text-sm font-medium text-gray-500">{t('assets.details.serverTitle', { defaultValue: 'Server details' })}</h3>
          <div className="mt-head grid grid-cols-2 gap-block">
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.os', { defaultValue: 'OS' })}</p>
              <p className="mt-fact">{asset.server.os_type} {asset.server.os_version}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.cpu', { defaultValue: 'CPU' })}</p>
              <p className="mt-fact">{formatCpu(asset.server.cpu_model, asset.server.cpu_cores, t)}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.ram', { defaultValue: 'RAM' })}</p>
              <p className="mt-fact">{asset.server.ram_gb != null ? `${asset.server.ram_gb}GB` : t('assets.details.notProvided', { defaultValue: 'Not provided' })}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.type', { defaultValue: 'Type' })}</p>
              <p className="mt-fact">{asset.server.is_virtual
                ? t('assets.details.virtual', { defaultValue: 'Virtual' })
                : t('assets.details.physical', { defaultValue: 'Physical' })}</p>
            </div>
          </div>
        </div>
      );
    }

    return null;
  };

  return (
    <div className="space-y-field">
      {/* Basic Information */}
      <Card>
        <div className="p-card">
          <h2 className="text-lg font-medium text-gray-900">{t('assets.details.basicInformation', { defaultValue: 'Basic information' })}</h2>
          <div className="mt-head grid grid-cols-2 gap-block">
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.assetTag', { defaultValue: 'Asset tag' })}</p>
              <p className="mt-fact">{asset.asset_tag}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.serialNumber', { defaultValue: 'Serial number' })}</p>
              <p className="mt-fact">{asset.serial_number || t('assets.details.notAvailable', { defaultValue: 'N/A' })}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.status', { defaultValue: 'Status' })}</p>
              {/* A div, not a p: Badge renders a div, and a div inside a p is
                  invalid markup that React reports as a hydration error. */}
              <div className="mt-fact">
                {/* A tenant's custom status must read as its label, never as
                    the "in_repair" slug the registry stores — and it must read
                    the same here as in the device list. */}
                <Badge variant={portalAssetStatusVariant(asset.status, statusKind)}>
                  {portalAssetStatusLabel(t, asset.status, statusLabel)}
                </Badge>
              </div>
            </div>
            <div>
              {/* FR-C6: contact name only — no assignment history, no cost. */}
              <p className="text-sm text-gray-500">
                {asset.group?.kind === 'shared_workspace'
                  ? t('assets.sharedWorkspaceLabel', 'Shared workspace')
                  : t('assets.columns.assignedTo', 'Assigned to')}
              </p>
              <p className="mt-fact">
                {asset.group?.kind === 'shared_workspace'
                  ? asset.group.name
                  : asset.contact_name || t('assets.unassigned', 'Unassigned')}
              </p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.location', { defaultValue: 'Location' })}</p>
              <p className="mt-fact">{asset.location || t('assets.details.notAvailable', { defaultValue: 'N/A' })}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.purchaseDate', { defaultValue: 'Purchase date' })}</p>
              <p className="mt-fact">{formatAssetDate(asset.purchase_date)}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">{t('assets.details.warrantyEndDate', { defaultValue: 'Warranty end date' })}</p>
              <p className="mt-fact">{formatAssetDate(asset.warranty_end_date)}</p>
            </div>
          </div>
        </div>
      </Card>

      {/* Extension Data — only render the card when we actually have type-specific details. */}
      {renderExtensionData() && (
        <Card>
          <div className="p-card">{renderExtensionData()}</div>
        </Card>
      )}

      {onCreateTicket && (
        <div className="flex justify-end">
          <CreateButton
            id="asset-details-create-ticket"
            variant="default"
            onClick={() => onCreateTicket(asset)}
            label={t('devices.createTicket', 'Add ticket')}
          />
        </div>
      )}
    </div>
  );
}
