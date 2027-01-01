'use client';

import { useAssetStatusLabel } from '../lib/assetStatus';
import React from 'react';
import { useSearchParams } from 'next/navigation';
import { assetListHref, withReturnFilters } from '../lib/returnFilters';
import { Card } from '@alga-psa/ui/components/Card';
import type { Asset, AssetMaintenanceReport, AssetRelationship, NetworkDeviceAsset } from '@alga-psa/types';
import { getAssetMaintenanceReport } from '../actions/assetActions';
import { unwrapAssetActionResult } from '../actions/assetActionErrors';
import { Button } from '@alga-psa/ui/components/Button';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import Spinner from '@alga-psa/ui/components/Spinner';
import Link from 'next/link';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import { useRegisterUIComponent } from '@alga-psa/ui/ui-reflection/useRegisterUIComponent';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { formatCpuSummary } from '../lib/extensionDisplay';
import {
  Edit,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Monitor,
  Network,
  Server,
  HardDrive,
  Cpu,
  CircuitBoard,
  Wifi,
  Gauge,
  Power,
  Database,
  Cloud,
  Signal,
  Palette,
  RotateCw,
  Router,
  Shield,
  Radio,
  Scale,
  Smartphone as PhoneIcon,
  AppWindow,
  Printer,
  FileStack,
  Layers,
  Fingerprint
} from 'lucide-react';
import CreateTicketFromAssetButton from './CreateTicketFromAssetButton';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import DeleteAssetButton from './DeleteAssetButton';
import { Badge } from '@alga-psa/ui/components/Badge';

interface AssetDetailsProps {
  asset: Asset;
  maintenanceReport?: AssetMaintenanceReport | null;
}

