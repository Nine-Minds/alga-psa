'use client';

import React, { useState, useEffect } from 'react';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { numberToText } from '@alga-psa/ui/lib/numberText';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { toast } from 'react-hot-toast';
import { createAsset } from '../actions/assetActions';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { AssetHolderField } from './checkouts/AssetHolderField';
import { applyAssetHolder, type AssetHolderSelection } from './checkouts/applyAssetHolder';
import { previewAssetNumber } from '../actions/assetNumberingActions';
import { unwrapAssetActionResult } from '../actions/assetActionErrors';
import { formatClientLocation } from '../lib/formatClientLocation';
import { parseMoneyToMinorUnits } from '../lib/money';
import { isBuiltinAssetTypeSlug, pickSchemaAttributes, validateAttributesAgainstSchema } from '../lib/assetTypeAttributes';
import { buildAssetTypeOptions, findCustomAssetType, useAssetTypeRegistry } from './shared/useAssetTypeOptions';
import { buildAssetStatusOptions, useAssetStatusRegistry } from './shared/useAssetStatusOptions';
import { CustomTypeFieldsPanel } from './shared/CustomTypeFieldsPanel';
import { AssetSpecSelect } from '@alga-psa/ui/components/BuiltinAssetSpecFields';
import type { CreateAssetRequest, IClientLocation, IContact } from '@alga-psa/types';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import {
  getClientContactsForAssets,
  getClientLocationsForAssets,
  getTenantOwnClientForAssets,
  getVendorOptionsForAssets,
} from '../actions/clientLookupActions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useQuickAddClient } from '@alga-psa/ui/context';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';

interface QuickAddAssetProps {
  clientId?: string;
  onAssetAdded: () => void;
  onClose?: () => void;
  defaultOpen?: boolean;
}

type NetworkDeviceType = 'switch' | 'router' | 'firewall' | 'access_point' | 'load_balancer';

interface FormData {
  name: string;
  asset_tag: string;
  asset_type: string;
  /** An asset_statuses slug (F020); no longer a closed union. */
  status: string;
  ownership: 'client' | 'msp';
  serial_number: string;
  location_id: string | null;
  contact_name_id: string | null;
  location: string;
  manufacturer: string;
  model: string;
  vendor_id: string | null;
  /** Typed as a decimal amount; converted to minor units on submit. */
  purchase_cost: number | undefined;
  order_number: string;
  workstation: {
    os_type: string;
    os_version: string;
  };
  network_device: {
    device_type: NetworkDeviceType;
    management_ip: string;
  };
  server: {
    os_type: string;
    os_version: string;
  };
  mobile_device: {
    os_type: string;
    model: string;
    is_supervised: boolean;
  };
  printer: {
    model: string;
  };
  // F309: custom-type schema field values, keyed by fields_schema key.
  // Kept across type switches so re-selecting a type restores its values.
  attributes: Record<string, unknown>;
}

