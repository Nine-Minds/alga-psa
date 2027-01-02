'use client';

import React, { useState, useEffect, useMemo, useContext, useCallback } from 'react';
import { useSWRConfig } from 'swr';
import Link from 'next/link';
import type {
  Asset,
  CreateAssetInput,
  CreateAssetRequest,
  IClientLocation,
  IContact,
  MobileDeviceAsset,
  NetworkDeviceAsset,
  PrinterAsset,
  ServerAsset,
  UpdateAssetRequest,
  WorkstationAsset,
} from '@alga-psa/types';
import { Card } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { createAsset, getAsset, updateAsset } from '../actions/assetActions';
import { getAssetCheckouts } from '../actions/assetCheckoutActions';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { AssetHolderField } from './checkouts/AssetHolderField';
import { applyAssetHolder, type AssetHolderSelection, type AssetOpenHolder } from './checkouts/applyAssetHolder';
import { assetTagPreviewMessage, useAssetTagPreview } from './shared/useAssetTagPreview';
import {
  assetActionErrorFrom,
  assetActionErrorMessage,
  unwrapAssetActionResult,
  isAssetValidationError,
} from '../actions/assetActionErrors';
import { formatClientLocation } from '../lib/formatClientLocation';
import { minorUnitsToInputValue, parseMoneyToMinorUnits } from '../lib/money';
import { calendarDateToLocalDate } from '../lib/calendarDate';
import { matchAssetCacheKeys } from '../lib/assetCacheKeys';
import { assetExtensionKeys, retainReadableAssetUpdateFields, type AssetExtensionKey } from '../lib/assetFormPayload';
import { assetFormSnapshot, type AssetFormEditableState } from '../lib/assetFormSnapshot';
import { toCalendarDateString } from '@alga-psa/core';
import { pickSchemaAttributes, validateAttributesAgainstSchema } from '../lib/assetTypeAttributes';
import { buildAssetTypeOptions, useAssetTypeRegistry } from './shared/useAssetTypeOptions';
import { buildAssetStatusOptions, useAssetStatusRegistry } from './shared/useAssetStatusOptions';
import { CustomTypeFieldsPanel } from './shared/CustomTypeFieldsPanel';
import { AssetSpecSelect } from '@alga-psa/ui/components/BuiltinAssetSpecFields';
import { RecordHeading } from '@alga-psa/ui/components/RecordPage';
import {
  getClientBillingProfilesForAssets,
  getClientContactsForAssets,
  getClientLocationsForAssets,
  getTenantOwnClientForAssets,
  getVendorOptionsForAssets,
} from '../actions/clientLookupActions';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import { Monitor, Network, Server, Smartphone, Printer as PrinterIcon, Router, Shield, Radio, Scale, MapPin, ExternalLink } from 'lucide-react';
import { useRegisterUIComponent } from '@alga-psa/ui/ui-reflection/useRegisterUIComponent';
import { useClientDrawer } from '@alga-psa/ui';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import BackNav from '@alga-psa/ui/components/BackNav';
import { UnsavedChangesContext, useRegisterUnsavedChanges } from '@alga-psa/ui/context/UnsavedChangesContext';
import { useRegisterDismissGuard } from '@alga-psa/ui/components/DismissGuard';
import { assetListHref, withReturnFilters } from '../lib/returnFilters';

interface AssetFormProps {
  assetId?: string;
  createMode?: boolean;
  /**
   * Called instead of navigating after a successful save. The /edit route
   * leaves this unset and keeps navigating to the detail page; the edit drawer
   * passes a handler so saving closes the drawer without leaving the page.
   */
  onSaved?: () => void;
  /**
   * Called instead of `router.back()` when Cancel is pressed. In a drawer,
   * going back navigates away from the page behind it.
   */
  onCancel?: () => void;
  /**
   * The Assets list's state as the edit link carried it (decoded once). Save, Cancel and Back go to
   * the asset with it, so the way back from there shows the same list.
   */
  returnFilters?: string;
  /**
   * The edit drawer names the form in its title bar and pins Save and Cancel in
   * its own footer, so the form drops its heading row and its trailing action
   * row, and reports its saving state through `onSavingChange` instead.
   */
  hideActions?: boolean;
  onSavingChange?: (saving: boolean) => void;
}

type AssetFormData = Omit<CreateAssetRequest, 'workstation' | 'network_device' | 'server' | 'mobile_device' | 'printer'> & {
  workstation?: Omit<WorkstationAsset, 'tenant' | 'asset_id'>;
  network_device?: Omit<NetworkDeviceAsset, 'tenant' | 'asset_id'>;
  server?: Omit<ServerAsset, 'tenant' | 'asset_id'>;
  mobile_device?: Omit<MobileDeviceAsset, 'tenant' | 'asset_id'>;
  printer?: Omit<PrinterAsset, 'tenant' | 'asset_id'>;
};

/** What the asset itself holds; the holder has its own baseline because it loads and saves separately. */
type AssetBaseline = Omit<AssetFormEditableState, 'formData' | 'holder'> & { formData: AssetFormData };

const NO_HOLDER: AssetHolderSelection = { kind: 'contact', id: '' };

const EMPTY_FORM_DATA: AssetFormData = {
  asset_type: 'unknown',
  client_id: '',
  name: '',
  asset_tag: '',
  serial_number: '',
  status: '',
  ownership: 'client',
  location_id: null,
  contact_name_id: null,
  location: '',
  purchase_date: '',
  warranty_end_date: '',
  manufacturer: '',
  model: '',
  vendor_id: null,
  order_number: '',
  billing_profile_id: null
};

/** What a new asset starts with on top of the empty form. */
const NEW_ASSET_DEFAULTS = { asset_type: 'unknown', status: 'active', ownership: 'client' } as const;

/** With automatic tagging on, a typed tag is hidden and not sent, so it is not an edit. */
function withoutUnusedTag(data: AssetFormData, automaticTag: boolean): AssetFormData {
  return automaticTag ? { ...data, asset_tag: '' } : data;
}

/** What "Save and add another" empties; everything else carries over to the next asset. */
function clearForNextAsset(data: AssetFormData): AssetFormData {
  return { ...data, name: '', asset_tag: '', serial_number: '', manufacturer: '', model: '' };
}

function emptyBuiltinTypeFields(type: string): Partial<AssetFormData> {
  switch (type) {
    case 'workstation': return { workstation: { os_type: '', os_version: '', cpu_model: '', cpu_cores: null, ram_gb: null, storage_type: '', storage_capacity_gb: null, gpu_model: '', installed_software: [] } as any };
    case 'network_device': return { network_device: { device_type: 'switch', management_ip: '', port_count: null, firmware_version: '', supports_poe: false, power_draw_watts: null, vlan_config: {}, port_config: {} } as any };
    case 'server': return { server: { os_type: '', os_version: '', cpu_model: '', cpu_cores: null, ram_gb: null, storage_config: [], raid_config: '', is_virtual: false, hypervisor: '', network_interfaces: [], primary_ip: '', installed_services: [] } as any };
    case 'mobile_device': return { mobile_device: { os_type: 'ios', os_version: '', model: '', imei: '', phone_number: '', carrier: '', is_supervised: false, installed_apps: [] } as any };
    case 'printer': return { printer: { model: '', ip_address: '', is_network_printer: false, supports_color: false, supports_duplex: false, max_paper_size: null, supported_paper_types: [], monthly_duty_cycle: null, supply_levels: {} } as any };
    default: return {};
  }
}