export default function AssetDetails({ asset, maintenanceReport: initialMaintenanceReport }: AssetDetailsProps) {
  const returnFilters = useSearchParams()?.get('returnFilters') ?? null;
  const { t } = useTranslation('msp/assets');
  const notProvided = t('assetDetailDrawer.typeDetails.notProvided', { defaultValue: 'Not provided' });
  const { renderDocuments } = useDocumentsCrossFeature();
  useRegisterUIComponent({
    id: 'asset-details',
    type: 'container',
    label: t('assetDetails.title', { defaultValue: 'Asset details' })
  });

  const [maintenanceReport, setMaintenanceReport] = React.useState<AssetMaintenanceReport | null>(initialMaintenanceReport || null);
  const [isLoading, setIsLoading] = React.useState(!initialMaintenanceReport);

  const formatLabel = (value: string) =>
    value.replace(/_/g, ' ').replace(/^./, (match) => match.toUpperCase());

  const getAssetStatusLabel = useAssetStatusLabel();

  const getDeviceTypeLabel = (deviceType: NetworkDeviceAsset['device_type']) =>
    t(`assetDetails.deviceTypes.${deviceType}`, { defaultValue: formatLabel(deviceType) });

  const getRelationshipLabel = (relationshipType: AssetRelationship['relationship_type']) =>
    t(`assetDetails.relationshipTypes.${relationshipType}`, {
      defaultValue: formatLabel(relationshipType)
    });

  React.useEffect(() => {
    if (initialMaintenanceReport) {
      setMaintenanceReport(initialMaintenanceReport);
      setIsLoading(false);
      return;
    }

    const loadMaintenanceReport = async () => {
      try {
        const report = unwrapAssetActionResult(await getAssetMaintenanceReport(asset.asset_id));
        setMaintenanceReport(report);
      } catch (error) {
        console.error('Error loading maintenance report:', error);
      } finally {
        setIsLoading(false);
      }
    };

    loadMaintenanceReport();
  }, [asset.asset_id, initialMaintenanceReport]);

  const getNetworkDeviceIcon = (deviceType: NetworkDeviceAsset['device_type']) => {
    switch (deviceType) {
      case 'switch': return <Network className="h-8 w-8" />;
      case 'router': return <Router className="h-8 w-8" />;
      case 'firewall': return <Shield className="h-8 w-8" />;
      case 'access_point': return <Radio className="h-8 w-8" />;
      case 'load_balancer': return <Scale className="h-8 w-8" />;
      default: return <Network className="h-8 w-8" />;
    }
  };

  const renderBasicInfo = () => (
    <div {...withDataAutomationId({ id: 'basic-info-grid' })} className="grid grid-cols-2 md:grid-cols-4 gap-block">
      <div {...withDataAutomationId({ id: 'asset-status-info' })}>
        <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
          {t('assetDetails.fields.status', { defaultValue: 'Status' })}
        </div>
        <Badge variant={
          asset.status === 'active' ? 'success' :
          asset.status === 'inactive' ? 'default-muted' :
          'warning'
        }>
          {getAssetStatusLabel(asset.status)}
        </Badge>
      </div>
      <div {...withDataAutomationId({ id: 'asset-serial-info' })}>
        <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
          {t('assetDetails.fields.serialNumber', { defaultValue: 'Serial number' })}
        </div>
        <div className="text-sm">
          {asset.serial_number || t('assetDetails.empty.notSpecified', { defaultValue: 'Not specified' })}
        </div>
      </div>
      <div {...withDataAutomationId({ id: 'asset-location-info' })}>
        <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
          {t('assetDetails.fields.location', { defaultValue: 'Location' })}
        </div>
        <div className="text-sm">
          {asset.location || t('assetDetails.empty.notSpecified', { defaultValue: 'Not specified' })}
        </div>
      </div>
      <div {...withDataAutomationId({ id: 'asset-client-info' })}>
        <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
          {t('assetDetails.fields.client', { defaultValue: 'Client' })}
        </div>
        <div className="text-sm">
          {asset.client?.client_name || t('assetDetails.empty.unassigned', { defaultValue: 'Unassigned' })}
        </div>
      </div>
      {asset.purchase_date && (
        <div {...withDataAutomationId({ id: 'asset-purchase-date-info' })}>
          <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetDetails.fields.purchaseDate', { defaultValue: 'Purchase date' })}
          </div>
          <div className="text-sm">{new Date(asset.purchase_date).toLocaleDateString()}</div>
        </div>
      )}
      {asset.warranty_end_date && (
        <div {...withDataAutomationId({ id: 'asset-warranty-info' })}>
          <div className="text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetDetails.fields.warrantyEnd', { defaultValue: 'Warranty end' })}
          </div>
          <div className={`text-sm ${new Date(asset.warranty_end_date) < new Date() ? 'text-red-600' : ''}`}>
            {new Date(asset.warranty_end_date).toLocaleDateString()}
          </div>
        </div>
      )}
    </div>
  );

  const renderTypeSpecificDetails = () => {
    if (asset.workstation) {
      return (
        <div {...withDataAutomationId({ id: 'workstation-details' })} className="space-y-block">
          <div className="flex items-center gap-toolbar mb-head">
            <Monitor className="h-16 w-16 text-primary-500" />
            <div>
              <div className="text-xl font-medium">
                {t('assetDetails.sections.workstation', { defaultValue: 'Workstation details' })}
              </div>
              <div className="text-sm text-muted-foreground">{asset.workstation.os_type} {asset.workstation.os_version}</div>
            </div>
          </div>
          <div {...withDataAutomationId({ id: 'workstation-specs-grid' })} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-block">
            <Card {...withDataAutomationId({ id: 'workstation-cpu-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Cpu className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.cpu', { defaultValue: 'CPU' })}
                  </div>
                  <div className="text-sm">{formatCpuSummary(asset.workstation.cpu_model, asset.workstation.cpu_cores) ?? notProvided}</div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'workstation-ram-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <CircuitBoard className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.ram', { defaultValue: 'RAM' })}
                  </div>
                  <div className="text-sm">{asset.workstation.ram_gb != null ? `${asset.workstation.ram_gb}GB` : notProvided}</div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'workstation-storage-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <HardDrive className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.storage', { defaultValue: 'Storage' })}
                  </div>
                  <div className="text-sm">{asset.workstation.storage_type} - {asset.workstation.storage_capacity_gb != null ? `${asset.workstation.storage_capacity_gb}GB` : notProvided}</div>
                </div>
              </div>
            </Card>
            {asset.workstation.gpu_model && (
              <Card {...withDataAutomationId({ id: 'workstation-gpu-card' })} className="p-card">
                <div className="flex gap-toolbar items-center">
                  <Monitor className="h-6 w-6 text-primary-400" />
                  <div>
                    <div className="text-sm font-medium">
                      {t('assetDetails.fields.gpu', { defaultValue: 'GPU' })}
                    </div>
                    <div className="text-sm">{asset.workstation.gpu_model}</div>
                  </div>
                </div>
              </Card>
            )}
            <Card {...withDataAutomationId({ id: 'workstation-login-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Clock className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.lastLogin', { defaultValue: 'Last login' })}
                  </div>
                  <div className="text-sm">
                    {asset.workstation.last_login
                      ? new Date(asset.workstation.last_login).toLocaleString()
                      : t('assetDetails.empty.never', { defaultValue: 'Never' })}
                  </div>
                </div>
              </div>
            </Card>
          </div>
        </div>
      );
    }

    if (asset.network_device) {
      return (
        <div {...withDataAutomationId({ id: 'network-device-details' })} className="space-y-block">
          <div className="flex items-center gap-toolbar mb-head">
            {getNetworkDeviceIcon(asset.network_device.device_type)}
            <div>
              <div className="text-xl font-medium">
                {t('assetDetails.sections.networkDevice', { defaultValue: 'Network device details' })}
              </div>
              <div className="text-sm text-muted-foreground">
                {getDeviceTypeLabel(asset.network_device.device_type)}
              </div>
            </div>
          </div>
          <div {...withDataAutomationId({ id: 'network-device-specs-grid' })} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-block">
            <Card {...withDataAutomationId({ id: 'network-device-ip-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Signal className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.managementIp', { defaultValue: 'Management IP' })}
                  </div>
                  <div className="text-sm">{asset.network_device.management_ip}</div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'network-device-ports-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Layers className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.portCount', { defaultValue: 'Port count' })}
                  </div>
                  <div className="text-sm">{asset.network_device.port_count ?? notProvided}</div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'network-device-power-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Power className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.powerDraw', { defaultValue: 'Power draw' })}
                  </div>
                  <div className="text-sm">{asset.network_device.power_draw_watts != null ? `${asset.network_device.power_draw_watts}W` : notProvided}</div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'network-device-firmware-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <RotateCw className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.firmwareVersion', { defaultValue: 'Firmware version' })}
                  </div>
                  <div className="text-sm">{asset.network_device.firmware_version}</div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'network-device-poe-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Power className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.poeSupport', { defaultValue: 'PoE support' })}
                  </div>
                  <div className="text-sm">
                    {asset.network_device.supports_poe
                      ? t('common.yes', { defaultValue: 'Yes' })
                      : t('common.no', { defaultValue: 'No' })}
                  </div>
                </div>
              </div>
            </Card>
          </div>
        </div>
      );
    }

    if (asset.server) {
      return (
        <div {...withDataAutomationId({ id: 'server-details' })} className="space-y-block">
          <div className="flex items-center gap-toolbar mb-head">
            <Server className="h-16 w-16 text-primary-500" />
            <div>
              <div className="text-xl font-medium">
                {t('assetDetails.sections.server', { defaultValue: 'Server details' })}
              </div>
              <div className="text-sm text-muted-foreground">{asset.server.os_type} {asset.server.os_version}</div>
            </div>
          </div>
          <div {...withDataAutomationId({ id: 'server-specs-grid' })} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-block">
            <Card {...withDataAutomationId({ id: 'server-cpu-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Cpu className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.cpu', { defaultValue: 'CPU' })}
                  </div>
                  <div className="text-sm">{formatCpuSummary(asset.server.cpu_model, asset.server.cpu_cores) ?? notProvided}</div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'server-ram-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <CircuitBoard className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.ram', { defaultValue: 'RAM' })}
                  </div>
                  <div className="text-sm">{asset.server.ram_gb != null ? `${asset.server.ram_gb}GB` : notProvided}</div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'server-type-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Cloud className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.type', { defaultValue: 'Type' })}
                  </div>
                  <div className="text-sm">
                    {asset.server.is_virtual
                      ? t('assetDetails.values.virtual', { defaultValue: 'Virtual' })
                      : t('assetDetails.values.physical', { defaultValue: 'Physical' })}
                  </div>
                </div>
              </div>
            </Card>
            {asset.server.hypervisor && (
              <Card {...withDataAutomationId({ id: 'server-hypervisor-card' })} className="p-card">
                <div className="flex gap-toolbar items-center">
                  <Database className="h-6 w-6 text-primary-400" />
                  <div>
                    <div className="text-sm font-medium">
                      {t('assetDetails.fields.hypervisor', { defaultValue: 'Hypervisor' })}
                    </div>
                    <div className="text-sm">{asset.server.hypervisor}</div>
                  </div>
                </div>
              </Card>
            )}
            {asset.server.primary_ip && (
              <Card {...withDataAutomationId({ id: 'server-ip-card' })} className="p-card">
                <div className="flex gap-toolbar items-center">
                  <Network className="h-6 w-6 text-primary-400" />
                  <div>
                    <div className="text-sm font-medium">
                      {t('assetDetails.fields.primaryIp', { defaultValue: 'Primary IP' })}
                    </div>
                    <div className="text-sm">{asset.server.primary_ip}</div>
                  </div>
                </div>
              </Card>
            )}
          </div>
        </div>
      );
    }

    if (asset.mobile_device) {
      return (
        <div {...withDataAutomationId({ id: 'mobile-device-details' })} className="space-y-block">
          <div className="flex items-center gap-toolbar mb-head">
            <PhoneIcon className="h-16 w-16 text-primary-500" />
            <div>
              <div className="text-xl font-medium">
                {t('assetDetails.sections.mobileDevice', { defaultValue: 'Mobile device details' })}
              </div>
              <div className="text-sm text-muted-foreground">{asset.mobile_device.model}</div>
            </div>
          </div>
          <div {...withDataAutomationId({ id: 'mobile-device-specs-grid' })} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-block">
            <Card {...withDataAutomationId({ id: 'mobile-device-os-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <AppWindow className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.operatingSystem', { defaultValue: 'Operating system' })}
                  </div>
                  <div className="text-sm">{asset.mobile_device.os_type} {asset.mobile_device.os_version}</div>
                </div>
              </div>
            </Card>
            {asset.mobile_device.imei && (
              <Card {...withDataAutomationId({ id: 'mobile-device-imei-card' })} className="p-card">
                <div className="flex gap-toolbar items-center">
                  <Fingerprint className="h-6 w-6 text-primary-400" />
                  <div>
                    <div className="text-sm font-medium">
                      {t('assetDetails.fields.imei', { defaultValue: 'IMEI' })}
                    </div>
                    <div className="text-sm">{asset.mobile_device.imei}</div>
                  </div>
                </div>
              </Card>
            )}
            {asset.mobile_device.phone_number && (
              <Card {...withDataAutomationId({ id: 'mobile-device-phone-card' })} className="p-card">
                <div className="flex gap-toolbar items-center">
                  <PhoneIcon className="h-6 w-6 text-primary-400" />
                  <div>
                    <div className="text-sm font-medium">
                      {t('assetDetails.fields.phoneNumber', { defaultValue: 'Phone number' })}
                    </div>
                    <div className="text-sm"><PhoneText value={asset.mobile_device.phone_number} /></div>
                  </div>
                </div>
              </Card>
            )}
            {asset.mobile_device.carrier && (
              <Card {...withDataAutomationId({ id: 'mobile-device-carrier-card' })} className="p-card">
                <div className="flex gap-toolbar items-center">
                  <Signal className="h-6 w-6 text-primary-400" />
                  <div>
                    <div className="text-sm font-medium">
                      {t('assetDetails.fields.carrier', { defaultValue: 'Carrier' })}
                    </div>
                    <div className="text-sm">{asset.mobile_device.carrier}</div>
                  </div>
                </div>
              </Card>
            )}
            <Card {...withDataAutomationId({ id: 'mobile-device-supervision-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Shield className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.supervisionStatus', { defaultValue: 'Supervision status' })}
                  </div>
                  <div className="text-sm">
                    {asset.mobile_device.is_supervised
                      ? t('assetDetails.values.supervised', { defaultValue: 'Supervised' })
                      : t('assetDetails.values.unsupervised', { defaultValue: 'Unsupervised' })}
                  </div>
                </div>
              </div>
            </Card>
          </div>
        </div>
      );
    }

    if (asset.printer) {
      return (
        <div {...withDataAutomationId({ id: 'printer-details' })} className="space-y-block">
          <div className="flex items-center gap-toolbar mb-head">
            <Printer className="h-16 w-16 text-primary-500" />
            <div>
              <div className="text-xl font-medium">
                {t('assetDetails.sections.printer', { defaultValue: 'Printer details' })}
              </div>
              <div className="text-sm text-muted-foreground">{asset.printer.model}</div>
            </div>
          </div>
          <div {...withDataAutomationId({ id: 'printer-specs-grid' })} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-block">
            {asset.printer.ip_address && (
              <Card {...withDataAutomationId({ id: 'printer-ip-card' })} className="p-card">
                <div className="flex gap-toolbar items-center">
                  <Network className="h-6 w-6 text-primary-400" />
                  <div>
                    <div className="text-sm font-medium">
                      {t('assetDetails.fields.ipAddress', { defaultValue: 'IP address' })}
                    </div>
                    <div className="text-sm">{asset.printer.ip_address}</div>
                  </div>
                </div>
              </Card>
            )}
            <Card {...withDataAutomationId({ id: 'printer-network-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Wifi className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.networkPrinter', { defaultValue: 'Network printer' })}
                  </div>
                  <div className="text-sm">
                    {asset.printer.is_network_printer
                      ? t('common.yes', { defaultValue: 'Yes' })
                      : t('common.no', { defaultValue: 'No' })}
                  </div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'printer-color-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <Palette className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.colorSupport', { defaultValue: 'Color support' })}
                  </div>
                  <div className="text-sm">
                    {asset.printer.supports_color
                      ? t('common.yes', { defaultValue: 'Yes' })
                      : t('common.no', { defaultValue: 'No' })}
                  </div>
                </div>
              </div>
            </Card>
            <Card {...withDataAutomationId({ id: 'printer-duplex-card' })} className="p-card">
              <div className="flex gap-toolbar items-center">
                <FileStack className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.duplexSupport', { defaultValue: 'Duplex support' })}
                  </div>
                  <div className="text-sm">
                    {asset.printer.supports_duplex
                      ? t('common.yes', { defaultValue: 'Yes' })
                      : t('common.no', { defaultValue: 'No' })}
                  </div>
                </div>
              </div>
            </Card>
            {asset.printer.monthly_duty_cycle && (
              <Card {...withDataAutomationId({ id: 'printer-duty-cycle-card' })} className="p-card">
                <div className="flex gap-toolbar items-center">
                <Gauge className="h-6 w-6 text-primary-400" />
                <div>
                  <div className="text-sm font-medium">
                    {t('assetDetails.fields.monthlyDutyCycle', { defaultValue: 'Monthly duty cycle' })}
                  </div>
                  <div className="text-sm">
                    {asset.printer.monthly_duty_cycle.toLocaleString()} {t('assetDetails.values.pagesUnit', { defaultValue: 'pages' })}
                  </div>
                  </div>
                </div>
              </Card>
            )}
          </div>
        </div>
      );
    }

    return (
      <p>
        {t('assetDetails.empty.noAdditionalDetails', { defaultValue: 'No additional details available' })}
      </p>
    );
  };

  const renderMaintenanceSummary = () => {
    if (isLoading || !maintenanceReport) return null;

    return (
      <div {...withDataAutomationId({ id: 'maintenance-summary-grid' })} className="grid grid-cols-1 md:grid-cols-3 gap-block">
        <Card {...withDataAutomationId({ id: 'active-schedules-card' })} className="p-card">
          <div className="flex justify-between items-center">
            <div>
              <div className="text-sm text-muted-foreground font-medium">
                {t('assetDetails.maintenance.activeSchedules', { defaultValue: 'Active schedules' })}
              </div>
              <div className="text-2xl font-medium">{maintenanceReport.active_schedules}</div>
            </div>
            <CheckCircle2 className="h-8 w-8 text-green-500" />
          </div>
        </Card>

        <Card {...withDataAutomationId({ id: 'overdue-maintenance-card' })} className="p-card">
          <div className="flex justify-between items-center">
            <div>
              <div className="text-sm text-muted-foreground font-medium">
                {t('assetDetails.maintenance.overdue', { defaultValue: 'Overdue' })}
              </div>
              <div className="text-2xl font-medium text-amber-600">
                {maintenanceReport.completed_maintenances}
              </div>
            </div>
            <AlertTriangle className="h-8 w-8 text-amber-500" />
          </div>
        </Card>

        <Card {...withDataAutomationId({ id: 'upcoming-maintenance-card' })} className="p-card">
          <div className="flex justify-between items-center">
            <div>
              <div className="text-sm text-muted-foreground font-medium">
                {t('assetDetails.maintenance.upcoming', { defaultValue: 'Upcoming' })}
              </div>
              <div className="text-2xl font-medium text-blue-600">
                {maintenanceReport.upcoming_maintenances}
              </div>
            </div>
            <Clock className="h-8 w-8 text-blue-500" />
          </div>
        </Card>
      </div>
    );
  };

  const renderRelatedAssets = () => {
    if (!asset.relationships || asset.relationships.length === 0) {
      return (
        <Card {...withDataAutomationId({ id: 'no-related-assets' })} className="p-card">
          <p className="text-muted-foreground">
            {t('assetDetails.empty.noRelatedAssets', { defaultValue: 'No related assets found' })}
          </p>
        </Card>
      );
    }

    return (
      <Card {...withDataAutomationId({ id: 'related-assets-card' })} className="p-card">
        <div className="text-lg font-medium mb-block">
          {t('assetDetails.sections.relatedAssets', { defaultValue: 'Related assets' })}
        </div>
        <div {...withDataAutomationId({ id: 'related-assets-list' })} className="space-y-board-card">
          {asset.relationships.map((rel: AssetRelationship): React.JSX.Element => (
            <div {...withDataAutomationId({ id: `related-asset-${rel.parent_asset_id}-${rel.child_asset_id}` })}
                 key={`${rel.parent_asset_id}-${rel.child_asset_id}`}
                 className="flex justify-between items-center p-2 bg-[rgb(var(--color-border-50))] rounded">
              <div>
                <div className="text-sm font-medium">
                  {getRelationshipLabel(rel.relationship_type)}
                </div>
                <div className="text-sm text-muted-foreground">
                  {rel.parent_asset_id === asset.asset_id
                    ? t('assetDetails.relationships.parentOf', { defaultValue: 'Parent of' })
                    : t('assetDetails.relationships.childOf', { defaultValue: 'Child of' })}{' '}
                  {rel.name}
                </div>
              </div>
              <Link
                {...withDataAutomationId({ id: `view-related-asset-${rel.parent_asset_id === asset.asset_id ? rel.child_asset_id : rel.parent_asset_id}` })}
                href={`/msp/assets/${rel.parent_asset_id === asset.asset_id ? rel.child_asset_id : rel.parent_asset_id}`}
                className="text-indigo-600 hover:text-indigo-700"
              >
                {t('common.actions.view', { defaultValue: 'View' })}
              </Link>
            </div>
          ))}
        </div>
      </Card>
    );
  };

  const tabContent = [
    {
      id: 'details',
      label: t('assetDetails.tabs.details', { defaultValue: 'Details' }),
      content: (
        <div {...withDataAutomationId({ id: 'details-tab-content' })} className="space-y-block">
          <Card {...withDataAutomationId({ id: 'basic-info-card' })} className="p-card">
            <div className="text-lg font-medium mb-block">
              {t('assetDetails.sections.basicInformation', { defaultValue: 'Basic information' })}
            </div>
            {renderBasicInfo()}
          </Card>

          <Card {...withDataAutomationId({ id: 'type-specific-details-card' })} className="p-card">
            {renderTypeSpecificDetails()}
          </Card>

          {renderMaintenanceSummary()}
        </div>
      )
    },
    {
      id: 'related-assets',
      label: t('assetDetails.tabs.relatedAssets', { defaultValue: 'Related assets' }),
      content: renderRelatedAssets()
    },
    {
      id: 'documents',
      label: t('assetDetails.tabs.documents', { defaultValue: 'Documents' }),
      content: (
        <Card {...withDataAutomationId({ id: 'documents-card' })} className="p-card">
          {renderDocuments({
            id: 'documents',
            documents: [],
            gridColumns: 3,
            userId: asset.tenant,
            entityId: asset.asset_id,
            entityType: 'asset',
            isLoading: false,
          })}
        </Card>
      )
    }
  ];

  return (
    <div {...withDataAutomationId({ id: 'asset-details-container' })} className="max-w-4xl mx-auto bg-[rgb(var(--color-border-50))] p-tile">
      <div {...withDataAutomationId({ id: 'asset-details-header' })} className="flex justify-between items-center mb-head">
        <div {...withDataAutomationId({ id: 'asset-title' })}>
          <h2 className="text-2xl font-semibold">{asset.name}</h2>
          <p className="text-sm text-muted-foreground">
            {t('assetDetails.assetTag', { defaultValue: 'Asset tag: {{tag}}', tag: asset.asset_tag })}
          </p>
        </div>
        <div {...withDataAutomationId({ id: 'asset-actions' })} className="flex gap-toolbar">
          <CreateTicketFromAssetButton asset={asset} />
          <Link href={withReturnFilters(`/msp/assets/${asset.asset_id}/edit`, returnFilters)}>
            <Button {...withDataAutomationId({ id: 'edit-asset-button' })} variant="outline" className="flex items-center gap-toolbar">
              <Edit className="h-4 w-4" />
              {t('common.actions.edit', { defaultValue: 'Edit' })}
            </Button>
          </Link>
          <DeleteAssetButton
            assetId={asset.asset_id}
            assetName={asset.name}
            redirectTo={assetListHref(returnFilters)}
          />
        </div>
      </div>

      <div className="relative">
        {isLoading && (
          <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center rounded-lg bg-[rgb(var(--color-card))]/70 backdrop-blur-sm">
            <Spinner size="md" className="text-primary-500" />
            <p className="text-sm mt-2 text-[rgb(var(--color-text-600))]">
              {t('assetDetails.loading.details', { defaultValue: 'Loading details...' })}
            </p>
          </div>
        )}
        <CustomTabs
          tabs={tabContent.map((tab) => ({
            ...tab,
            content: isLoading ? renderTabSkeleton(tab.id) : tab.content,
          }))}
        />
      </div>
    </div>
  );
}

function renderTabSkeleton(tabId: string) {
  const rows = Array.from({ length: tabId === 'documents' ? 6 : 4 });
  return (
    <div className="space-y-block">
      {rows.map((_, index) => (
        <div key={`${tabId}-skeleton-${index}`} className="h-16 animate-pulse rounded-lg skeleton-fill" />
      ))}
    </div>
  );
}