export function QuickAddAsset({ clientId, onAssetAdded, onClose, defaultOpen = false }: QuickAddAssetProps) {
  const { t } = useTranslation('msp/assets');
  const { renderQuickAddClient } = useQuickAddClient();
  const [open, setOpen] = useState(defaultOpen);
  const [error, setError] = useState<string | null>(null);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [selectedClientId, setSelectedClientId] = useState<string | null>(clientId || null);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [automaticTag, setAutomaticTag] = useState(true);
  const [tagPreview, setTagPreview] = useState<string | null>(null);
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [isQuickAddClientOpen, setIsQuickAddClientOpen] = useState(false);
  const [clientLocations, setClientLocations] = useState<IClientLocation[]>([]);
  const [locationsLoading, setLocationsLoading] = useState(false);
  const [clientContacts, setClientContacts] = useState<IContact[]>([]);
  const [contactsLoading, setContactsLoading] = useState(false);
  const [attributeErrors, setAttributeErrors] = useState<Record<string, string>>({});
  const [vendors, setVendors] = useState<Array<{ vendor_id: string; vendor_name: string }>>([]);
  const [tenantOwnClient, setTenantOwnClient] = useState<{ client_id: string; client_name: string } | null>(null);
  const [tenantOwnClientLoading, setTenantOwnClientLoading] = useState(false);
  const [tenantOwnClientError, setTenantOwnClientError] = useState<string | null>(null);
  const vendorOptions: SelectOption[] = [
    { value: '', label: t('quickAddAsset.placeholders.noVendor', { defaultValue: 'No vendor' }) },
    ...vendors.map((vendor) => ({ value: vendor.vendor_id, label: vendor.vendor_name })),
  ];
  // F020: options come from the tenant's asset_statuses registry.
  const { statuses: assetStatuses } = useAssetStatusRegistry(open);
  const statusOptions: SelectOption[] = buildAssetStatusOptions(assetStatuses, t);
  // F308: type options come from the tenant registry (built-ins first with
  // their existing labels, then custom types by registry name).
  const registryEntries = useAssetTypeRegistry(open);
  const assetTypeOptions: SelectOption[] = buildAssetTypeOptions(registryEntries, t);

  const handleClose = () => {
    setOpen(false);
    onClose?.();
  };

  // Initialize with minimum required fields
  const [formData, setFormData] = useState<FormData>({
    name: '',
    asset_tag: '',
    asset_type: '',
    status: 'active',
    ownership: 'client',
    serial_number: '',
    location_id: null,
    contact_name_id: null,
    location: '',
    manufacturer: '',
    model: '',
    vendor_id: null,
    purchase_cost: undefined,
    order_number: '',
    // Type-specific fields will be added conditionally
    workstation: {
      os_type: '',
      os_version: ''
    },
    network_device: {
      device_type: 'switch',
      management_ip: ''
    },
    server: {
      os_type: '',
      os_version: ''
    },
    mobile_device: {
      os_type: '',
      model: '',
      is_supervised: false
    },
    printer: {
      model: ''
    },
    attributes: {}
  });

  const isMspOwned = formData.ownership === 'msp';
  const effectiveClientId = isMspOwned
    ? (tenantOwnClient?.client_id ?? null)
    : (clientId || selectedClientId);

  // S37 / F024: with `asset-checkout` on, the assignee field becomes a holder field saved through the checkout engine.
  // useFeatureFlag returns { enabled, loading, ... }; the object itself is always truthy.
  const assetCheckoutFlagState = useFeatureFlag('asset-checkout', { defaultValue: false });
  const assetCheckoutFlag = !assetCheckoutFlagState.loading && assetCheckoutFlagState.enabled;
  const [holder, setHolder] = useState<AssetHolderSelection>({ kind: 'contact', id: '' });
  const holderClientRef = React.useRef<string | null>(null);
  useEffect(() => {
    if (holderClientRef.current === (effectiveClientId ?? null)) return;
    holderClientRef.current = effectiveClientId ?? null;
    // A holder belonging to the previous client is invalid for the new one (users are not client-bound).
    setHolder((current) => (current.kind === 'user' ? current : { kind: current.kind, id: '' }));
  }, [effectiveClientId]);

  useEffect(() => {
    if (!open || !isMspOwned) {
      setTenantOwnClientError(null);
      setTenantOwnClientLoading(false);
      return;
    }

    let isMounted = true;
    setTenantOwnClientLoading(true);
    setTenantOwnClientError(null);

    void getTenantOwnClientForAssets()
      .then((ownClient) => {
        if (!isMounted) return;
        if (!ownClient) {
          setTenantOwnClient(null);
          setTenantOwnClientError(
            t('assetForm.errors.mspDefaultCompanyMissing', {
              defaultValue: 'No default company is configured for your organization. Set a default company in settings before saving an MSP-owned asset.',
            })
          );
          return;
        }
        setTenantOwnClient(ownClient);
        setTenantOwnClientError(null);
      })
      .catch((err) => {
        console.error('Error fetching tenant own client for MSP asset:', err);
        if (!isMounted) return;
        setTenantOwnClient(null);
        setTenantOwnClientError(
          err instanceof Error && err.message
            ? err.message
            : t('assetForm.errors.mspDefaultCompanyLoadFailed', {
                defaultValue: 'Unable to load your default company record.',
              })
        );
      })
      .finally(() => {
        if (isMounted) setTenantOwnClientLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, [open, isMspOwned, t]);

  useEffect(() => {
    let active = true;
    if (!open || !effectiveClientId || !automaticTag) { setTagPreview(null); return; }
    void previewAssetNumber(effectiveClientId)
      .then((preview) => { if (active) setTagPreview(preview.tag); })
      .catch(() => { if (active) setTagPreview(null); });
    return () => { active = false; };
  }, [open, effectiveClientId, automaticTag]);

  // Built-in entries may also define tenant-specific additional fields.
  const selectedTypeEntry = registryEntries?.find((entry) => entry.slug === formData.asset_type) ?? null;
  const customTypeFields = selectedTypeEntry?.fields_schema ?? [];

  useEffect(() => {
    if (defaultOpen) {
      setOpen(true);
    }
  }, [defaultOpen]);

  useEffect(() => {
    if (!open) return;
    let isMounted = true;
    void (async () => {
      try {
        const list = await getVendorOptionsForAssets(null);
        if (isMounted) setVendors(list);
      } catch (error) {
        // A missing supplier list must not block the quick add.
        console.error('Error fetching vendors:', error);
      }
    })();
    return () => {
      isMounted = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open || !effectiveClientId) {
      setClientLocations([]);
      return;
    }

    let isMounted = true;
    setLocationsLoading(true);
    (async () => {
      try {
        const locations = await getClientLocationsForAssets(effectiveClientId);
        if (!isMounted) return;
        setClientLocations(locations);
      } catch (error) {
        console.error('Error fetching client locations:', error);
        if (isMounted) setClientLocations([]);
      } finally {
        if (isMounted) setLocationsLoading(false);
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [open, effectiveClientId]);

  useEffect(() => {
    if (!open || !effectiveClientId) {
      setClientContacts([]);
      return;
    }

    let isMounted = true;
    setContactsLoading(true);
    (async () => {
      try {
        const contacts = await getClientContactsForAssets(effectiveClientId);
        if (!isMounted) return;
        setClientContacts(contacts);
      } catch (error) {
        console.error('Error fetching client contacts:', error);
        if (isMounted) setClientContacts([]);
      } finally {
        if (isMounted) setContactsLoading(false);
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [open, effectiveClientId]);

  const locationOptions: SelectOption[] = [
    ...clientLocations.map((location) => ({
      value: location.location_id,
      label: location.location_name || formatClientLocation(location),
    })),
    {
      value: 'custom',
      label: t('quickAddAsset.fields.customLocationOption', { defaultValue: 'Custom location' }),
    },
  ];

  const handleLocationSelect = (value: string) => {
    if (value === 'custom') {
      setFormData(prev => ({ ...prev, location_id: null }));
      return;
    }

    const location = clientLocations.find(loc => loc.location_id === value);
    if (!location) return;
    setFormData(prev => ({
      ...prev,
      location_id: location.location_id,
      location: formatClientLocation(location),
    }));
  };

  const validateForm = () => {
    const validationErrors: string[] = [];
    if (isMspOwned && tenantOwnClientError) {
      validationErrors.push(tenantOwnClientError);
    } else if (!effectiveClientId) {
      validationErrors.push(t('quickAddAsset.validation.client', { defaultValue: 'Client' }));
    }
    if (!formData.name.trim()) validationErrors.push(t('quickAddAsset.validation.assetName', { defaultValue: 'Asset name' }));
    if (!automaticTag && !formData.asset_tag.trim()) validationErrors.push(t('quickAddAsset.validation.assetTag', { defaultValue: 'Asset tag' }));
    if (!formData.asset_type) validationErrors.push(t('quickAddAsset.validation.assetType', { defaultValue: 'Asset type' }));
    return validationErrors;
  };

  const handleOwnershipChange = (nextOwnership: 'client' | 'msp') => {
    if (nextOwnership === formData.ownership) return;
    setFormData((prev) => ({
      ...prev,
      ownership: nextOwnership,
      location_id: null,
      contact_name_id: null,
      location: '',
    }));
    if (nextOwnership === 'client') {
      setTenantOwnClientError(null);
    }
    clearErrorIfSubmitted();
  };

  const clearErrorIfSubmitted = () => {
    if (hasAttemptedSubmit) {
      setError(null);
      setValidationErrors([]);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setHasAttemptedSubmit(true);

    // F309: required enforcement for custom-type schema fields.
    const attributeIssues = customTypeFields.length > 0
      ? validateAttributesAgainstSchema(customTypeFields, formData.attributes, { requireAll: true })
      : [];
    setAttributeErrors(Object.fromEntries(attributeIssues.map((issue) => [issue.key, issue.message])));

    const missingFields = [...validateForm(), ...attributeIssues.map((issue) => issue.message)];
    setValidationErrors(missingFields);
    if (missingFields.length > 0) {
      setError(null);
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      if (!formData.asset_type) {
        return; // This should never happen due to validation
      }

      if (!effectiveClientId) {
        return; // This should never happen due to validation
      }

      const assetData: CreateAssetRequest = {
        asset_type: formData.asset_type,
        client_id: effectiveClientId,
        asset_tag: automaticTag ? '' : formData.asset_tag,
        name: formData.name,
        status: formData.status,
        ownership: formData.ownership,
        location_id: formData.location_id,
        // F024: with the flag on the holder is saved through the checkout engine, never as a direct assignee write.
        contact_name_id: assetCheckoutFlag ? null : formData.contact_name_id,
        location: formData.location.trim() || undefined,
        serial_number: formData.serial_number || undefined,
        manufacturer: formData.manufacturer.trim() || null,
        model: formData.model.trim() || null,
        vendor_id: formData.vendor_id || null,
        purchase_cost: parseMoneyToMinorUnits(numberToText(formData.purchase_cost)),
        order_number: formData.order_number.trim() || null
      };

      // F309: custom-type schema values land in payload.attributes.
      if (customTypeFields.length > 0) {
        assetData.attributes = pickSchemaAttributes(customTypeFields, formData.attributes);
      }

      // Add type-specific data based on the selected type. Quick Add doesn't ask
      // for hardware numbers, so they are unknown (null), not 0 (alga0002283).
      switch (formData.asset_type) {
        case 'workstation':
          assetData.workstation = {
            os_type: formData.workstation.os_type,
            os_version: formData.workstation.os_version,
            cpu_model: '',
            cpu_cores: null,
            ram_gb: null,
            storage_type: '',
            storage_capacity_gb: null,
            installed_software: []
          };
          break;
        case 'network_device':
          assetData.network_device = {
            device_type: formData.network_device.device_type,
            management_ip: formData.network_device.management_ip,
            port_count: null,
            firmware_version: '',
            supports_poe: false,
            power_draw_watts: null,
            vlan_config: {},
            port_config: {}
          };
          break;
        case 'server':
          assetData.server = {
            os_type: formData.server.os_type,
            os_version: formData.server.os_version,
            cpu_model: '',
            cpu_cores: null,
            ram_gb: null,
            storage_config: [],
            is_virtual: false,
            network_interfaces: [],
            installed_services: []
          };
          break;
        case 'mobile_device':
          assetData.mobile_device = {
            os_type: formData.mobile_device.os_type,
            os_version: '',
            model: formData.mobile_device.model,
            is_supervised: formData.mobile_device.is_supervised,
            installed_apps: []
          };
          break;
        case 'printer':
          assetData.printer = {
            model: formData.printer.model,
            is_network_printer: false,
            supports_color: false,
            supports_duplex: false,
            supported_paper_types: [],
            supply_levels: {}
          };
          break;
      }

      const created = unwrapAssetActionResult(await createAsset(assetData));
      if (assetCheckoutFlag && holder.id) {
        // The asset exists now, so a refused checkout is reported without blocking or re-creating it.
        const holderResult = await applyAssetHolder(created.asset_id, null, holder);
        if (!holderResult.ok) {
          toast.error(t('quickAddAsset.errors.holderCheckoutFailed', {
            defaultValue: 'Asset created, but it could not be checked out: {{message}}',
            message: holderResult.message,
          }));
        }
      }
      setHolder({ kind: 'contact', id: '' });
      onAssetAdded();
      handleClose();
      // Reset form
      setFormData({
        name: '',
        asset_tag: '',
        asset_type: '',
        status: 'active',
        ownership: 'client',
        serial_number: '',
        manufacturer: '',
        model: '',
        vendor_id: null,
        purchase_cost: undefined,
        order_number: '',
        location_id: null,
        contact_name_id: null,
        location: '',
        workstation: { os_type: '', os_version: '' },
        network_device: { device_type: 'switch', management_ip: '' },
        server: { os_type: '', os_version: '' },
        mobile_device: { os_type: '', model: '', is_supervised: false },
        printer: { model: '' },
        attributes: {}
      });
      setAttributeErrors({});
      setAutomaticTag(true);
      if (!clientId) {
        setSelectedClientId(null);
      }
      setTenantOwnClientError(null);
      setHasAttemptedSubmit(false);
    } catch (error) {
      console.error('Error creating asset:', error);
      setError(error instanceof Error
        ? error.message
        : t('quickAddAsset.errors.createFailed', { defaultValue: 'Failed to create asset' }));
    } finally {
      setIsSubmitting(false);
    }
  };

  const renderTypeSpecificFields = () => {
    if (!formData.asset_type) return null;

    // F309: custom types render their fields_schema instead of the built-in
    // extension panels; values read/write formData.attributes[key].
    if (selectedTypeEntry && !selectedTypeEntry.is_builtin) {
      return (
        <CustomTypeFieldsPanel
          fields={customTypeFields}
          values={formData.attributes}
          errors={attributeErrors}
          onChange={(key, value) => {
            setFormData(prev => ({
              ...prev,
              attributes: { ...prev.attributes, [key]: value }
            }));
            setAttributeErrors(prev => {
              if (!(key in prev)) return prev;
              const { [key]: _removed, ...rest } = prev;
              return rest;
            });
            clearErrorIfSubmitted();
          }}
          idPrefix="quick-add-asset"
        />
      );
    }

    switch (formData.asset_type) {
      case 'workstation':
        return (
          <>
            <div {...withDataAutomationId({ id: 'workstation-os-type-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.osType', { defaultValue: 'OS type' })}
              </label>
              <AssetSpecSelect
                {...withDataAutomationId({ id: 'workstation-os-type-input' })}
                optionGroup="os"
                value={formData.workstation.os_type}
                onValueChange={(value) => setFormData(prev => ({
                  ...prev,
                  workstation: { ...prev.workstation, os_type: value }
                }))}
                placeholder={t('quickAddAsset.placeholders.workstationOsType', {
                  defaultValue: 'e.g., Windows, macOS, Linux'
                })}
              />
            </div>
            <div {...withDataAutomationId({ id: 'workstation-os-version-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.osVersion', { defaultValue: 'OS version' })}
              </label>
              <Input
                {...withDataAutomationId({ id: 'workstation-os-version-input' })}
                value={formData.workstation.os_version}
                onChange={(e) => setFormData(prev => ({
                  ...prev,
                  workstation: { ...prev.workstation, os_version: e.target.value }
                }))}
                placeholder={t('quickAddAsset.placeholders.workstationOsVersion', {
                  defaultValue: 'e.g., 11, Monterey, Ubuntu 22.04'
                })}
              />
            </div>
          </>
        );

      case 'network_device':
        return (
          <>
            <div {...withDataAutomationId({ id: 'network-device-type-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.deviceType', { defaultValue: 'Device type' })}
              </label>
              <AssetSpecSelect
                {...withDataAutomationId({ id: 'network-device-type-select' })}
                optionGroup="network"
                value={formData.network_device.device_type}
                onValueChange={(value) => setFormData(prev => ({
                  ...prev,
                  network_device: { ...prev.network_device, device_type: value as NetworkDeviceType }
                }))}
                placeholder={t('quickAddAsset.placeholders.selectDeviceType', {
                  defaultValue: 'Select device type'
                })}
              />
            </div>
            <div {...withDataAutomationId({ id: 'network-device-ip-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.managementIp', { defaultValue: 'Management IP' })}
              </label>
              <Input
                {...withDataAutomationId({ id: 'network-device-ip-input' })}
                value={formData.network_device.management_ip}
                onChange={(e) => setFormData(prev => ({
                  ...prev,
                  network_device: { ...prev.network_device, management_ip: e.target.value }
                }))}
                placeholder={t('quickAddAsset.placeholders.managementIp', {
                  defaultValue: 'e.g., 192.168.1.1'
                })}
              />
            </div>
          </>
        );

      case 'server':
        return (
          <>
            <div {...withDataAutomationId({ id: 'server-os-type-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.osType', { defaultValue: 'OS type' })}
              </label>
              <AssetSpecSelect
                {...withDataAutomationId({ id: 'server-os-type-input' })}
                optionGroup="os"
                value={formData.server.os_type}
                onValueChange={(value) => setFormData(prev => ({
                  ...prev,
                  server: { ...prev.server, os_type: value }
                }))}
                placeholder={t('quickAddAsset.placeholders.serverOsType', {
                  defaultValue: 'e.g., Windows Server, Ubuntu Server'
                })}
              />
            </div>
            <div {...withDataAutomationId({ id: 'server-os-version-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.osVersion', { defaultValue: 'OS version' })}
              </label>
              <Input
                {...withDataAutomationId({ id: 'server-os-version-input' })}
                value={formData.server.os_version}
                onChange={(e) => setFormData(prev => ({
                  ...prev,
                  server: { ...prev.server, os_version: e.target.value }
                }))}
                placeholder={t('quickAddAsset.placeholders.serverOsVersion', {
                  defaultValue: 'e.g., 2022, 22.04 LTS'
                })}
              />
            </div>
          </>
        );

      case 'mobile_device':
        return (
          <>
            <div {...withDataAutomationId({ id: 'mobile-device-os-type-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.osType', { defaultValue: 'OS type' })}
              </label>
              <AssetSpecSelect
                {...withDataAutomationId({ id: 'mobile-device-os-type-select' })}
                optionGroup="mobileOs"
                value={formData.mobile_device.os_type}
                onValueChange={(value) => setFormData(prev => ({
                  ...prev,
                  mobile_device: { ...prev.mobile_device, os_type: value }
                }))}
                placeholder={t('quickAddAsset.placeholders.selectOsType', {
                  defaultValue: 'Select OS type'
                })}
              />
            </div>
            <div {...withDataAutomationId({ id: 'mobile-device-model-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.model', { defaultValue: 'Model' })}
              </label>
              <Input
                {...withDataAutomationId({ id: 'mobile-device-model-input' })}
                value={formData.mobile_device.model}
                onChange={(e) => setFormData(prev => ({
                  ...prev,
                  mobile_device: { ...prev.mobile_device, model: e.target.value }
                }))}
                placeholder={t('quickAddAsset.placeholders.mobileModel', {
                  defaultValue: 'e.g., iPhone 14 Pro, Galaxy S23'
                })}
              />
            </div>
          </>
        );

      case 'printer':
        return (
          <div {...withDataAutomationId({ id: 'printer-model-container' })}>
            <label className="block text-sm font-medium text-gray-700">
              {t('quickAddAsset.fields.model', { defaultValue: 'Model' })}
            </label>
            <Input
              {...withDataAutomationId({ id: 'printer-model-input' })}
              value={formData.printer.model}
              onChange={(e) => setFormData(prev => ({
                ...prev,
                printer: { ...prev.printer, model: e.target.value }
              }))}
              placeholder={t('quickAddAsset.placeholders.printerModel', {
                defaultValue: 'e.g., HP LaserJet Pro M404n'
              })}
            />
          </div>
        );

      default:
        return null;
    }
  };

  const quickAddAssetFooter = (
    <div {...withDataAutomationId({ id: 'form-actions' })} className="flex justify-end space-x-toolbar">
      <Button {...withDataAutomationId({ id: 'cancel-button' })} type="button" variant="outline" onClick={handleClose}>
        {t('common.actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button
        {...withDataAutomationId({ id: 'submit-button' })}
        type="button"
        onClick={() => (document.getElementById('quick-add-asset-form') as HTMLFormElement | null)?.requestSubmit()}
        disabled={isSubmitting}
        className={(!formData.name.trim() || (!automaticTag && !formData.asset_tag.trim()) || !formData.asset_type || !effectiveClientId) && !isSubmitting ? 'opacity-50' : ''}
      >
        {isSubmitting
          ? t('quickAddAsset.actions.creating', { defaultValue: 'Creating...' })
          : t('quickAddAsset.actions.createAsset', { defaultValue: 'Create asset' })}
      </Button>
    </div>
  );

  return (
    <>
      <CreateButton
        {...withDataAutomationId({ id: 'quick-add-asset-button' })}
        onClick={() => setOpen(true)}
        label={t('quickAddAsset.actions.addAsset', { defaultValue: 'New asset' })}
      />

      <Dialog
        isOpen={open}
        onClose={handleClose}
        title={t('quickAddAsset.title', { defaultValue: 'Quick add asset' })}
        className="max-w-[480px]"
        id="quick-add-asset"
        footer={quickAddAssetFooter}
      >
        <DialogContent>
          {hasAttemptedSubmit && validationErrors.length > 0 && (
            <Alert variant="destructive" className="mb-block">
              <AlertDescription>
                <p className="font-medium mb-head">
                  {t('quickAddAsset.validation.requiredFields', {
                    defaultValue: 'Please fill in the required fields:'
                  })}
                </p>
                <ul className="list-disc list-inside space-y-fact">
                  {validationErrors.map((err, index) => (
                    <li key={index}>{err}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          {error && (
            <Alert variant="destructive" className="mb-block" data-testid="quick-add-asset-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          
          <form id="quick-add-asset-form" onSubmit={handleSubmit} className="space-y-field">
            {isMspOwned ? (
              <div>
                <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                  {t('quickAddAsset.fields.clientRequired', { defaultValue: 'Client *' })}
                </label>
                <ClientPicker
                  {...withDataAutomationId({ id: 'client-picker' })}
                  selectedClientId={tenantOwnClient?.client_id ?? null}
                  knownClients={
                    tenantOwnClient
                      ? [{ client_id: tenantOwnClient.client_id, client_name: tenantOwnClient.client_name }]
                      : undefined
                  }
                  onSelect={() => undefined}
                  placeholder={
                    tenantOwnClientLoading
                      ? t('assetForm.placeholders.loadingOwnCompany', { defaultValue: 'Loading your company…' })
                      : t('assetForm.placeholders.selectClient', { defaultValue: 'Select client' })
                  }
                  disabled={true}
                />
                {tenantOwnClientError ? (
                  <Alert id="quick-add-asset-msp-client-error" variant="destructive" className="mt-head" role="alert">
                    <AlertDescription>{tenantOwnClientError}</AlertDescription>
                  </Alert>
                ) : (
                  <p id="quick-add-asset-msp-client-hint" className="mt-fact text-xs text-[rgb(var(--color-text-600))]">
                    {tenantOwnClientLoading
                      ? t('assetForm.placeholders.loadingOwnCompany', { defaultValue: 'Loading your company…' })
                      : t('assetForm.help.mspOwnedClient', {
                          defaultValue: 'MSP-owned assets belong to your own company ({{companyName}}).',
                          companyName:
                            tenantOwnClient?.client_name ||
                            t('assetForm.ownership.msp', { defaultValue: 'MSP-owned' }),
                        })}
                  </p>
                )}
              </div>
            ) : !clientId && (
              <div>
                <label className="block text-sm font-medium text-gray-700">
                  {t('quickAddAsset.fields.clientRequired', { defaultValue: 'Client *' })}
                </label>
                <div className={hasAttemptedSubmit && !selectedClientId ? 'ring-1 ring-red-500 rounded-lg' : ''}>
                  <ClientPicker
                    {...withDataAutomationId({ id: 'client-picker' })}
                    selectedClientId={selectedClientId}
                    onSelect={(id) => {
                      setSelectedClientId(id);
                      setFormData(prev => ({ ...prev, location_id: null, contact_name_id: null, location: '' }));
                      clearErrorIfSubmitted();
                    }}
                    filterState={clientFilterState}
                    onFilterStateChange={setClientFilterState}
                    clientTypeFilter={clientTypeFilter}
                    onClientTypeFilterChange={setClientTypeFilter}
                    onAddNew={() => setIsQuickAddClientOpen(true)}
                  />
                </div>
              </div>
            )}

            <div {...withDataAutomationId({ id: 'asset-location-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.location', { defaultValue: 'Location' })}
              </label>
              <CustomSelect
                {...withDataAutomationId({ id: 'asset-location-select' })}
                options={locationOptions}
                value={formData.location_id ?? 'custom'}
                onValueChange={handleLocationSelect}
                placeholder={effectiveClientId
                  ? (locationsLoading
                    ? t('quickAddAsset.placeholders.loadingLocations', { defaultValue: 'Loading locations...' })
                    : t('quickAddAsset.placeholders.selectLocation', { defaultValue: 'Select location' }))
                  : t('quickAddAsset.placeholders.selectClientFirst', { defaultValue: 'Select a client first' })}
                disabled={!effectiveClientId || locationsLoading}
              />
              {effectiveClientId && formData.location_id === null && (
                <Input
                  {...withDataAutomationId({ id: 'asset-custom-location-input' })}
                  className="mt-head"
                  value={formData.location}
                  onChange={(e) => setFormData(prev => ({
                    ...prev,
                    location_id: null,
                    location: e.target.value,
                  }))}
                  placeholder={t('quickAddAsset.placeholders.customLocation', {
                    defaultValue: 'Enter a custom location or area'
                  })}
                />
              )}
            </div>

            {assetCheckoutFlag ? (
              <div {...withDataAutomationId({ id: 'asset-holder-container' })}>
                <AssetHolderField
                  id="quick-add-asset-holder"
                  value={holder}
                  onChange={setHolder}
                  clientId={effectiveClientId ?? ''}
                  ownership={formData.ownership ?? 'client'}
                  excludeAssetId={null}
                  disabled={isSubmitting}
                />
              </div>
            ) : (
              <div {...withDataAutomationId({ id: 'asset-contact-container' })}>
                <label className="block text-sm font-medium text-gray-700">
                  {t('quickAddAsset.fields.assignedTo', { defaultValue: 'Assigned to' })}
                </label>
                <ContactPicker
                  id="asset-contact-picker"
                  label={t('quickAddAsset.fields.assignedTo', { defaultValue: 'Assigned to' })}
                  contacts={clientContacts}
                  value={formData.contact_name_id ?? ''}
                  onValueChange={(value) => setFormData(prev => ({ ...prev, contact_name_id: value || null }))}
                  clientId={effectiveClientId || undefined}
                  placeholder={effectiveClientId
                    ? (contactsLoading
                      ? t('quickAddAsset.placeholders.loadingContacts', { defaultValue: 'Loading contacts...' })
                      : t('quickAddAsset.placeholders.selectContact', { defaultValue: 'Select contact' }))
                    : t('quickAddAsset.placeholders.selectClientFirst', { defaultValue: 'Select a client first' })}
                  disabled={!effectiveClientId || contactsLoading}
                  buttonWidth="full"
                />
              </div>
            )}

            <div {...withDataAutomationId({ id: 'asset-name-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.assetNameRequired', { defaultValue: 'Asset name *' })}
              </label>
              <Input
                {...withDataAutomationId({ id: 'asset-name-input' })}
                value={formData.name}
                onChange={(e) => {
                  setFormData(prev => ({ ...prev, name: e.target.value }));
                  clearErrorIfSubmitted();
                }}
                placeholder={t('quickAddAsset.placeholders.assetName', {
                  defaultValue: 'Enter asset name'
                })}
                className={hasAttemptedSubmit && !formData.name.trim() ? 'border-red-500' : ''}
                required
              />
            </div>

            <div {...withDataAutomationId({ id: 'asset-tag-container' })}>
              <div className="mb-field flex items-center justify-between gap-toolbar">
                <label className="block text-sm font-medium text-gray-700">{t('quickAddAsset.fields.assetTagRequired', { defaultValue: 'Asset tag *' })}</label>
                <label className="flex items-center gap-toolbar text-xs text-[rgb(var(--color-text-600))]">
                  <Checkbox id="quick-add-asset-auto-tag" checked={automaticTag} onChange={(event) => setAutomaticTag(event.target.checked)} />
                  {t('quickAddAsset.fields.autoAssetTag', { defaultValue: 'Assign automatically' })}
                </label>
              </div>
              {automaticTag ? <p className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] p-inset text-sm" aria-live="polite">
                {tagPreview ? <span className="font-identifier">{tagPreview}</span> : t('quickAddAsset.fields.assetTagPreviewLoading', { defaultValue: 'Select a client to preview the next tag' })}
                <span className="ml-toolbar text-xs text-[rgb(var(--color-text-500))]">{t('quickAddAsset.fields.previewNotReserved', { defaultValue: 'Preview only; assigned on save' })}</span>
              </p> : <Input
                {...withDataAutomationId({ id: 'asset-tag-input' })}
                value={formData.asset_tag}
                onChange={(e) => { setFormData(prev => ({ ...prev, asset_tag: e.target.value })); clearErrorIfSubmitted(); }}
                placeholder={t('quickAddAsset.placeholders.assetTag', { defaultValue: 'Enter asset tag' })}
                className={hasAttemptedSubmit && !formData.asset_tag.trim() ? 'border-red-500' : ''}
                required
              />}
            </div>

            <div {...withDataAutomationId({ id: 'asset-type-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.typeRequired', { defaultValue: 'Type *' })}
              </label>
              <CustomSelect
                {...withDataAutomationId({ id: 'asset-type-select' })}
                options={assetTypeOptions}
                value={formData.asset_type}
                onValueChange={(value) => {
                  // D4: keep attributes values across type switches — fields
                  // not in the new schema simply stop rendering.
                  setFormData(prev => ({
                    ...prev,
                    asset_type: value
                  }));
                  setAttributeErrors({});
                  clearErrorIfSubmitted();
                }}
                placeholder={t('quickAddAsset.placeholders.selectType', {
                  defaultValue: 'Select type'
                })}
                className={hasAttemptedSubmit && !formData.asset_type ? 'border-red-500' : ''}
              />
            </div>

            <div {...withDataAutomationId({ id: 'asset-status-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.status', { defaultValue: 'Status' })}
              </label>
              <CustomSelect
                {...withDataAutomationId({ id: 'asset-status-select' })}
                options={statusOptions}
                value={formData.status}
                onValueChange={(value) => setFormData(prev => ({ ...prev, status: value }))}
                placeholder={t('quickAddAsset.placeholders.selectStatus', {
                  defaultValue: 'Select status'
                })}
              />
            </div>

            <div {...withDataAutomationId({ id: 'asset-ownership-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.ownership', { defaultValue: 'Ownership' })}
              </label>
              <CustomSelect
                {...withDataAutomationId({ id: 'asset-ownership-select' })}
                options={[
                  { value: 'client', label: t('assetForm.ownership.client', { defaultValue: 'Client-owned' }) },
                  { value: 'msp', label: t('assetForm.ownership.msp', { defaultValue: 'MSP-owned' }) },
                ]}
                value={formData.ownership}
                onValueChange={(value) => handleOwnershipChange(value as 'client' | 'msp')}
              />
            </div>

            <div {...withDataAutomationId({ id: 'serial-number-container' })}>
              <label className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.serialNumber', { defaultValue: 'Serial number' })}
              </label>
              <Input
                {...withDataAutomationId({ id: 'serial-number-input' })}
                value={formData.serial_number}
                onChange={(e) => setFormData(prev => ({ ...prev, serial_number: e.target.value }))}
                placeholder={t('quickAddAsset.placeholders.serialNumber', {
                  defaultValue: 'Enter serial number'
                })}
              />
            </div>

            <div {...withDataAutomationId({ id: 'asset-manufacturer-container' })}>
              <label htmlFor="asset-manufacturer-input" className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.manufacturer', { defaultValue: 'Manufacturer' })}
              </label>
              <Input
                id="asset-manufacturer-input"
                value={formData.manufacturer}
                onChange={(e) => setFormData(prev => ({ ...prev, manufacturer: e.target.value }))}
                placeholder={t('quickAddAsset.placeholders.manufacturer', { defaultValue: 'e.g., Lenovo' })}
              />
            </div>

            <div {...withDataAutomationId({ id: 'asset-model-container' })}>
              <label htmlFor="asset-model-input" className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.model', { defaultValue: 'Model' })}
              </label>
              <Input
                id="asset-model-input"
                value={formData.model}
                onChange={(e) => setFormData(prev => ({ ...prev, model: e.target.value }))}
                placeholder={t('quickAddAsset.placeholders.modelName', { defaultValue: 'e.g., ThinkPad T14' })}
              />
            </div>

            <div {...withDataAutomationId({ id: 'asset-vendor-container' })}>
              <label htmlFor="asset-vendor-select" className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.vendor', { defaultValue: 'Vendor' })}
              </label>
              <CustomSelect
                id="asset-vendor-select"
                options={vendorOptions}
                value={formData.vendor_id ?? ''}
                onValueChange={(value) => setFormData(prev => ({ ...prev, vendor_id: value || null }))}
                placeholder={t('quickAddAsset.placeholders.selectVendor', { defaultValue: 'Select vendor' })}
              />
            </div>

            <div {...withDataAutomationId({ id: 'asset-purchase-cost-container' })}>
              <label htmlFor="asset-purchase-cost-input" className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.purchaseCost', { defaultValue: 'Purchase cost' })}
              </label>
              <CurrencyInput
                id="asset-purchase-cost-input"
                min={0}
                value={formData.purchase_cost}
                onChange={(purchase_cost) => setFormData(prev => ({ ...prev, purchase_cost }))}
              />
            </div>

            <div {...withDataAutomationId({ id: 'asset-order-number-container' })}>
              <label htmlFor="asset-order-number-input" className="block text-sm font-medium text-gray-700">
                {t('quickAddAsset.fields.orderNumber', { defaultValue: 'Order no.' })}
              </label>
              <Input
                id="asset-order-number-input"
                value={formData.order_number}
                onChange={(e) => setFormData(prev => ({ ...prev, order_number: e.target.value }))}
                placeholder={t('quickAddAsset.placeholders.orderNumber', { defaultValue: 'Enter order number' })}
              />
            </div>

            {formData.asset_type && (isBuiltinAssetTypeSlug(formData.asset_type) || (!selectedTypeEntry?.is_builtin && customTypeFields.length > 0)) && (
              <div {...withDataAutomationId({ id: 'type-specific-details' })} className="border-t pt-field">
                <h3 className="text-sm font-medium text-gray-700 mb-head">
                  {t('quickAddAsset.sections.typeSpecificDetails', {
                    defaultValue: 'Type-specific details'
                  })}
                </h3>
                {renderTypeSpecificFields()}
                {selectedTypeEntry?.is_builtin && customTypeFields.length > 0 && <CustomTypeFieldsPanel fields={customTypeFields} values={formData.attributes} errors={attributeErrors} onChange={(key, value) => setFormData((prev) => ({ ...prev, attributes: { ...prev.attributes, [key]: value } }))} idPrefix="quick-add-asset-additional" />}
              </div>
            )}
          </form>
        </DialogContent>
      </Dialog>

      {renderQuickAddClient({
        open: isQuickAddClientOpen,
        onOpenChange: setIsQuickAddClientOpen,
        onClientAdded: (newClient) => {
          setSelectedClientId(newClient.client_id);
          setFormData(prev => ({ ...prev, location_id: null, contact_name_id: null, location: '' }));
        },
        skipSuccessDialog: true,
      })}
    </>
  );
}