export default function AssetForm({ assetId, createMode = false, onSaved, onCancel, hideActions, onSavingChange, returnFilters }: AssetFormProps) {
  const { t } = useTranslation('msp/assets');
  const [asset, setAsset] = useState<Asset | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editedExtensions, setEditedExtensions] = useState<ReadonlySet<AssetExtensionKey>>(new Set());
  const [pendingAssetType, setPendingAssetType] = useState<string | null>(null);
  // Distinguish load failures (no asset to render) from save failures (keep the form mounted with user input intact).
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [clientLocations, setClientLocations] = useState<IClientLocation[]>([]);
  const [locationsLoading, setLocationsLoading] = useState(false);
  const [locationsError, setLocationsError] = useState<string | null>(null);
  const [selectedLocationId, setSelectedLocationId] = useState<string>('');
  const [customLocation, setCustomLocation] = useState('');
  // S37 / F024: with `asset-checkout` on, the assignee field becomes a holder field saved through the checkout engine.
  // useFeatureFlag returns { enabled, loading, ... }; the object itself is always truthy.
  const assetCheckoutFlagState = useFeatureFlag('asset-checkout', { defaultValue: false });
  const assetCheckoutFlag = !assetCheckoutFlagState.loading && assetCheckoutFlagState.enabled;
  const [holder, setHolder] = useState<AssetHolderSelection>(NO_HOLDER);
  const [openHolder, setOpenHolder] = useState<AssetOpenHolder | null>(null);
  const [openHolderLoaded, setOpenHolderLoaded] = useState(false);
  const holderBaselineClientRef = React.useRef<string>('');
  const [clientContacts, setClientContacts] = useState<IContact[]>([]);
  const [contactsLoading, setContactsLoading] = useState(false);
  const [contactsError, setContactsError] = useState<string | null>(null);
  // F309: custom-type schema field values (assets.attributes[key]); kept
  // across type switches per PRD D4 so re-selecting a type restores values.
  const [customAttributes, setCustomAttributes] = useState<Record<string, unknown>>({});
  const [attributeErrors, setAttributeErrors] = useState<Record<string, string>>({});
  const [vendors, setVendors] = useState<Array<{ vendor_id: string; vendor_name: string }>>([]);
  // FR-F4: only offered when the client actually has a choice to make.
  const [billingProfiles, setBillingProfiles] = useState<Array<{ billing_profile_id: string; name: string }>>([]);
  // Purchase cost is stored in minor units but typed as a decimal amount.
  const [purchaseCostInput, setPurchaseCostInput] = useState<number | undefined>();
  const [automaticTag, setAutomaticTag] = useState(createMode);
  const [addAnother, setAddAnother] = useState(false);
  const [previewRevision, setPreviewRevision] = useState(0);
  const [tenantOwnClient, setTenantOwnClient] = useState<{ client_id: string; client_name: string } | null>(null);
  const [tenantOwnClientLoading, setTenantOwnClientLoading] = useState(false);
  const [tenantOwnClientError, setTenantOwnClientError] = useState<string | null>(null);
  const previousCustomerClientIdRef = React.useRef<string>('');
  const currentClientIdRef = React.useRef<string>('');
  const clientDrawer = useClientDrawer();

  useRegisterUIComponent({
    id: 'asset-edit-form',
    type: 'form',
    label: t('assetForm.heading', { defaultValue: 'Edit asset' }),
    disabled: saving
  });
  // The drawer's pinned footer owns the Save button, so it has to know when
  // the form is busy.
  useEffect(() => {
    onSavingChange?.(saving);
  }, [saving, onSavingChange]);
  // A save failure reports itself at the foot of the form; with the buttons
  // lifted into the footer the user may be nowhere near it.
  const saveErrorRef = React.useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (saveError) saveErrorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [saveError]);
  const [formData, setFormData] = useState<AssetFormData>(EMPTY_FORM_DATA);

  // The saved state that unsaved edits are measured against. In create mode it starts as the untouched form.
  const [assetBaseline, setAssetBaseline] = useState<AssetBaseline | null>(null);
  const [holderBaseline, setHolderBaseline] = useState<AssetHolderSelection>(NO_HOLDER);
  const hasUnsavedChanges = !loading && !loadError && assetBaseline !== null
    && assetFormSnapshot(
      { formData: withoutUnusedTag(formData, automaticTag), customAttributes, purchaseCostInput, holder },
      asset?.requestable,
    )
      !== assetFormSnapshot({ ...assetBaseline, holder: holderBaseline }, asset?.requestable);
  const hasUnsavedChangesRef = React.useRef(hasUnsavedChanges);
  hasUnsavedChangesRef.current = hasUnsavedChanges;
  useRegisterUnsavedChanges('asset-edit-form', hasUnsavedChanges);
  useRegisterDismissGuard(hasUnsavedChanges);

  // For changes the form makes by itself: a clean form stays clean, a dirty one keeps its baseline.
  const correctFormData = useCallback((correct: (data: AssetFormData) => AssetFormData) => {
    if (!hasUnsavedChangesRef.current) {
      setAssetBaseline((baseline) => baseline && { ...baseline, formData: correct(baseline.formData) });
    }
    setFormData(correct);
  }, []);

  const router = useRouter();
  const { mutate: mutateCache } = useSWRConfig();

  // F308: type select sources the tenant registry (built-ins first with their
  // existing labels, then custom types by registry name).
  const registryEntries = useAssetTypeRegistry(true);
  const assetTypeOptions = useMemo(
    () => buildAssetTypeOptions(registryEntries, t, { includeUnknown: true }),
    [registryEntries, t]
  );
  const selectedTypeEntry = useMemo(
    () => registryEntries?.find((entry) => entry.slug === formData.asset_type) ?? null,
    [registryEntries, formData.asset_type]
  );
  const customTypeFields = selectedTypeEntry?.fields_schema ?? [];

  // F020: the select lists the tenant's asset_statuses, grouped by kind. An
  // archived status the asset already carries stays selectable.
  const { statuses: assetStatuses } = useAssetStatusRegistry(true, { includeArchived: true });
  const statusOptions = useMemo(
    () => buildAssetStatusOptions(assetStatuses, t, formData.status),
    [assetStatuses, t, formData.status]
  );

  useEffect(() => {
    if (createMode) {
      setAsset({ asset_id: '', ...NEW_ASSET_DEFAULTS } as Asset);
      setFormData((current) => ({ ...current, ...NEW_ASSET_DEFAULTS }));
      setAssetBaseline({
        formData: { ...EMPTY_FORM_DATA, ...NEW_ASSET_DEFAULTS },
        customAttributes: {},
        purchaseCostInput: undefined,
      });
      setLoading(false);
      return;
    }
    const loadAsset = async () => {
      try {
        const data = unwrapAssetActionResult(await getAsset(assetId!));
        if (!data) {
          setLoadError(t('assetForm.errors.assetNotFound', { defaultValue: 'Asset not found' }));
          return;
        }
        setAsset(data);
        
        const purchaseDate = typeof data.purchase_date === 'string' 
          ? data.purchase_date.split('T')[0] 
          : '';
          
        const warrantyEndDate = typeof data.warranty_end_date === 'string'
          ? data.warranty_end_date.split('T')[0]
          : '';

        holderBaselineClientRef.current = data.client_id ?? '';

        // Assets created without hardware details (e.g. received equipment)
        // have no extension row; seed blank fields so they can be filled in.
        const defaults = emptyBuiltinTypeFields(data.asset_type);
        setEditedExtensions(new Set());
        const loadedFormData: AssetFormData = {
          asset_type: data.asset_type,
          client_id: data.client_id,
          name: data.name || '',
          asset_tag: data.asset_tag || '',
          serial_number: data.serial_number || '',
          status: data.status || 'active',
          ownership: data.ownership ?? 'client',
          location_id: data.location_id ?? null,
          contact_name_id: data.contact_name_id ?? null,
          location: data.location || '',
          purchase_date: purchaseDate,
          warranty_end_date: warrantyEndDate,
          manufacturer: data.manufacturer ?? '',
          model: data.model ?? '',
          vendor_id: data.vendor_id ?? null,
          purchase_cost_currency: data.purchase_cost_currency ?? null,
          billing_profile_id: data.billing_profile_id ?? null,
          order_number: data.order_number ?? '',
          workstation: data.workstation ? {
            os_type: data.workstation.os_type || '',
            os_version: data.workstation.os_version || '',
            cpu_model: data.workstation.cpu_model || '',
            cpu_cores: data.workstation.cpu_cores ?? null,
            ram_gb: data.workstation.ram_gb ?? null,
            storage_type: data.workstation.storage_type || '',
            storage_capacity_gb: data.workstation.storage_capacity_gb ?? null,
            gpu_model: data.workstation.gpu_model || '',
            installed_software: data.workstation.installed_software || []
          } : defaults.workstation,
          network_device: data.network_device ? {
            device_type: data.network_device.device_type || '',
            management_ip: data.network_device.management_ip || '',
            port_count: data.network_device.port_count ?? null,
            firmware_version: data.network_device.firmware_version || '',
            supports_poe: data.network_device.supports_poe || false,
            power_draw_watts: data.network_device.power_draw_watts ?? null,
            vlan_config: data.network_device.vlan_config || {},
            port_config: data.network_device.port_config || {}
          } : defaults.network_device,
          server: data.server ? {
            os_type: data.server.os_type || '',
            os_version: data.server.os_version || '',
            cpu_model: data.server.cpu_model || '',
            cpu_cores: data.server.cpu_cores ?? null,
            ram_gb: data.server.ram_gb ?? null,
            storage_config: data.server.storage_config || [],
            raid_config: data.server.raid_config || '',
            is_virtual: data.server.is_virtual || false,
            hypervisor: data.server.hypervisor || '',
            network_interfaces: data.server.network_interfaces || [],
            primary_ip: data.server.primary_ip || '',
            installed_services: data.server.installed_services || []
          } : defaults.server,
          mobile_device: data.mobile_device ? {
            os_type: data.mobile_device.os_type || '',
            os_version: data.mobile_device.os_version || '',
            model: data.mobile_device.model || '',
            imei: data.mobile_device.imei || '',
            phone_number: data.mobile_device.phone_number || '',
            carrier: data.mobile_device.carrier || '',
            is_supervised: data.mobile_device.is_supervised || false,
            installed_apps: data.mobile_device.installed_apps || []
          } : defaults.mobile_device,
          printer: data.printer ? {
            model: data.printer.model || '',
            ip_address: data.printer.ip_address || '',
            is_network_printer: data.printer.is_network_printer || false,
            supports_color: data.printer.supports_color || false,
            supports_duplex: data.printer.supports_duplex || false,
            max_paper_size: data.printer.max_paper_size ?? null,
            supported_paper_types: data.printer.supported_paper_types || [],
            monthly_duty_cycle: data.printer.monthly_duty_cycle ?? null,
            supply_levels: data.printer.supply_levels || {}
          } : defaults.printer
        };
        const loadedPurchaseCost = textToNumber(minorUnitsToInputValue(data.purchase_cost));
        const loadedAttributes: Record<string, unknown> =
          data.attributes && typeof data.attributes === 'object' && !Array.isArray(data.attributes)
            ? { ...data.attributes }
            : {};
        setFormData(loadedFormData);
        setCustomLocation(data.location || '');
        setPurchaseCostInput(loadedPurchaseCost);
        setSelectedLocationId(data.location_id ?? (data.location ? 'custom' : ''));
        setCustomAttributes(loadedAttributes);
        setAssetBaseline({
          formData: loadedFormData,
          customAttributes: loadedAttributes,
          purchaseCostInput: loadedPurchaseCost,
        });
      } catch (error) {
        console.error('Error loading asset:', error);
        setLoadError(t('assetForm.errors.loadFailed', { defaultValue: 'Failed to load asset details' }));
      } finally {
        setLoading(false);
      }
    };
  
    void loadAsset();
  }, [assetId, createMode, t]);

  const isMspOwned = formData.ownership === 'msp';
  currentClientIdRef.current = formData.client_id;

  useEffect(() => {
    if (!isMspOwned) {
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
          if (currentClientIdRef.current) {
            correctFormData((prev) => ({
              ...prev,
              client_id: '',
              location_id: null,
              contact_name_id: null,
              billing_profile_id: null,
              location: '',
            }));
            setSelectedLocationId('custom');
            setCustomLocation('');
            setClientLocations([]);
            setClientContacts([]);
          }
          return;
        }

        const previousClientId = currentClientIdRef.current;
        const clientChanged = previousClientId !== ownClient.client_id;
        if (clientChanged && previousClientId) {
          previousCustomerClientIdRef.current = previousClientId;
        }

        setTenantOwnClient(ownClient);
        setTenantOwnClientError(null);
        if (clientChanged) {
          correctFormData((prev) => ({
            ...prev,
            client_id: ownClient.client_id,
            location_id: null,
            contact_name_id: null,
            billing_profile_id: null,
            location: '',
          }));
          setSelectedLocationId('custom');
          setCustomLocation('');
          setClientLocations([]);
          setClientContacts([]);
        }
      })
      .catch((err) => {
        console.error('Error loading tenant own client for MSP asset:', err);
        if (!isMounted) return;
        setTenantOwnClient(null);
        setTenantOwnClientError(
          err instanceof Error && err.message
            ? err.message
            : t('assetForm.errors.mspDefaultCompanyLoadFailed', {
                defaultValue: 'Unable to load your default company record.',
              })
        );
        if (currentClientIdRef.current) {
          correctFormData((prev) => ({
            ...prev,
            client_id: '',
            location_id: null,
            contact_name_id: null,
            billing_profile_id: null,
            location: '',
          }));
        }
      })
      .finally(() => {
        if (isMounted) setTenantOwnClientLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, [isMspOwned, t, correctFormData]);

  const tagPreview = useAssetTagPreview(formData.client_id, createMode && automaticTag, previewRevision);

  useEffect(() => {
    let isMounted = true;

    const loadVendors = async () => {
      try {
        const list = await getVendorOptionsForAssets(asset?.vendor_id ?? null);
        if (isMounted) setVendors(list);
      } catch (err) {
        // A missing supplier list must never block saving the rest of the form.
        console.error('Error loading vendors:', err);
      }
    };

    void loadVendors();

    return () => {
      isMounted = false;
    };
  }, [asset?.vendor_id]);

  useEffect(() => {
    if (!formData.client_id) {
      setBillingProfiles([]);
      return;
    }
    let isMounted = true;
    void (async () => {
      try {
        const list = await getClientBillingProfilesForAssets(formData.client_id);
        if (isMounted) setBillingProfiles(list);
      } catch (error) {
        console.error('Error loading billing profiles:', error);
      }
    })();
    return () => {
      isMounted = false;
    };
  }, [formData.client_id]);

  const vendorOptions = useMemo(() => ([
    { value: '', label: t('assetForm.placeholders.noVendor', { defaultValue: 'No vendor' }) },
    ...vendors.map((vendor) => ({ value: vendor.vendor_id, label: vendor.vendor_name })),
  ]), [vendors, t]);

  /**
   * FR-F1: whether the stored billing profile is still a choice the client
   * offers. The select only renders for a client with more than one active
   * profile, so a profile deactivated later would otherwise be re-submitted
   * from an invisible field and rejected on every save.
   */
  const billingProfileSelectable = billingProfiles.length > 1
    && (!formData.billing_profile_id
      || billingProfiles.some((profile) => profile.billing_profile_id === formData.billing_profile_id));

  useEffect(() => {
    let isMounted = true;

    const loadLocations = async () => {
      if (!formData.client_id) {
        setClientLocations([]);
        setSelectedLocationId('custom');
        return;
      }

      try {
        setLocationsLoading(true);
        setLocationsError(null);
        const locations = await getClientLocationsForAssets(formData.client_id);
        if (!isMounted) return;
        setClientLocations(locations);

        if (locations.length === 0) {
          setSelectedLocationId('custom');
          // No active locations for this client — drop the link so we don't
          // submit a stale UUID the server would reject on save.
          correctFormData(prev => prev.location_id ? { ...prev, location_id: null } : prev);
        } else {
          let stillExists = true;
          setSelectedLocationId((current) => {
            if (!current || current === 'custom') {
              return current || '';
            }
            stillExists = locations.some(loc => loc.location_id === current);
            return stillExists ? current : 'custom';
          });
          if (!stillExists) {
            // Saved location was deactivated/removed; clear the dangling id
            // and preserve the prior free-text in the custom field.
            correctFormData(prev => prev.location_id ? { ...prev, location_id: null } : prev);
          }
        }
      } catch (err) {
        console.error('Error loading client locations:', err);
        if (isMounted) {
          setLocationsError(t('assetForm.errors.locationsLoadFailed', {
            defaultValue: 'Unable to load locations for this client'
          }));
          setClientLocations([]);
          setSelectedLocationId('custom');
        }
      } finally {
        if (isMounted) {
          setLocationsLoading(false);
        }
      }
    };

    void loadLocations();

    return () => {
      isMounted = false;
    };
  }, [formData.client_id, t, correctFormData]);

  // Contacts for the selected client. The assigned contact is passed along so
  // an inactive assignee still renders instead of looking unassigned.
  const savedContactId = asset?.contact_name_id ?? null;
  useEffect(() => {
    let isMounted = true;

    const loadContacts = async () => {
      if (!formData.client_id) {
        setClientContacts([]);
        return;
      }

      try {
        setContactsLoading(true);
        setContactsError(null);
        const contacts = await getClientContactsForAssets(formData.client_id, savedContactId);
        if (!isMounted) return;
        setClientContacts(contacts);
      } catch (err) {
        console.error('Error loading client contacts:', err);
        if (isMounted) {
          setContactsError(t('assetForm.errors.contactsLoadFailed', {
            defaultValue: 'Unable to load contacts for this client'
          }));
          setClientContacts([]);
        }
      } finally {
        if (isMounted) {
          setContactsLoading(false);
        }
      }
    };

    void loadContacts();

    return () => {
      isMounted = false;
    };
  }, [formData.client_id, savedContactId, t]);

  const getAssetTypeIcon = () => {
    const iconClass = "h-16 w-16 text-primary-500 mb-4";
    
    if (asset?.workstation) return <Monitor className={iconClass} />;
    if (asset?.network_device) {
      switch (asset.network_device.device_type) {
        case 'switch': return <Network className={iconClass} />;
        case 'router': return <Router className={iconClass} />;
        case 'firewall': return <Shield className={iconClass} />;
        case 'access_point': return <Radio className={iconClass} />;
        case 'load_balancer': return <Scale className={iconClass} />;
        default: return <Network className={iconClass} />;
      }
    }
    if (asset?.server) return <Server className={iconClass} />;
    if (asset?.mobile_device) return <Smartphone className={iconClass} />;
    if (asset?.printer) return <PrinterIcon className={iconClass} />;
    return null;
  };

  const locationOptions = useMemo(() => {
    const options = clientLocations.map((location) => ({
      value: location.location_id,
      label: location.location_name || formatClientLocation(location)
    }));

    return [
      ...options,
      {
        value: 'custom',
        label: t('assetForm.fields.customLocationOption', {
          defaultValue: 'Custom location'
        })
      }
    ];
  }, [clientLocations, t]);

  const handleOwnershipChange = (nextOwnership: 'client' | 'msp') => {
    if (nextOwnership === (formData.ownership ?? 'client')) return;

    if (nextOwnership === 'msp') {
      if (formData.client_id && formData.client_id !== tenantOwnClient?.client_id) {
        previousCustomerClientIdRef.current = formData.client_id;
      }
      if (tenantOwnClient && formData.client_id !== tenantOwnClient.client_id) {
        setFormData((prev) => ({
          ...prev,
          ownership: 'msp',
          client_id: tenantOwnClient.client_id,
          location_id: null,
          contact_name_id: null,
          billing_profile_id: null,
          location: '',
        }));
        setSelectedLocationId('custom');
        setCustomLocation('');
        setClientLocations([]);
        setClientContacts([]);
      } else {
        setFormData((prev) => ({ ...prev, ownership: 'msp' }));
      }
      return;
    }

    // Switching back to client-owned: restore prior customer selection if we had one,
    // or clear the locked MSP own company in create mode so the user picks a client.
    setTenantOwnClientError(null);
    const restoredClientId =
      previousCustomerClientIdRef.current && previousCustomerClientIdRef.current !== tenantOwnClient?.client_id
        ? previousCustomerClientIdRef.current
        : (createMode ? '' : (asset?.client_id && asset.client_id !== tenantOwnClient?.client_id ? asset.client_id : ''));
    const clientChanged = restoredClientId !== formData.client_id;
    setFormData((prev) => ({
      ...prev,
      ownership: 'client',
      ...(clientChanged
        ? {
            client_id: restoredClientId,
            location_id: null,
            contact_name_id: null,
            billing_profile_id: null,
            location: '',
          }
        : {}),
    }));
    if (clientChanged) {
      setSelectedLocationId('custom');
      setCustomLocation('');
      setClientLocations([]);
      setClientContacts([]);
    }
  };

  // F024: the asset's current holder comes from its open checkout (the ledger is the source of truth).
  useEffect(() => {
    if (!assetCheckoutFlag || createMode || !assetId) return;
    let cancelled = false;
    void getAssetCheckouts(assetId)
      .then((result) => {
        if (cancelled) return;
        const open = result && 'open_checkout' in result ? result.open_checkout : null;
        if (open) {
          setOpenHolder({
            checkoutId: open.checkout_id,
            kind: open.holder_kind,
            id: open.holder_id,
            name: open.holder_name,
            clientId: open.holder_client_id,
          });
          setHolder({ kind: open.holder_kind, id: open.holder_id });
          setHolderBaseline({ kind: open.holder_kind, id: open.holder_id });
        } else {
          setOpenHolder(null);
        }
        // An error result leaves the holder untouched and unsaved: saving must not guess at it.
        setOpenHolderLoaded(Boolean(result && 'open_checkout' in result));
      })
      .catch((err) => {
        console.error('Error loading asset holder:', err);
      });
    return () => {
      cancelled = true;
    };
  }, [assetCheckoutFlag, createMode, assetId]);

  // A holder belonging to the previous client is invalid for the new one (users are not client-bound).
  useEffect(() => {
    if (formData.client_id === holderBaselineClientRef.current) return;
    holderBaselineClientRef.current = formData.client_id;
    const clearForNewClient = (current: AssetHolderSelection) =>
      (current.kind === 'user' ? current : { kind: current.kind, id: '' });
    if (!hasUnsavedChangesRef.current) setHolderBaseline(clearForNewClient);
    setHolder(clearForNewClient);
  }, [formData.client_id]);

  const handleClientChange = (clientId: string) => {
    setFormData(prev => ({
      ...prev,
      client_id: clientId,
      location_id: null,
      // The assignee belongs to the previous client.
      contact_name_id: null,
      // FR-F1: so does the billing profile — keeping it would make the save
      // fail validation rather than quietly move the device.
      billing_profile_id: null,
      location: ''
    }));
    setSelectedLocationId('custom');
    setCustomLocation('');
    setClientLocations([]);
    setClientContacts([]);
  };

  const handleLocationSelect = (value: string) => {
    if (value === 'custom') {
      setSelectedLocationId('custom');
      setFormData(prev => ({
        ...prev,
        location_id: null,
        location: customLocation
      }));
      return;
    }

    const location = clientLocations.find(loc => loc.location_id === value);
    setSelectedLocationId(value);
    if (location) {
      setFormData(prev => ({
        ...prev,
        location_id: location.location_id,
        location: formatClientLocation(location)
      }));
    }
  };

  const handleCustomLocationChange = (value: string) => {
    setCustomLocation(value);
    setSelectedLocationId('custom');
    setFormData(prev => ({
      ...prev,
      location_id: null,
      location: value
    }));
  };

  const handleContactSelect = (value: string) => {
    setFormData(prev => ({ ...prev, contact_name_id: value || null }));
  };

  const handleOpenClientDrawer = (initialPanel?: 'locations') => {
    if (formData.client_id && clientDrawer) {
      clientDrawer.openClientDrawer(formData.client_id, initialPanel ? { initialPanel } : undefined);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData(prev => ({
      ...prev,
      [name]: value
    }));
  };

  const handleTypeSpecificChange = (type: AssetExtensionKey, field: string, value: unknown) => {
    setEditedExtensions(previous => new Set(previous).add(type));
    setFormData(prev => {
      const currentTypeData = prev[type];
      if (!currentTypeData) return prev;

      // Type guard to ensure we're working with an object
      if (typeof currentTypeData !== 'object') return prev;

      // Special handling for network device type
      if (type === 'network_device' && field === 'device_type') {
        const deviceType = String(value);
        const validDeviceTypes = ['switch', 'router', 'firewall', 'access_point', 'load_balancer'] as const;
        type DeviceType = typeof validDeviceTypes[number];

        const isValidDeviceType = (type: string): type is DeviceType =>
          validDeviceTypes.includes(type as DeviceType);

        const validDeviceType = isValidDeviceType(deviceType) ? deviceType : 'switch';

        return {
          ...prev,
          network_device: {
            ...currentTypeData,
            device_type: validDeviceType
          }
        } as AssetFormData;
      }

      // Handle other fields
      return {
        ...prev,
        [type]: {
          ...currentTypeData,
          [field]: value
        }
      } as AssetFormData;
    });
  };
  const handleSelectChange = (value: string, field: keyof AssetFormData = 'status') => {
    setFormData(prev => ({
      ...prev,
      [field]: value
    }));
  };
  const applyAssetTypeChange = (value: string) => {
    const typeFields = emptyBuiltinTypeFields(value);
    setFormData(prev => {
      const key = assetExtensionKeys.find(key => key === value);
      return { ...prev, asset_type: value, ...(key && !prev[key] ? typeFields : {}) };
    });
    if (createMode) setAsset({ asset_id: '', asset_type: value, status: 'active', ownership: formData.ownership ?? 'client', ...typeFields } as Asset);
    setAttributeErrors({});
  };
  const handleAssetTypeChange = (value: string) => {
    if (!asset) return;
    const currentExtensionKey = assetExtensionKeys.find(key => key === asset.asset_type);
    if (
      !createMode
      && formData.asset_type === asset.asset_type
      && value !== asset.asset_type
      && currentExtensionKey
      && asset[currentExtensionKey]
    ) {
      setPendingAssetType(value);
      return;
    }
    applyAssetTypeChange(value);
  };

  // Inline server-side validation message for a field path such as
  // `network_device.power_draw_watts`, so a highlighted field is never invisible.
  const renderFieldError = (path: string) => {
    const message = fieldErrors[path];
    if (!message) return null;
    return (
      <p id={`field-error-${path.replace(/[^a-zA-Z0-9]+/g, '-')}`} role="alert" className="mt-1 text-sm text-red-600">
        {message}
      </p>
    );
  };

  const renderWorkstationFields = () => {
    if (!formData.workstation) return null;

    return (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.osType', { defaultValue: 'OS type' })}
          </label>
          <AssetSpecSelect
            id="asset-workstation-os-type"
            value={formData.workstation.os_type || ''}
            onValueChange={(value) => handleTypeSpecificChange('workstation', 'os_type', value)}
            optionGroup="os"
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.osVersion', { defaultValue: 'OS version' })}
          </label>
          <Input
            value={formData.workstation.os_version || ''}
            onChange={(e) => handleTypeSpecificChange('workstation', 'os_version', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.cpuModel', { defaultValue: 'CPU model' })}
          </label>
          <Input
            value={formData.workstation.cpu_model || ''}
            onChange={(e) => handleTypeSpecificChange('workstation', 'cpu_model', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.cpuCores', { defaultValue: 'CPU cores' })}
          </label>
          <NumericInput
            className="mt-label"
            maxDecimals={0}
            value={formData.workstation.cpu_cores}
            onChange={(value) => handleTypeSpecificChange('workstation', 'cpu_cores', value ?? null)}
          />
          {renderFieldError('workstation.cpu_cores')}
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.ramGb', { defaultValue: 'RAM (GB)' })}
          </label>
          <NumericInput
            className="mt-label"
            maxDecimals={0}
            value={formData.workstation.ram_gb}
            onChange={(value) => handleTypeSpecificChange('workstation', 'ram_gb', value ?? null)}
          />
          {renderFieldError('workstation.ram_gb')}
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.storageType', { defaultValue: 'Storage type' })}
          </label>
          <AssetSpecSelect
            id="asset-workstation-storage-type"
            value={formData.workstation.storage_type || ''}
            onValueChange={(value) => handleTypeSpecificChange('workstation', 'storage_type', value)}
            optionGroup="storage"
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.storageCapacityGb', { defaultValue: 'Storage capacity (GB)' })}
          </label>
          <NumericInput
            className="mt-label"
            maxDecimals={0}
            value={formData.workstation.storage_capacity_gb}
            onChange={(value) => handleTypeSpecificChange('workstation', 'storage_capacity_gb', value ?? null)}
          />
          {renderFieldError('workstation.storage_capacity_gb')}
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.gpuModel', { defaultValue: 'GPU model' })}
          </label>
          <Input
            value={formData.workstation.gpu_model || ''}
            onChange={(e) => handleTypeSpecificChange('workstation', 'gpu_model', e.target.value)}
            className="mt-label"
          />
        </div>
      </div>
    );
  };

  const renderNetworkDeviceFields = () => {
    if (!formData.network_device) return null;

    return (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.deviceType', { defaultValue: 'Device type' })}
          </label>
          <AssetSpecSelect
            id="asset-network-device-type"
            value={formData.network_device.device_type || ''}
            onValueChange={(value) => handleTypeSpecificChange('network_device', 'device_type', value)}
            optionGroup="network"
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.managementIp', { defaultValue: 'Management IP' })}
          </label>
          <Input
            value={formData.network_device.management_ip || ''}
            onChange={(e) => handleTypeSpecificChange('network_device', 'management_ip', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.portCount', { defaultValue: 'Port count' })}
          </label>
          <NumericInput
            className="mt-label"
            maxDecimals={0}
            value={formData.network_device.port_count}
            onChange={(value) => handleTypeSpecificChange('network_device', 'port_count', value ?? null)}
          />
          {renderFieldError('network_device.port_count')}
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.firmwareVersion', { defaultValue: 'Firmware version' })}
          </label>
          <Input
            value={formData.network_device.firmware_version || ''}
            onChange={(e) => handleTypeSpecificChange('network_device', 'firmware_version', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.powerDrawWatts', { defaultValue: 'Power draw (watts)' })}
          </label>
          <NumericInput
            className="mt-label"
            value={formData.network_device.power_draw_watts}
            onChange={(value) => handleTypeSpecificChange('network_device', 'power_draw_watts', value ?? null)}
          />
          {renderFieldError('network_device.power_draw_watts')}
        </div>
        <div className="flex items-center">
          <Checkbox
            id="supports-poe"
            label={t('assetForm.fields.supportsPoe', { defaultValue: 'Supports PoE' })}
            checked={formData.network_device.supports_poe || false}
            onChange={(e) => handleTypeSpecificChange('network_device', 'supports_poe', (e.target as HTMLInputElement).checked)}
          />
        </div>
      </div>
    );
  };

  const renderServerFields = () => {
    if (!formData.server) return null;

    return (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.osType', { defaultValue: 'OS type' })}
          </label>
          <AssetSpecSelect
            id="asset-server-os-type"
            value={formData.server.os_type || ''}
            onValueChange={(value) => handleTypeSpecificChange('server', 'os_type', value)}
            optionGroup="os"
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.osVersion', { defaultValue: 'OS version' })}
          </label>
          <Input
            value={formData.server.os_version || ''}
            onChange={(e) => handleTypeSpecificChange('server', 'os_version', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.cpuModel', { defaultValue: 'CPU model' })}
          </label>
          <Input
            value={formData.server.cpu_model || ''}
            onChange={(e) => handleTypeSpecificChange('server', 'cpu_model', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.cpuCores', { defaultValue: 'CPU cores' })}
          </label>
          <NumericInput
            className="mt-label"
            maxDecimals={0}
            value={formData.server.cpu_cores}
            onChange={(value) => handleTypeSpecificChange('server', 'cpu_cores', value ?? null)}
          />
          {renderFieldError('server.cpu_cores')}
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.ramGb', { defaultValue: 'RAM (GB)' })}
          </label>
          <NumericInput
            className="mt-label"
            maxDecimals={0}
            value={formData.server.ram_gb}
            onChange={(value) => handleTypeSpecificChange('server', 'ram_gb', value ?? null)}
          />
          {renderFieldError('server.ram_gb')}
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.primaryIp', { defaultValue: 'Primary IP' })}
          </label>
          <Input
            value={formData.server.primary_ip || ''}
            onChange={(e) => handleTypeSpecificChange('server', 'primary_ip', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.raidConfig', { defaultValue: 'RAID config' })}
          </label>
          <Input
            value={formData.server.raid_config || ''}
            onChange={(e) => handleTypeSpecificChange('server', 'raid_config', e.target.value)}
            className="mt-label"
          />
        </div>
        <div className="flex items-center">
          <Checkbox
            id="is-virtual"
            label={t('assetForm.fields.virtualMachine', { defaultValue: 'Virtual machine' })}
            checked={formData.server.is_virtual || false}
            onChange={(e) => handleTypeSpecificChange('server', 'is_virtual', (e.target as HTMLInputElement).checked)}
          />
        </div>
        {formData.server.is_virtual && (
          <div>
            <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
              {t('assetForm.fields.hypervisor', { defaultValue: 'Hypervisor' })}
            </label>
            <Input
              value={formData.server.hypervisor || ''}
              onChange={(e) => handleTypeSpecificChange('server', 'hypervisor', e.target.value)}
              className="mt-label"
            />
          </div>
        )}
      </div>
    );
  };

  const renderMobileDeviceFields = () => {
    if (!formData.mobile_device) return null;

    return (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.osType', { defaultValue: 'OS type' })}
          </label>
          <AssetSpecSelect
            id="asset-mobile-os-type"
            value={formData.mobile_device.os_type || ''}
            onValueChange={(value) => handleTypeSpecificChange('mobile_device', 'os_type', value)}
            optionGroup="mobileOs"
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.osVersion', { defaultValue: 'OS version' })}
          </label>
          <Input
            value={formData.mobile_device.os_version || ''}
            onChange={(e) => handleTypeSpecificChange('mobile_device', 'os_version', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.model', { defaultValue: 'Model' })}
          </label>
          <Input
            value={formData.mobile_device.model || ''}
            onChange={(e) => handleTypeSpecificChange('mobile_device', 'model', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.imei', { defaultValue: 'IMEI' })}
          </label>
          <Input
            value={formData.mobile_device.imei || ''}
            onChange={(e) => handleTypeSpecificChange('mobile_device', 'imei', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.phoneNumber', { defaultValue: 'Phone number' })}
          </label>
          <Input
            value={formData.mobile_device.phone_number || ''}
            onChange={(e) => handleTypeSpecificChange('mobile_device', 'phone_number', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.carrier', { defaultValue: 'Carrier' })}
          </label>
          <Input
            value={formData.mobile_device.carrier || ''}
            onChange={(e) => handleTypeSpecificChange('mobile_device', 'carrier', e.target.value)}
            className="mt-label"
          />
        </div>
        <div className="flex items-center">
          <Checkbox
            id="is-supervised"
            label={t('assetForm.fields.supervisedDevice', {
              defaultValue: 'Supervised device'
            })}
            checked={formData.mobile_device.is_supervised || false}
            onChange={(e) => handleTypeSpecificChange('mobile_device', 'is_supervised', (e.target as HTMLInputElement).checked)}
          />
        </div>
      </div>
    );
  };

  const renderPrinterFields = () => {
    if (!formData.printer) return null;

    return (
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.model', { defaultValue: 'Model' })}
          </label>
          <Input
            value={formData.printer.model || ''}
            onChange={(e) => handleTypeSpecificChange('printer', 'model', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.ipAddress', { defaultValue: 'IP address' })}
          </label>
          <Input
            value={formData.printer.ip_address || ''}
            onChange={(e) => handleTypeSpecificChange('printer', 'ip_address', e.target.value)}
            className="mt-label"
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
            {t('assetForm.fields.monthlyDutyCycle', {
              defaultValue: 'Monthly duty cycle'
            })}
          </label>
          <NumericInput
            className="mt-label"
            maxDecimals={0}
            value={formData.printer.monthly_duty_cycle}
            onChange={(value) => handleTypeSpecificChange('printer', 'monthly_duty_cycle', value ?? null)}
          />
          {renderFieldError('printer.monthly_duty_cycle')}
        </div>
        <div className="flex items-center space-x-field">
          <Checkbox
            id="is-network-printer"
            label={t('assetForm.fields.networkPrinter', { defaultValue: 'Network printer' })}
            checked={formData.printer.is_network_printer || false}
            onChange={(e) => handleTypeSpecificChange('printer', 'is_network_printer', (e.target as HTMLInputElement).checked)}
          />
          <Checkbox
            id="supports-color"
            label={t('assetForm.fields.colorSupport', { defaultValue: 'Color support' })}
            checked={formData.printer.supports_color || false}
            onChange={(e) => handleTypeSpecificChange('printer', 'supports_color', (e.target as HTMLInputElement).checked)}
          />
          <Checkbox
            id="supports-duplex"
            label={t('assetForm.fields.duplexSupport', { defaultValue: 'Duplex support' })}
            checked={formData.printer.supports_duplex || false}
            onChange={(e) => handleTypeSpecificChange('printer', 'supports_duplex', (e.target as HTMLInputElement).checked)}
          />
        </div>
      </div>
    );
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!asset) return;

    // Edit payloads merge into stored attributes, so omitted required fields
    // (including redacted fields) are not missing writes. Provided required
    // fields still fail when blank. Switching to another type is a create-like
    // operation for that schema, so all of its required fields must be set.
    const attributeIssues = customTypeFields.length > 0
      ? validateAttributesAgainstSchema(customTypeFields, customAttributes, {
          requireAll: createMode || formData.asset_type !== asset.asset_type,
        })
      : [];
    if (attributeIssues.length > 0) {
      setAttributeErrors(Object.fromEntries(attributeIssues.map((issue) => [issue.key, issue.message])));
      const summary = t('assetForm.errors.validation', {
        defaultValue: 'Please fix the highlighted fields before saving.',
      });
      setSaveError(summary);
      toast.error(summary);
      return;
    }
    setAttributeErrors({});

    if (isMspOwned && !formData.client_id) {
      const missingCompanyMessage =
        tenantOwnClientError ??
        t('assetForm.errors.mspDefaultCompanyMissing', {
          defaultValue: 'No default company is configured for your organization. Set a default company in settings before saving an MSP-owned asset.',
        });
      setSaveError(missingCompanyMessage);
      toast.error(missingCompanyMessage);
      return;
    }

    setSaving(true);
    setSaveError(null);
    setFieldErrors({});

    try {
      // Format the data before sending
      const formattedData = {
        ...formData,
        // Convert dates to ISO strings if they exist, otherwise undefined
        purchase_date: formData.purchase_date 
          ? new Date(formData.purchase_date + 'T00:00:00Z').toISOString()
          : undefined,
        warranty_end_date: formData.warranty_end_date
          ? new Date(formData.warranty_end_date + 'T00:00:00Z').toISOString()
          : undefined,
        // Ensure optional fields are undefined instead of empty strings
        location: formData.location?.trim() || undefined,
        serial_number: formData.serial_number?.trim() || undefined,
        // Procurement fields: an emptied input means "clear", so send null
        // (cleanedData drops undefined and '' but keeps null).
        manufacturer: formData.manufacturer?.trim() || null,
        model: formData.model?.trim() || null,
        vendor_id: formData.vendor_id || null,
        // Only ever send a profile the client still offers. When a client is
        // left with one active profile the select disappears, and sending the
        // stored id anyway made the asset unsaveable for good.
        billing_profile_id: billingProfileSelectable ? formData.billing_profile_id || null : null,
        purchase_cost: parseMoneyToMinorUnits(numberToText(purchaseCostInput)),
        order_number: formData.order_number?.trim() || null,
        // F309/F310: submit only schema-declared keys — the server merges into
        // assets.attributes so sibling namespaces (e.g. hudu_fields) survive.
        attributes: customTypeFields.length > 0
          ? pickSchemaAttributes(customTypeFields, customAttributes)
          : undefined,
      };

      // Format workstation data if it exists
      if (formData.workstation) {
        formattedData.workstation = {
          ...formData.workstation,
          os_type: formData.workstation.os_type?.trim(),
          os_version: formData.workstation.os_version?.trim(),
          cpu_model: formData.workstation.cpu_model?.trim(),
          storage_type: formData.workstation.storage_type?.trim(),
          gpu_model: formData.workstation.gpu_model?.trim() || undefined,
          installed_software: Array.isArray(formData.workstation.installed_software) 
            ? formData.workstation.installed_software 
            : []
        };
      }

      // Format network device data if it exists
      if (formData.network_device) {
        const deviceType = formData.network_device.device_type?.trim();
        // Type guard for network device type
        const isValidDeviceType = (type: string): type is NetworkDeviceAsset['device_type'] =>
          ['switch', 'router', 'firewall', 'access_point', 'load_balancer'].includes(type);

        // Validate device type
        const validDeviceType = isValidDeviceType(deviceType) ? deviceType : 'switch';

        formattedData.network_device = {
          ...formData.network_device,
          device_type: validDeviceType,
          management_ip: formData.network_device.management_ip?.trim(),
          firmware_version: formData.network_device.firmware_version?.trim(),
          vlan_config: formData.network_device.vlan_config || {},
          port_config: formData.network_device.port_config || {}
        };
      }

      // Format server data if it exists
      if (formData.server) {
        formattedData.server = {
          ...formData.server,
          os_type: formData.server.os_type?.trim(),
          os_version: formData.server.os_version?.trim(),
          cpu_model: formData.server.cpu_model?.trim(),
          storage_config: Array.isArray(formData.server.storage_config) 
            ? formData.server.storage_config 
            : [],
          raid_config: formData.server.raid_config?.trim() || undefined,
          hypervisor: formData.server.hypervisor?.trim() || undefined,
          network_interfaces: Array.isArray(formData.server.network_interfaces) 
            ? formData.server.network_interfaces 
            : [],
          primary_ip: formData.server.primary_ip?.trim() || undefined,
          installed_services: Array.isArray(formData.server.installed_services) 
            ? formData.server.installed_services 
            : []
        };
      }

      // Format mobile device data if it exists
      if (formData.mobile_device) {
        formattedData.mobile_device = {
          ...formData.mobile_device,
          os_type: formData.mobile_device.os_type?.trim(),
          os_version: formData.mobile_device.os_version?.trim(),
          model: formData.mobile_device.model?.trim(),
          imei: formData.mobile_device.imei?.trim() || undefined,
          phone_number: formData.mobile_device.phone_number?.trim() || undefined,
          carrier: formData.mobile_device.carrier?.trim() || undefined,
          installed_apps: Array.isArray(formData.mobile_device.installed_apps) 
            ? formData.mobile_device.installed_apps 
            : []
        };
      }

      // Format printer data if it exists
      if (formData.printer) {
        formattedData.printer = {
          ...formData.printer,
          model: formData.printer.model?.trim(),
          ip_address: formData.printer.ip_address?.trim() || undefined,
          supported_paper_types: Array.isArray(formData.printer.supported_paper_types) 
            ? formData.printer.supported_paper_types 
            : [],
          supply_levels: formData.printer.supply_levels || {}
        };
      }

      // Keep other type drafts locally, but only submit details for the selected type.
      for (const key of assetExtensionKeys) {
        if (key !== formData.asset_type) delete formattedData[key];
      }

      // Remove any undefined or empty string values from the root object
      const cleanedData = Object.fromEntries(
        Object.entries(formattedData).filter(([, value]) => 
          value !== undefined && value !== ''
        )
      ) as UpdateAssetRequest;

      // F024: the holder is saved through the checkout engine, never as a direct assignee write.
      if (assetCheckoutFlag) delete (cleanedData as Record<string, unknown>).contact_name_id;

      const safeFormData = retainReadableAssetUpdateFields(cleanedData, asset, editedExtensions);

      // updateAsset RETURNS expected failures (validation, permission, not found)
      // rather than throwing: Next.js masks thrown messages in production builds.
      const result = createMode
        ? await createAsset({ ...cleanedData, asset_tag: automaticTag ? '' : cleanedData.asset_tag } as CreateAssetInput)
        : await updateAsset(assetId!, safeFormData);

      if (isAssetValidationError(result)) {
        const nextFieldErrors: Record<string, string> = {};
        for (const issue of result.validationIssues) {
          const key = issue.path.join('.');
          if (key && !nextFieldErrors[key]) nextFieldErrors[key] = issue.message;
        }
        setFieldErrors(nextFieldErrors);
        const summary = t('assetForm.errors.validation', {
          defaultValue: 'Please fix the highlighted fields before saving.',
        });
        setSaveError(summary);
        toast.error(summary);
        return;
      }

      const expectedError = assetActionErrorFrom(result);
      if (expectedError) {
        const message = assetActionErrorMessage(expectedError);
        setSaveError(message);
        toast.error(message);
        return;
      }

      if (createMode) {
        const created = result as Asset;
        // The asset exists from here on, so a refused holder does not make the form ask before leaving.
        setAssetBaseline({ formData: withoutUnusedTag(formData, automaticTag), customAttributes, purchaseCostInput });
        setHolderBaseline(holder);
        if (assetCheckoutFlag && holder.id) {
          // The asset exists now, so a refused checkout must not block leaving the form (or re-create the asset).
          const holderResult = await applyAssetHolder(created.asset_id, null, holder);
          if (!holderResult.ok) {
            toast.error(t('assetForm.errors.holderSaveFailedCreate', {
              defaultValue: 'Asset {{tag}} was created, but it could not be checked out: {{message}}',
              tag: created.asset_tag,
              message: holderResult.message,
            }));
          }
        }
        toast.success(t('assetForm.create.success', { defaultValue: 'Asset {{tag}} created', tag: created.asset_tag }));
        if (addAnother) {
          setFormData(clearForNextAsset);
          // From the submitted values, so a field changed while the save was running still counts as an edit.
          setAssetBaseline({
            formData: clearForNextAsset(formData),
            customAttributes: {},
            purchaseCostInput: undefined,
          });
          setCustomAttributes({});
          setPurchaseCostInput(undefined);
          setAutomaticTag(true);
          setPreviewRevision((revision) => revision + 1);
          setSaveError(null);
        } else {
          onSaved?.();
          router.push(`/msp/assets/${created.asset_id}`);
          router.refresh();
        }
        return;
      }

      // The asset fields are saved from here on, whatever happens to the holder or the cache refresh.
      setAssetBaseline({ formData, customAttributes, purchaseCostInput });

      if (assetCheckoutFlag && openHolderLoaded) {
        const holderResult = await applyAssetHolder(assetId!, openHolder, holder, formData.status);
        if (!holderResult.ok) {
          // The asset fields are saved; keep the form open so the holder can be corrected and saved again.
          const message = t('assetForm.errors.holderSaveFailed', {
            defaultValue: 'Asset saved, but the holder was not changed: {{message}}',
            message: holderResult.message,
          });
          setSaveError(message);
          toast.error(message);
          await mutateCache(matchAssetCacheKeys([assetId!]));
          return;
        }
        setHolderBaseline(holder);
      }

      // The detail page renders from the client-side asset cache, so
      // router.refresh() alone leaves its tiles on the pre-save values until a
      // reload — saving a new status kept showing the old one.
      await mutateCache(matchAssetCacheKeys([assetId!]));

      if (onSaved) {
        onSaved();
        router.refresh();
      } else {
        router.push(withReturnFilters(`/msp/assets/${assetId}`, returnFilters));
        router.refresh();
      }
    } catch (error) {
      // Only an unexpected failure (network, server crash) lands here.
      console.error('Error updating asset:', error);
      const summary = t('assetForm.errors.updateFailed', { defaultValue: 'Failed to update asset' });
      setSaveError(summary);
      toast.error(summary);
    } finally {
      setSaving(false);
    }
  };

  const unsavedChanges = useContext(UnsavedChangesContext);
  // Asks before discarding unsaved edits where the page provides the guard.
  const leave = (action: () => void) => {
    if (unsavedChanges) unsavedChanges.confirmNavigation(action);
    else action();
  };
  // One click on Back returns to the Assets list as the user left it, not to the asset detail page.
  // Callers that pass onBack skip BackNav's unsaved-changes check, so the guard is repeated here.
  const goBackToAssets = () => leave(() => router.push(assetListHref(returnFilters)));

  if (loading) {
    return (
        <div id="asset-form-loading" className="flex min-h-[400px] items-center justify-center">
          <div className="flex items-center gap-toolbar rounded-lg border border-dashed border-[rgb(var(--color-border-200))] px-tile-x py-2 text-sm text-[rgb(var(--color-text-500))]">
            <Spinner size="sm" className="text-primary-500" />
            {t('assetForm.loading.assetDetails', { defaultValue: 'Loading asset details...' })}
          </div>
        </div>
      );
  }

  if (loadError || !asset) {
    return (
      <div id="asset-form-error" className="flex items-center justify-center min-h-[400px]">
        <div className="text-red-500">
          {loadError || t('assetForm.errors.assetNotFound', { defaultValue: 'Asset not found' })}
        </div>
      </div>
    );
  }

  return (
    <div id="asset-form-container">
      {!createMode && !hideActions && (
        <RecordHeading
          id="asset-form-header"
          back={<BackNav id="asset-form-back" backTo="assets" onBack={goBackToAssets} />}
          title={asset.name}
          subtitle={t('assetForm.heading', { defaultValue: 'Edit asset' })}
        />
      )}

      <form
        id="asset-edit-form"
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
        className="space-y-field"
      >
        <Card id="basic-info-section" className="p-card border border-[rgb(var(--color-border-200))] space-y-field">
          <div id="asset-type-icon" className="flex flex-col items-center">
            {getAssetTypeIcon()}
            <span className="text-xl font-medium text-[rgb(var(--color-text-900))]">
              {t('assetForm.sections.basicInformation', {
                defaultValue: 'Basic information'
              })}
            </span>
          </div>

          <div className="space-y-field">
            <div>
              <span className="text-lg font-medium text-[rgb(var(--color-text-900))]">
                {t('assetForm.sections.clientAndLocation', {
                  defaultValue: 'Client & location'
                })}
              </span>
              <div className="mt-field grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
                <div>
                  <label htmlFor="asset-client-select" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.client', { defaultValue: 'Client' })}
                  </label>
                  <ClientPicker
                    id="asset-client-select"
                    selectedClientId={formData.client_id || null}
                    knownClients={
                      tenantOwnClient
                        ? [{ client_id: tenantOwnClient.client_id, client_name: tenantOwnClient.client_name }]
                        : undefined
                    }
                    onSelect={(id) => {
                      if (isMspOwned) return;
                      // The picker can emit null (clear); an asset keeps its client.
                      if (id) handleClientChange(id);
                    }}
                    filterState={clientFilterState}
                    onFilterStateChange={setClientFilterState}
                    clientTypeFilter={clientTypeFilter}
                    onClientTypeFilterChange={setClientTypeFilter}
                    placeholder={
                      isMspOwned && tenantOwnClientLoading
                        ? t('assetForm.placeholders.loadingOwnCompany', { defaultValue: 'Loading your company…' })
                        : t('assetForm.placeholders.selectClient', { defaultValue: 'Select client' })
                    }
                    disabled={saving || isMspOwned}
                    className="mt-label"
                  />
                  {isMspOwned && tenantOwnClientError && (
                    <Alert id="asset-msp-client-error" variant="destructive" className="mt-2" role="alert">
                      <AlertDescription>{tenantOwnClientError}</AlertDescription>
                    </Alert>
                  )}
                  {isMspOwned && !tenantOwnClientError && (
                    <p id="asset-msp-client-hint" className="mt-2 text-sm text-[rgb(var(--color-text-600))]">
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
                  {formData.client_id && (
                    <div className="mt-head text-sm text-[rgb(var(--color-text-600))] flex flex-wrap items-center gap-toolbar">
                      <MapPin className="h-4 w-4 text-primary-500" />
                      <button
                        type="button"
                        onClick={() => void handleOpenClientDrawer()}
                        className="inline-flex items-center gap-1 text-primary-600 hover:text-primary-500"
                      >
                        {t('assetForm.actions.viewClient', { defaultValue: 'View client' })}
                        <ExternalLink className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div>
                  <label htmlFor="asset-location-select" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.primaryLocation', { defaultValue: 'Primary location' })}
                  </label>
                  <CustomSelect
                    id="asset-location-select"
                    value={selectedLocationId}
                    onValueChange={handleLocationSelect}
                    options={locationOptions}
                    placeholder={formData.client_id
                      ? (locationsLoading
                        ? t('assetForm.placeholders.loadingLocations', { defaultValue: 'Loading locations…' })
                        : t('assetForm.placeholders.selectLocation', { defaultValue: 'Select a location' }))
                      : t('assetForm.placeholders.selectClientFirst', {
                        defaultValue: 'Select a client first'
                      })}
                    disabled={!formData.client_id || locationsLoading}
                    className="mt-label"
                  />
                  {locationsLoading && (
                    <p className="mt-help text-sm text-[rgb(var(--color-text-600))]">
                      {t('assetForm.placeholders.loadingLocations', {
                        defaultValue: 'Loading locations…'
                      })}
                    </p>
                  )}
                  {locationsError && (
                    <p className="mt-fact text-sm text-red-600">{locationsError}</p>
                  )}
                  {!locationsLoading && formData.client_id && clientLocations.length === 0 && !locationsError && (
                    <Alert variant="info" className="mt-head">
                      <AlertDescription>
                        {t('assetForm.alerts.noLocationsSaved', {
                          defaultValue: 'This client doesn’t have any saved locations yet. Use custom entry or create one from the client record.'
                        })}
                      </AlertDescription>
                    </Alert>
                  )}
                  {selectedLocationId === 'custom' && (
                    <Input
                      id="custom-location-input"
                      className="mt-block"
                      value={customLocation}
                      onChange={(e) => handleCustomLocationChange(e.target.value)}
                      placeholder={t('assetForm.placeholders.customLocation', {
                        defaultValue: 'Enter a custom location or area'
                      })}
                    />
                  )}
                  {formData.client_id && (
                    clientDrawer ? (
                      // Stay in the drawer — navigating to the client page would
                      // discard the half-edited asset form behind it. No
                      // ExternalLink icon here: nothing is being left.
                      <button
                        type="button"
                        id="asset-form-edit-locations"
                        onClick={() => handleOpenClientDrawer('locations')}
                        className="mt-2 inline-flex items-center gap-1 text-sm text-primary-600 hover:text-primary-500"
                      >
                        <MapPin className="h-3.5 w-3.5" />
                        {t('assetForm.actions.manageClientLocations', {
                          defaultValue: 'Manage client locations'
                        })}
                      </button>
                    ) : (
                      <Link
                        id="asset-form-edit-locations"
                        href={`/msp/clients/${formData.client_id}?panel=locations`}
                        className="mt-2 inline-flex items-center gap-1 text-sm text-primary-600 hover:text-primary-500"
                      >
                        {t('assetForm.actions.manageClientLocations', {
                          defaultValue: 'Manage client locations'
                        })}
                        <ExternalLink className="h-3.5 w-3.5" />
                      </Link>
                    )
                  )}
                </div>

                {assetCheckoutFlag ? (
                  <AssetHolderField
                    id="asset-holder-field"
                    value={holder}
                    onChange={setHolder}
                    clientId={formData.client_id}
                    ownership={formData.ownership ?? 'client'}
                    excludeAssetId={createMode ? null : assetId}
                    valueLabel={openHolder?.kind === 'asset' && openHolder.id === holder.id ? openHolder.name : null}
                    valueClientId={openHolder?.clientId ?? null}
                    disabled={saving}
                  />
                ) : (
                  <div>
                    <label htmlFor="asset-contact-select" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                      {t('assetForm.fields.assignedTo', { defaultValue: 'Assigned to' })}
                    </label>
                    <ContactPicker
                      id="asset-contact-select"
                      label={t('assetForm.fields.assignedTo', { defaultValue: 'Assigned to' })}
                      contacts={clientContacts}
                      value={formData.contact_name_id ?? ''}
                      onValueChange={handleContactSelect}
                      clientId={formData.client_id || undefined}
                      placeholder={formData.client_id
                        ? (contactsLoading
                          ? t('assetForm.placeholders.loadingContacts', { defaultValue: 'Loading contacts…' })
                          : t('assetForm.placeholders.selectContact', { defaultValue: 'Select a contact' }))
                        : t('assetForm.placeholders.selectClientFirst', {
                          defaultValue: 'Select a client first'
                        })}
                      disabled={!formData.client_id || contactsLoading || saving}
                      buttonWidth="full"
                    />
                    {contactsError && (
                      <p className="mt-help text-sm text-red-600">{contactsError}</p>
                    )}
                    <p className="mt-fact text-sm text-[rgb(var(--color-text-600))]">
                      {t('assetForm.help.assignedTo', {
                        defaultValue: 'In the client portal, people with limited visibility see this device only if it is assigned to them or to someone who reports to them.'
                      })}
                    </p>
                  </div>
                )}
              </div>
            </div>

            <div className="border-t border-[rgb(var(--color-border-200))] pt-field">
              <span className="text-lg font-medium text-[rgb(var(--color-text-900))]">
                {t('assetForm.sections.assetBasics', { defaultValue: 'Asset basics' })}
              </span>
              <div className="mt-field grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
                <div className="md:col-span-2">
                  <label htmlFor="name" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.name', { defaultValue: 'Name' })}
                  </label>
                  <Input
                    id="name"
                    name="name"
                    value={formData.name}
                    onChange={handleInputChange}
                    required
                    className="mt-label"
                  />
                </div>
                <div>
                  <label htmlFor="asset_tag" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.assetTag', { defaultValue: 'Asset tag' })}
                  </label>
                  {createMode && <div className="mb-field"><Checkbox id="asset-auto-number" label={t('assetForm.create.autoTag', { defaultValue: 'Assign next automatic tag' })} checked={automaticTag} onChange={(event) => setAutomaticTag(event.target.checked)} /></div>}
                  {createMode && automaticTag
                    ? <p id="asset-number-preview" className="mb-head text-sm text-[rgb(var(--color-text-600))]">{tagPreview.status === 'ready' || tagPreview.status === 'no-client'
                        ? t('assetForm.create.preview', { defaultValue: 'Next tag preview: {{tag}} (preview does not reserve a number)', tag: tagPreview.status === 'ready' ? tagPreview.tag : t('assetForm.create.selectClient', { defaultValue: 'Select a client to preview' }) })
                        : assetTagPreviewMessage(tagPreview.status, t)}</p>
                    : <Input
                      id="asset_tag"
                      name="asset_tag"
                      value={formData.asset_tag}
                      onChange={handleInputChange}
                      required={!createMode || !automaticTag}
                      className="mt-label"
                    />}
                  {renderFieldError('asset_tag')}
                </div>
                <div>
                  <label htmlFor="serial_number" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.serialNumber', { defaultValue: 'Serial number' })}
                  </label>
                  <Input
                    id="serial_number"
                    name="serial_number"
                    value={formData.serial_number}
                    onChange={handleInputChange}
                    className="mt-label"
                  />
                </div>
                <div>
                  <label htmlFor="asset-type-select" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.assetType', { defaultValue: 'Type' })}
                  </label>
                  <CustomSelect
                    id="asset-type-select"
                    value={formData.asset_type}
                    onValueChange={handleAssetTypeChange}
                    options={assetTypeOptions}
                    disabled={saving}
                    className="mt-label"
                  />
                </div>
                <div>
                  <label htmlFor="status" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.status', { defaultValue: 'Status' })}
                  </label>
                  <CustomSelect
                    id="status-select"
                    value={formData.status}
                    onValueChange={handleSelectChange}
                    options={statusOptions}
                    className="mt-label"
                  />
                </div>
                <div>
                  <label htmlFor="ownership-select" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.ownership', { defaultValue: 'Ownership' })}
                  </label>
                  <CustomSelect
                    id="ownership-select"
                    value={formData.ownership ?? 'client'}
                    onValueChange={(value) => handleOwnershipChange(value as 'client' | 'msp')}
                    options={[
                      { value: 'client', label: t('assetForm.ownership.client', { defaultValue: 'Client-owned' }) },
                      { value: 'msp', label: t('assetForm.ownership.msp', { defaultValue: 'MSP-owned' }) },
                    ]}
                    className="mt-label"
                  />
                </div>
                {assetCheckoutFlag && !isMspOwned ? (
                  <div className="flex items-end pb-1">
                    {/* S41 / F064: formData.requestable is only ever set here, so with the flag off it is never sent. */}
                    <Checkbox
                      id="asset-requestable"
                      label={t('assetForm.fields.requestable', { defaultValue: 'Requestable' })}
                      checked={formData.requestable ?? asset?.requestable ?? false}
                      onChange={(event) => setFormData((prev) => ({ ...prev, requestable: event.target.checked }))}
                    />
                  </div>
                ) : null}
                <div>
                  <label htmlFor="purchase_date" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
                    {t('assetForm.fields.purchaseDate', { defaultValue: 'Purchase date' })}
                  </label>
                  <DatePicker
                    id="purchase_date"
                    value={calendarDateToLocalDate(formData.purchase_date)}
                    onChange={(date) => {
                      setFormData(prev => ({
                        ...prev,
                        purchase_date: toCalendarDateString(date) ?? ''
                      }));
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="warranty_end_date" className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-label">
                    {t('assetForm.fields.warrantyEndDate', {
                      defaultValue: 'Warranty end date'
                    })}
                  </label>
                  <DatePicker
                    id="warranty_end_date"
                    value={calendarDateToLocalDate(formData.warranty_end_date)}
                    onChange={(date) => {
                      setFormData(prev => ({
                        ...prev,
                        warranty_end_date: toCalendarDateString(date) ?? ''
                      }));
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="border-t border-[rgb(var(--color-border-200))] pt-field">
              <span className="text-lg font-medium text-[rgb(var(--color-text-900))]">
                {t('assetForm.sections.procurement', { defaultValue: 'Make & purchase' })}
              </span>
              <div className="mt-field grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
                <div>
                  <label htmlFor="asset-manufacturer-input" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.manufacturer', { defaultValue: 'Manufacturer' })}
                  </label>
                  <Input
                    id="asset-manufacturer-input"
                    name="manufacturer"
                    value={formData.manufacturer ?? ''}
                    onChange={handleInputChange}
                    className="mt-label"
                  />
                </div>
                <div>
                  <label htmlFor="asset-model-input" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.model', { defaultValue: 'Model' })}
                  </label>
                  <Input
                    id="asset-model-input"
                    name="model"
                    value={formData.model ?? ''}
                    onChange={handleInputChange}
                    className="mt-label"
                  />
                </div>
                <div>
                  <label htmlFor="asset-vendor-select" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.vendor', { defaultValue: 'Vendor' })}
                  </label>
                  <CustomSelect
                    id="asset-vendor-select"
                    value={formData.vendor_id ?? ''}
                    onValueChange={(value) => setFormData(prev => ({ ...prev, vendor_id: value || null }))}
                    options={vendorOptions}
                    placeholder={t('assetForm.placeholders.selectVendor', { defaultValue: 'Select a vendor' })}
                    disabled={saving}
                    className="mt-label"
                  />
                  <CreateButton
                    id="asset-form-create-vendor"
                    variant="link"
                    href="/msp/inventory?tab=vendors"
                    className="mt-field"
                    label={t('assetForm.actions.createVendor', { defaultValue: 'New vendor' })}
                  />
                </div>
                <div>
                  <label htmlFor="asset-purchase-cost-input" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.purchaseCost', { defaultValue: 'Purchase cost' })}
                  </label>
                  <CurrencyInput
                    id="asset-purchase-cost-input"
                    name="purchase_cost_display"
                    className="mt-label"
                    currencyCode={formData.purchase_cost_currency || undefined}
                    min={0}
                    value={purchaseCostInput}
                    onChange={setPurchaseCostInput}
                  />
                  {formData.purchase_cost_currency && (
                    <p className="mt-help text-sm text-[rgb(var(--color-text-600))]">
                      {formData.purchase_cost_currency}
                    </p>
                  )}
                </div>
                {billingProfiles.length > 1 ? (
                  <div>
                    <label htmlFor="asset-billing-profile-select" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                      {t('assetForm.fields.billingProfile', { defaultValue: 'Billing profile' })}
                    </label>
                    <CustomSelect
                      id="asset-billing-profile-select"
                      value={formData.billing_profile_id ?? ''}
                      onValueChange={(value) => setFormData(prev => ({ ...prev, billing_profile_id: value || null }))}
                      options={[
                        { value: '', label: t('assetForm.placeholders.clientDefaultProfile', { defaultValue: 'Client default' }) },
                        ...billingProfiles.map((profile) => ({ value: profile.billing_profile_id, label: profile.name })),
                      ]}
                      disabled={saving}
                      className="mt-label"
                    />
                  </div>
                ) : null}
                <div>
                  <label htmlFor="asset-order-number-input" className="block text-sm font-medium text-[rgb(var(--color-text-700))]">
                    {t('assetForm.fields.orderNumber', { defaultValue: 'Order no.' })}
                  </label>
                  <Input
                    id="asset-order-number-input"
                    name="order_number"
                    value={formData.order_number ?? ''}
                    onChange={handleInputChange}
                    className="mt-label"
                  />
                </div>
              </div>
            </div>
          </div>
        </Card>

        {customTypeFields.length > 0 && (
          <Card id="custom-type-details" className="p-card border border-[rgb(var(--color-border-200))]">
            <span className="text-xl font-medium block mb-block text-[rgb(var(--color-text-900))]">
              {selectedTypeEntry?.is_builtin
                ? t('assetForm.additionalFields', { defaultValue: 'Additional fields' })
                : t('assetForm.typeDetails.custom', {
                    defaultValue: '{{typeName}} details',
                    typeName: selectedTypeEntry?.name,
                  })}
            </span>
            <CustomTypeFieldsPanel
              fields={customTypeFields}
              values={customAttributes}
              errors={attributeErrors}
              onChange={(key, value) => {
                setCustomAttributes(prev => ({ ...prev, [key]: value }));
                setAttributeErrors(prev => {
                  if (!(key in prev)) return prev;
                  const { [key]: _removed, ...rest } = prev;
                  return rest;
                });
              }}
              idPrefix="asset-edit"
              disabled={saving}
            />
          </Card>
        )}

        {assetExtensionKeys.some(key => key === formData.asset_type) && (
          <Card id="type-specific-details" className="p-card border border-[rgb(var(--color-border-200))]">
            <span className="text-xl font-medium block mb-block text-[rgb(var(--color-text-900))]">
              {formData.asset_type === 'workstation'
                ? t('assetForm.typeDetails.workstation', { defaultValue: 'Workstation details' })
                : formData.asset_type === 'network_device'
                  ? t('assetForm.typeDetails.networkDevice', {
                    defaultValue: 'Network device details'
                  })
                  : formData.asset_type === 'server'
                    ? t('assetForm.typeDetails.server', { defaultValue: 'Server details' })
                    : formData.asset_type === 'mobile_device'
                      ? t('assetForm.typeDetails.mobileDevice', {
                        defaultValue: 'Mobile device details'
                      })
                      : t('assetForm.typeDetails.printer', {
                        defaultValue: 'Printer details'
                      })}
            </span>
            {formData.asset_type === 'workstation' && renderWorkstationFields()}
            {formData.asset_type === 'network_device' && renderNetworkDeviceFields()}
            {formData.asset_type === 'server' && renderServerFields()}
            {formData.asset_type === 'mobile_device' && renderMobileDeviceFields()}
            {formData.asset_type === 'printer' && renderPrinterFields()}
          </Card>
        )}

        {!hideActions && (
          <div id="form-actions" className="flex justify-end gap-toolbar">
            {createMode && <Checkbox id="asset-add-another" label={t('assetForm.create.addAnother', { defaultValue: 'Save and add another' })} checked={addAnother} onChange={(event) => setAddAnother(event.target.checked)} />}
            <Button
              id="cancel-button"
              type="button"
              variant="outline"
              onClick={() => {
                if (onCancel) onCancel();
                else if (returnFilters && !createMode && assetId) leave(() => router.push(withReturnFilters(`/msp/assets/${assetId}`, returnFilters)));
                else leave(() => router.back());
              }}
              disabled={saving}
            >
              {t('common.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              id="save-button"
              type="submit"
              disabled={saving}
            >
              {saving
                ? t('common:actions.saving')
                : (createMode ? t('assetForm.create.submit', { defaultValue: 'Create asset' }) : t('common:actions.saveChanges'))}
            </Button>
          </div>
        )}

        {saveError && (
          <div ref={saveErrorRef} id="form-error" className="mt-2 rounded-md border border-red-200 bg-red-50 p-tile text-sm text-red-700">
            <div className="font-medium">{saveError}</div>
            {Object.keys(fieldErrors).length > 0 && (
              <ul id="form-field-errors" className="mt-fact list-disc pl-5">
                {Object.entries(fieldErrors).map(([path, message]) => (
                  <li key={path}>
                    <span className="font-code">{path}</span>: {message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </form>
      <ConfirmationDialog
        id="asset-type-change-confirmation-dialog"
        isOpen={pendingAssetType !== null}
        onClose={() => setPendingAssetType(null)}
        onConfirm={() => {
          if (pendingAssetType) applyAssetTypeChange(pendingAssetType);
          setPendingAssetType(null);
        }}
        title={t('assetForm.typeChangeConfirmation.title', { defaultValue: 'Change asset type?' })}
        message={t('assetForm.typeChangeConfirmation.message', {
          defaultValue: 'Changing the asset type and saving will permanently delete the saved hardware details for this asset. This cannot be undone. Continue?',
        })}
        confirmLabel={t('assetForm.typeChangeConfirmation.confirm', { defaultValue: 'Change type' })}
      />
    </div>
  );
}
