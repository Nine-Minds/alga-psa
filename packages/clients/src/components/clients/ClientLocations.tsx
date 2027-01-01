'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { formatPostalAddress } from '@alga-psa/core/address';
import { displayAddressField, displayCountry } from '@alga-psa/core/formatters';
import { isClientLocationFieldWriteRestricted } from '@alga-psa/authorization/clientFieldRedaction';
import type { ClientLocationMutation, ClientQuickViewAccess, IClientLocation, ClientLocationView } from '@alga-psa/types';
import { 
  getClientLocations,
  getClientLocationContacts,
  createClientLocation, 
  updateClientLocation, 
  deleteClientLocation,
  setDefaultClientLocation 
} from '@alga-psa/clients/actions';
import { getActiveTaxRegionsAsync } from '../../lib/billingHelpers';
import { getAllCountries, getTenantDefaultCountry, ICountry } from '@alga-psa/clients/actions';
import { ITaxRegion } from '@alga-psa/types';
import CountryPicker from '@alga-psa/ui/components/CountryPicker';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Input } from '@alga-psa/ui/components/Input';
import { PhoneInput } from '@alga-psa/ui/components/PhoneInput';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import { Label } from '@alga-psa/ui/components/Label';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Switch } from '@alga-psa/ui/components/Switch';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { BillingProfilePicker } from '@alga-psa/ui/components/BillingProfilePicker';
import { getClientBillingProfiles } from '../../actions/clientBillingProfileActions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Edit2, Trash2, MapPin, Star, ChevronDown, ChevronRight, HardDrive } from 'lucide-react';
import { useOptionalClientCrossFeature } from '../../context/ClientCrossFeatureContext';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Skeleton } from '@alga-psa/ui/components/Skeleton';
import Spinner from '@alga-psa/ui/components/Spinner';
import { useToast } from '@alga-psa/ui';
import { useAutomationIdAndRegister } from '@alga-psa/ui/ui-reflection/useAutomationIdAndRegister';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { ReflectionParentContext } from '@alga-psa/ui/ui-reflection/ReflectionParentContext';
import { DialogComponent, FormFieldComponent } from '@alga-psa/ui/ui-reflection/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { interpolateFallback } from '@alga-psa/ui/lib/i18n/interpolateFallback';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { ClientLocationContact } from '../../actions/clientLocationActions';
import Link from 'next/link';

type ClientLocationActionError = ActionMessageError | ActionPermissionError;

function isClientLocationActionError(value: unknown): value is ClientLocationActionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

interface ClientLocationsProps {
  clientId: string;
  isEditing: boolean;
  /** Show the location contact roster. */
  showContacts?: boolean;
  /** Optional MSP-only held equipment panel. */
  showEquipment?: boolean;
  sourceProjectId?: string;
  /** Quick-view callers must provide the authorized, field-masked loader. */
  loadLocations?: () => Promise<ClientLocationView[] | null>;
  /** Client-level masks are available for creation even when the client has no locations. */
  creationAccess?: Pick<ClientQuickViewAccess, 'redactedFields' | 'writeRestrictedFields'>;
  /** Quick-view caller applies source-project and field-mask checks before a location update. */
  mutateLocation?: (mutation: ClientLocationMutation) => Promise<void | ClientLocationActionError>;
  updateLocation?: (locationId: string, patch: Partial<Omit<IClientLocation, 'location_id' | 'tenant' | 'client_id' | 'created_at'>>) => Promise<void | ClientLocationActionError>;
}

/**
 * Sanitizes a string to be used as a valid HTML ID or data-automation-id
 * Removes or replaces characters that are invalid in HTML IDs
 * @param input - The input string to sanitize
 * @returns A sanitized string safe for use as HTML ID
 */
const sanitizeIdString = (input: string): string => {
  return input
    .toLowerCase()
    .replace(/[^a-zA-Z0-9\s-]/g, '') // Remove all special characters except spaces and hyphens
    .replace(/\s+/g, '-')             // Replace spaces with hyphens
    .replace(/-+/g, '-')              // Replace multiple consecutive hyphens with single hyphen
    .replace(/^-|-$/g, '');           // Remove leading/trailing hyphens
};

interface LocationFormData {
  location_name: string;
  address_line1: string;
  address_line2: string;
  address_line3: string;
  city: string;
  state_province: string;
  postal_code: string;
  country_code: string;
  country_name: string;
  region_code: string | null;
  phone: string;
  phone_extension: string;
  fax: string;
  fax_extension: string;
  email: string;
  notes: string;
  is_billing_address: boolean;
  is_shipping_address: boolean;
  is_default: boolean;
  default_billing_profile_id: string | null;
}

interface LocationCardProps {
  location: ClientLocationView;
  onEdit: (location: ClientLocationView) => void;
  onDelete: (locationId: string) => void;
  onSetDefault: (locationId: string) => void;
  showActions?: boolean;
  contacts?: ClientLocationContact[];
  renderEquipment?: () => React.ReactNode;
}

// Component for individual location detail fields that registers within the proper parent context
const LocationDetailField: React.FC<{
  id: string;
  label: string;
  value: string;
  helperText: string;
  children: React.ReactNode;
}> = ({ id, label, value, helperText, children }) => {
  const { automationIdProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id,
    type: 'formField',
    fieldType: 'textField',
    label,
    value,
    helperText
  });

  return <div {...automationIdProps}>{children}</div>;
};

const LocationCard: React.FC<LocationCardProps> = ({ location, onEdit, onDelete, onSetDefault, showActions = true, contacts = [], renderEquipment }) => {
  const { t } = useTranslation('msp/clients');
  const [areContactsExpanded, setAreContactsExpanded] = useState(false);
  const [isEquipmentExpanded, setIsEquipmentExpanded] = useState(false);
  const locationLabel = location.location_name || t('clients.locations.card.unnamed', 'Unnamed location');
  const formattedAddress = formatPostalAddress([
    displayAddressField(location.address_line1),
    location.address_line2,
    location.address_line3,
    displayAddressField(location.city),
    formatPostalAddress([location.state_province, location.postal_code], { separator: ' ' }),
    displayCountry(location.country_name, location.country_code),
  ]);

  return (
    <ReflectionContainer 
      id={`location-card-${location.location_name ? sanitizeIdString(location.location_name) : location.location_id}`}
      label={locationLabel}
    >
      <Card className="relative">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between">
            <CardTitle className="text-base flex items-center gap-toolbar">
              <MapPin className="h-4 w-4" />
              {locationLabel}
              {location.is_default && (
                <Star className="h-4 w-4 text-yellow-500 fill-current" />
              )}
            </CardTitle>
            
            {showActions && (
              <div className="flex gap-toolbar">
                {!location.is_default && (
                  <Button
                    id={`set-default-location-${location.location_id}-button`}
                    data-automation-id={`set-default-location-${location.location_name ? sanitizeIdString(location.location_name) : location.location_id}-button`}
                    variant="ghost"
                    size="sm"
                    disabled={location.redactedFields?.includes('is_default') || location.writeRestrictedFields?.includes('is_default')}
                    onClick={() => onSetDefault(location.location_id)}
                    title={t('clients.locations.card.setDefault', 'Set as default')}
                    aria-label={t('clients.locations.card.setDefault', 'Set as default')}
                  >
                    <Star className="h-4 w-4" />
                  </Button>
                )}
                
                <Button
                  id={`edit-location-${location.location_id}-button`}
                  data-automation-id={`edit-location-${location.location_name ? sanitizeIdString(location.location_name) : location.location_id}-button`}
                  variant="ghost"
                  size="sm"
                  onClick={() => onEdit(location)}
                  title={t('clients.locations.card.edit', 'Edit location')}
                  aria-label={t('clients.locations.card.edit', 'Edit location')}
                >
                  <Edit2 className="h-4 w-4" />
                </Button>
                
                <Button
                  id={`delete-location-${location.location_id}-button`}
                  data-automation-id={`delete-location-${location.location_name ? sanitizeIdString(location.location_name) : location.location_id}-button`}
                  variant="ghost"
                  size="sm"
                  onClick={() => onDelete(location.location_id)}
                  className="text-red-600 hover:text-red-700"
                  title={t('clients.locations.card.delete', 'Delete location')}
                  aria-label={t('clients.locations.card.delete', 'Delete location')}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            )}
          </div>
        </CardHeader>
        
        <CardContent className="pt-0">
          <div className="text-sm text-gray-600">
            <LocationDetailField
              id={`address-display-${location.location_name ? sanitizeIdString(location.location_name) : location.location_id}`}
              label={t('clients.locations.card.addressLabel', 'Address')}
              value={formattedAddress}
              helperText={t('clients.locations.card.addressHelper', 'Full address for this location')}
            >
              {formattedAddress}
            </LocationDetailField>
            
            {location.phone && (
              <LocationDetailField
                id={`phone-display-${location.location_name ? sanitizeIdString(location.location_name) : location.location_id}`}
                label={t('clients.locations.card.phoneLabel', 'Phone')}
                value={location.phone}
                helperText={t('clients.locations.card.phoneHelper', 'Phone number for this location')}
              >
                <div className="mt-1">
                  <><span>{t('clients.locations.card.phoneLabel', 'Phone')}: </span><PhoneText value={location.phone} extension={location.phone_extension} defaultCountry={location.country_code ?? undefined} /></>
                </div>
              </LocationDetailField>
            )}
            
            {location.email && (
              <LocationDetailField
                id={`email-display-${location.location_name ? sanitizeIdString(location.location_name) : location.location_id}`}
                label={t('clients.locations.card.emailLabel', 'Email')}
                value={location.email}
                helperText={t('clients.locations.card.emailHelper', 'Email address for this location')}
              >
                {`${t('clients.locations.card.emailLabel', 'Email')}: ${location.email}`}
              </LocationDetailField>
            )}

            {contacts.length > 0 && (
              <div className="mt-2">
                <button
                  type="button"
                  id={`client-location-contact-count-${location.location_id}`}
                  data-automation-id={`client-location-contact-count-${location.location_id}`}
                  className="text-xs text-[rgb(var(--color-primary-600))] underline"
                  onClick={() => setAreContactsExpanded((previous) => !previous)}
                >
                  {t('clients.locations.card.contactCount', {
                    defaultValue_one: '1 contact', defaultValue_other: '{{count}} contacts', count: contacts.length,
                  })}
                </button>
                {areContactsExpanded && (
                  <ul className="mt-1 space-y-0.5">
                    {contacts.map((contact) => (
                      <li key={contact.contact_name_id} className="text-xs">
                        <Link href={`/msp/contacts/${contact.contact_name_id}`} className="text-[rgb(var(--color-primary-600))] hover:underline">
                          {contact.full_name}
                        </Link>
                        {contact.is_primary ? ` • ${t('clients.locations.card.contactPrimary', { defaultValue: 'Primary' })}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="flex gap-toolbar mt-2">
              {location.is_billing_address && (
                <Badge variant="info" size="sm">
                  {t('clients.locations.card.billingTag', 'Billing')}
                </Badge>
              )}
              {location.is_shipping_address && (
                <Badge variant="success" size="sm">
                  {t('clients.locations.card.shippingTag', 'Shipping')}
                </Badge>
              )}
            </div>
            
            {location.notes && (
              <LocationDetailField
                id={`notes-display-${location.location_name ? sanitizeIdString(location.location_name) : location.location_id}`}
                label={t('clients.locations.card.notesLabel', 'Notes')}
                value={location.notes}
                helperText={t('clients.locations.card.notesHelper', 'Additional notes for this location')}
              >
                <div className="mt-2 text-xs text-gray-500">
                  {location.notes}
                </div>
              </LocationDetailField>
            )}
            {renderEquipment && (
              <div className="mt-block border-t border-[rgb(var(--color-border-100))] pt-2">
                <button
                  type="button"
                  id={`client-location-equipment-toggle-${location.location_id}`}
                  data-automation-id={`client-location-equipment-toggle-${location.location_id}`}
                  aria-expanded={isEquipmentExpanded}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline"
                  onClick={() => setIsEquipmentExpanded((previous) => !previous)}
                >
                  {isEquipmentExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  <HardDrive className="h-3.5 w-3.5" />
                  <span>{t('clients.locations.card.equipment', 'Equipment')}</span>
                </button>
                {isEquipmentExpanded && renderEquipment()}
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    </ReflectionContainer>
  );
};

const ReadOnlyLocationSummarySkeleton: React.FC = () => {
  return (
    <div className="space-y-block" aria-hidden="true">
      {Array.from({ length: 2 }).map((_, index) => (
        <Card key={`location-skeleton-${index}`} className="relative">
          <CardHeader className="pb-2">
            <div className="flex items-center gap-toolbar">
              <Skeleton className="h-4 w-4 rounded-full" />
              <Skeleton className="h-5 w-40" />
            </div>
          </CardHeader>
          <CardContent className="pt-0 space-y-block">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-4/5" />
            <div className="flex gap-toolbar">
              <Skeleton className="h-5 w-16 rounded-full" />
              <Skeleton className="h-5 w-20 rounded-full" />
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
};

const initialFormData: LocationFormData = {
  location_name: '',
  address_line1: '',
  address_line2: '',
  address_line3: '',
  city: '',
  state_province: '',
  postal_code: '',
  country_code: 'US',
  country_name: 'United States',
  region_code: null,
  phone: '',
  phone_extension: '',
  fax: '',
  fax_extension: '',
  email: '',
  notes: '',
  is_billing_address: false,
  is_shipping_address: false,
  is_default: false,
  default_billing_profile_id: null
};

const loadClientBillingProfiles = (clientId: string) => getClientBillingProfiles(clientId);

export default function ClientLocations({ clientId, isEditing, showContacts = true, showEquipment = true, sourceProjectId, creationAccess, loadLocations: loadAuthorizedLocations, updateLocation: updateAuthorizedLocation, mutateLocation: mutateAuthorizedLocation }: ClientLocationsProps) {
  const { t } = useTranslation('msp/clients');
  const crossFeature = useOptionalClientCrossFeature();
  const loadAuthorizedContacts = crossFeature?.loadClientQuickViewLocationContacts;
  const renderLocationEquipment = showEquipment ? crossFeature?.renderLocationEquipment : undefined;
  const [locations, setLocations] = useState<ClientLocationView[]>([]);
  const [contactsByLocation, setContactsByLocation] = useState<Record<string, ClientLocationContact[]>>({});
  const [isLocationsLoading, setIsLocationsLoading] = useState(true);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingLocation, setEditingLocation] = useState<ClientLocationView | null>(null);
  const [formData, setFormData] = useState<LocationFormData>(initialFormData);
  const [isLoading, setIsLoading] = useState(false);
  const [taxRegions, setTaxRegions] = useState<Pick<ITaxRegion, 'region_code' | 'region_name'>[]>([]);
  const [countries, setCountries] = useState<ICountry[]>([]);
  const [tenantDefaultCountry, setTenantDefaultCountry] = useState<ICountry | null>(null);
  const [isLoadingCountries, setIsLoadingCountries] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [locationToDelete, setLocationToDelete] = useState<ClientLocationView | null>(null);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const loadRequestRef = useRef(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const savedFormRef = useRef<LocationFormData | null>(null);
  const creationRestrictions = [...(creationAccess?.redactedFields ?? []), ...(creationAccess?.writeRestrictedFields ?? [])];
  const isFieldDisabled = (field: keyof LocationFormData) => editingLocation
    ? Boolean(editingLocation.redactedFields?.includes(field) || editingLocation.writeRestrictedFields?.includes(field))
    : isClientLocationFieldWriteRestricted(creationRestrictions, field);
  const isResolvingLegacyCountry = isLoadingCountries && Boolean(editingLocation?.country_code)
    && !/^[A-Z]{2}$/.test(editingLocation?.country_code ?? '') && !isFieldDisabled('country_code');

  const { toast } = useToast();

  // Form field automation IDs
  const { automationIdProps: locationNameFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'location-name-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('clients.locations.form.locationName', 'Location name'),
    value: formData.location_name,
    helperText: t('clients.locations.form.locationNameHelper', 'Name for this location (e.g., Main office, Warehouse)')
  });

  const { automationIdProps: addressLine1FieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'address-line1-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('clients.locations.form.addressLine1', 'Address line 1'),
    value: formData.address_line1,
    helperText: t('clients.locations.form.addressLine1Helper', 'Primary address line (required)')
  });

  const { automationIdProps: addressLine2FieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'address-line2-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('clients.locations.form.addressLine2', 'Address line 2'),
    value: formData.address_line2,
    helperText: t('clients.locations.form.addressLine2Helper', 'Additional address information (optional)')
  });

  const { automationIdProps: cityFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'city-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('clients.locations.form.city', 'City'),
    value: formData.city,
    helperText: t('clients.locations.form.cityHelper', 'City name (required)')
  });

  const { automationIdProps: stateProvinceFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'state-province-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('clients.locations.form.stateProvince', 'State/province'),
    value: formData.state_province,
    helperText: t('clients.locations.form.stateProvinceHelper', 'State or province name')
  });

  const { automationIdProps: postalCodeFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'postal-code-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('clients.locations.form.postalCode', 'Postal code'),
    value: formData.postal_code,
    helperText: t('clients.locations.form.postalCodeHelper', 'ZIP or postal code')
  });

  const { automationIdProps: countryPickerFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'country-picker-field',
    type: 'formField',
    fieldType: 'select',
    label: t('clients.locations.form.country', 'Country'),
    value: formData.country_code,
    helperText: t('clients.locations.form.countryHelper', 'Select country (required)')
  });

  const { automationIdProps: phoneFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'phone-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('clients.locations.form.phone', 'Phone'),
    value: formData.phone,
    helperText: t('clients.locations.form.phoneHelper', 'Phone number for this location')
  });

  const { automationIdProps: emailFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'email-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('clients.locations.form.email', 'Email'),
    value: formData.email,
    helperText: t('clients.locations.form.emailHelper', 'Email address for this location')
  });

  const { automationIdProps: taxRegionFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'tax-region-field',
    type: 'formField',
    fieldType: 'select',
    label: t('clients.locations.form.taxRegion', 'Tax region'),
    value: formData.region_code || 'none',
    helperText: t('clients.locations.form.taxRegionHelper', 'Select the applicable tax region')
  });

  const { automationIdProps: notesFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'notes-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('clients.locations.form.notes', 'Notes'),
    value: formData.notes,
    helperText: t('clients.locations.form.notesHelper', 'Additional notes about this location')
  });

  const { automationIdProps: isDefaultFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'is-default-field',
    type: 'formField',
    fieldType: 'checkbox',
    label: t('clients.locations.form.defaultLocation', 'Default location'),
    value: formData.is_default ? t('common.yes', 'Yes') : t('common.no', 'No'),
    helperText: t('clients.locations.form.defaultLocationHelper', 'Mark this as the default location for the client')
  });

  const { automationIdProps: isBillingAddressFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'is-billing-address-field',
    type: 'formField',
    fieldType: 'checkbox',
    label: t('clients.locations.form.billingAddress', 'Billing address'),
    value: formData.is_billing_address ? t('common.yes', 'Yes') : t('common.no', 'No'),
    helperText: t('clients.locations.form.billingAddressHelper', 'Use this location as the billing address')
  });

  const { automationIdProps: isShippingAddressFieldProps } = useAutomationIdAndRegister<FormFieldComponent>({
    id: 'is-shipping-address-field',
    type: 'formField',
    fieldType: 'checkbox',
    label: t('clients.locations.form.shippingAddress', 'Shipping address'),
    value: formData.is_shipping_address ? t('common.yes', 'Yes') : t('common.no', 'No'),
    helperText: t('clients.locations.form.shippingAddressHelper', 'Use this location as the shipping address')
  });


  // The tax-region / country lists only feed the add/edit dialog (cards render stored
  // names), so they are fetched the first time the dialog opens.
  const lookupsRequestedRef = useRef(false);
  const [areLookupsLoaded, setAreLookupsLoaded] = useState(false);

  const loadDialogLookups = async () => {
    if (lookupsRequestedRef.current) return;
    lookupsRequestedRef.current = true;
    setIsLoadingCountries(true);
    try {
      await Promise.all([loadTaxRegions(), loadCountries()]);
      setAreLookupsLoaded(true);
    } finally {
      setIsLoadingCountries(false);
    }
  };

  const loadTaxRegions = async () => {
    try {
      const regions = await getActiveTaxRegionsAsync();
      setTaxRegions(regions);
    } catch (error) {
      console.error('Error loading tax regions:', error);
      toast({
        title: t('status.error', 'Error'),
        description: t('clients.locations.errors.loadTaxRegions', 'Failed to load tax regions'),
        variant: 'destructive',
      });
    }
  };

  const loadCountries = async () => {
    try {
      // A missing tenant default must not empty the picker, so it fails soft.
      const [countriesData, tenantCountry] = await Promise.all([
        getAllCountries(),
        getTenantDefaultCountry().catch(() => null),
      ]);
      setCountries(countriesData);
      setTenantDefaultCountry(tenantCountry);
    } catch (error) {
      lookupsRequestedRef.current = false;
      console.error('Error loading countries:', error);
      toast({
        title: t('status.error', 'Error'),
        description: t('clients.locations.errors.loadCountries', 'Failed to load countries'),
        variant: 'destructive',
      });
    }
  };

  const equipmentRendererFor = (location: ClientLocationView) => {
    const props = { locationId: location.location_id, locationName: location.location_name, clientId };
    if (loadAuthorizedLocations) {
      const renderSecure = crossFeature?.renderQuickViewLocationEquipment;
      return showEquipment && location.quickViewResources?.canReadEquipment && renderSecure
        ? () => renderSecure({ ...props, sourceProjectId })
        : undefined;
    }
    return renderLocationEquipment ? () => renderLocationEquipment(props) : undefined;
  };

  const loadLocations = useCallback(async () => {
    const requestId = ++loadRequestRef.current;
    setLocations([]);
    setContactsByLocation({});
    setIsLocationsLoading(true);
    try {
      const fetchedLocations: ClientLocationView[] | null = loadAuthorizedLocations
        ? await loadAuthorizedLocations()
        : await getClientLocations(clientId);
      if (requestId !== loadRequestRef.current) return;
      if (isClientLocationActionError(fetchedLocations)) {
        toast({
          title: t('status.error', 'Error'),
          description: getErrorMessage(fetchedLocations),
          variant: 'destructive',
        });
        setLocations([]);
        return;
      }
      if (!fetchedLocations) {
        setLocations([]);
        toast({
          title: t('status.error', 'Error'),
          description: t('clients.locations.errors.loadLocations', 'Failed to load client locations'),
          variant: 'destructive',
        });
        return;
      }
      setLocations(fetchedLocations);
    } catch (error) {
      if (requestId !== loadRequestRef.current) return;
      console.error('Error loading locations:', error);
      setLocations([]);
      toast({
        title: t('status.error', 'Error'),
        description: t('clients.locations.errors.loadLocations', 'Failed to load client locations'),
        variant: 'destructive',
      });
      return;
    } finally {
      if (requestId === loadRequestRef.current) setIsLocationsLoading(false);
    }

    const readContacts = loadAuthorizedLocations
      ? loadAuthorizedContacts && (() => loadAuthorizedContacts(clientId, sourceProjectId))
      : () => getClientLocationContacts(clientId);
    if (!showContacts || !readContacts) return;
    void (async () => {
      try {
        const fetchedContacts = await readContacts();
        if (requestId !== loadRequestRef.current) return;
        setContactsByLocation(isClientLocationActionError(fetchedContacts) ? {} : fetchedContacts);
      } catch (error) {
        if (requestId !== loadRequestRef.current) return;
        console.error('Error loading location contacts:', error);
        setContactsByLocation({});
      }
    })();
  }, [clientId, loadAuthorizedContacts, loadAuthorizedLocations, showContacts, sourceProjectId, t, toast]);

  useEffect(() => {
    void loadLocations();
    return () => { loadRequestRef.current += 1; };
  }, [clientId, loadLocations]);

  const handleAddLocation = () => {
    setEditingLocation(null);
    savedFormRef.current = null;
    setFormData({
      ...initialFormData,
      ...(tenantDefaultCountry
        ? { country_code: tenantDefaultCountry.code, country_name: tenantDefaultCountry.name }
        : {}),
      is_default: locations.length === 0 // First location should be default
    });
    setIsDialogOpen(true);
    setHasAttemptedSubmit(false);
    setValidationErrors([]);
    setSaveError(null);
    void loadDialogLookups();
  };

  // Lookups arrive after the dialog opened: apply the tenant default country to an untouched
  // add form, and repair legacy country aliases on an edit form.
  useEffect(() => {
    if (!areLookupsLoaded || !isDialogOpen) return;
    setFormData((prev) => {
      if (editingLocation) {
        const fixed = storedCountryForPicker(editingLocation);
        if (prev.country_code === editingLocation.country_code && prev.country_name === editingLocation.country_name) {
          return { ...prev, ...fixed };
        }
        return prev;
      }
      if (prev.country_code === initialFormData.country_code && prev.country_name === initialFormData.country_name && tenantDefaultCountry) {
        return { ...prev, country_code: tenantDefaultCountry.code, country_name: tenantDefaultCountry.name };
      }
      return prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [areLookupsLoaded, isDialogOpen]);

  /**
   * The picker is keyed on the ISO code, so a row saved with a legacy alias
   * ('UK') opens with an empty country even though the address reads "United
   * Kingdom". Match the stored name instead, so the field shows the country and
   * saving repairs the code.
   */
  const storedCountryForPicker = (location: ClientLocationView) => {
    const code = (location.country_code || '').trim().toUpperCase();
    if (!code || !countries.some((country) => country.code === code)) {
      const name = (location.country_name || '').trim().toLowerCase();
      const byName = name && countries.find((country) => country.name.toLowerCase() === name);
      if (byName) {
        return { country_code: byName.code, country_name: byName.name };
      }
    }
    return { country_code: location.country_code ?? '', country_name: location.country_name ?? '' };
  };

  const handleEditLocation = (location: ClientLocationView) => {
    setEditingLocation(location);
    const nextFormData: LocationFormData = {
      location_name: location.location_name || '',
      address_line1: location.address_line1 ?? '',
      address_line2: location.address_line2 || '',
      address_line3: location.address_line3 || '',
      city: location.city ?? '',
      state_province: location.state_province || '',
      postal_code: location.postal_code || '',
      ...storedCountryForPicker(location),
      region_code: location.region_code || null,
      phone: location.phone || '',
      phone_extension: location.phone_extension || '',
      fax: location.fax || '',
      fax_extension: location.fax_extension || '',
      email: location.email || '',
      notes: location.notes || '',
      is_billing_address: location.is_billing_address || false,
      default_billing_profile_id: location.default_billing_profile_id ?? null,
      is_shipping_address: location.is_shipping_address || false,
      is_default: location.is_default || false
    };
    savedFormRef.current = {
      ...nextFormData,
      country_code: location.country_code ?? '',
      country_name: location.country_name ?? '',
    };
    setFormData(nextFormData);
    setHasAttemptedSubmit(false);
    setValidationErrors([]);
    setSaveError(null);
    setIsDialogOpen(true);
    void loadDialogLookups();
  };

  const clearErrorIfSubmitted = () => {
    if (hasAttemptedSubmit) {
      setValidationErrors([]);
    }
  };

  const showSaveError = (message: string) => {
    if (loadAuthorizedLocations) {
      setSaveError(message);
    } else {
      toast({ title: t('status.error', 'Error'), description: message, variant: 'destructive' });
    }
  };

  const handleSaveLocation = async () => {
    if (isResolvingLegacyCountry) return;
    setHasAttemptedSubmit(true);
    setSaveError(null);
    const errors: string[] = [];
    
    // Validate required fields
    if (!isFieldDisabled('address_line1') && !formData.address_line1.trim()) {
      errors.push(t('clients.locations.form.addressLine1', 'Address Line 1'));
    }
    if (!isFieldDisabled('city') && !formData.city.trim()) {
      errors.push(t('clients.locations.form.city', 'City'));
    }
    if (!isFieldDisabled('country_code') && !isFieldDisabled('country_name') && (!formData.country_code || !formData.country_name)) {
      errors.push(t('clients.locations.form.country', 'Country'));
    }
    
    if (errors.length > 0) {
      setValidationErrors(errors);
      return;
    }
    
    setIsLoading(true);
    setValidationErrors([]);
    try {
      // Prepare the data, converting empty strings to null for region_code
      const locationData = {
        ...formData,
        region_code: formData.region_code && formData.region_code.trim() !== '' ? formData.region_code : null,
        client_id: clientId
      };

      if (editingLocation) {
        if (loadAuthorizedLocations && !updateAuthorizedLocation) throw new Error('Secure client location actions are unavailable');
        const updateData = Object.fromEntries(Object.entries(locationData).filter(([field, value]) =>
          field !== 'client_id'
          && !isFieldDisabled(field as keyof LocationFormData)
          && value !== savedFormRef.current?.[field as keyof LocationFormData]
        ));
        const result = updateAuthorizedLocation
          ? await updateAuthorizedLocation(editingLocation.location_id, updateData)
          : await updateClientLocation(editingLocation.location_id, updateData);
        if (isClientLocationActionError(result)) {
          showSaveError(getErrorMessage(result));
          return;
        }
        toast({
          title: t('status.success', 'Success'),
          description: t('clients.locations.success.update', 'Location updated successfully'),
        });
      } else {
        if (loadAuthorizedLocations && !mutateAuthorizedLocation) throw new Error('Secure client location actions are unavailable');
        const result = mutateAuthorizedLocation
          ? await mutateAuthorizedLocation({
            kind: 'create',
            data: Object.fromEntries(Object.entries(locationData).filter(([field]) =>
              field === 'client_id' || !isFieldDisabled(field as keyof LocationFormData),
            )) as typeof locationData,
          })
          : await createClientLocation(clientId, locationData);
        if (isClientLocationActionError(result)) {
          showSaveError(getErrorMessage(result));
          return;
        }
        toast({
          title: t('status.success', 'Success'),
          description: t('clients.locations.success.create', 'Location created successfully'),
        });
      }
      
      setIsDialogOpen(false);
      await loadLocations();
    } catch (error) {
      console.error('Error saving location:', error);
      showSaveError(t('clients.locations.errors.save', 'Failed to save location'));
    } finally {
      setIsLoading(false);
    }
  };

  const handleDeleteLocation = async (locationId: string) => {
    const location = locations.find(loc => loc.location_id === locationId);
    if (!location) return;
    
    setLocationToDelete(location);
    setIsDeleteDialogOpen(true);
  };

  const confirmDeleteLocation = async () => {
    if (!locationToDelete) return;

    try {
      if (loadAuthorizedLocations && !mutateAuthorizedLocation) throw new Error('Secure client location actions are unavailable');
      const result = mutateAuthorizedLocation
        ? await mutateAuthorizedLocation({ kind: 'delete', locationId: locationToDelete.location_id })
        : await deleteClientLocation(locationToDelete.location_id);
      if (isClientLocationActionError(result)) {
        toast({
          title: t('status.error', 'Error'),
          description: getErrorMessage(result),
          variant: 'destructive',
        });
        return;
      }
      toast({
        title: t('status.success', 'Success'),
        description: t('clients.locations.success.delete', 'Location deleted successfully'),
      });
      await loadLocations();
    } catch (error) {
      console.error('Error deleting location:', error);
      toast({
        title: t('status.error', 'Error'),
        description: t('clients.locations.errors.delete', 'Failed to delete location'),
        variant: 'destructive',
      });
    } finally {
      setIsDeleteDialogOpen(false);
      setLocationToDelete(null);
    }
  };

  const handleSetDefault = async (locationId: string) => {
    try {
      if (loadAuthorizedLocations && !mutateAuthorizedLocation) throw new Error('Secure client location actions are unavailable');
      const result = mutateAuthorizedLocation
        ? await mutateAuthorizedLocation({ kind: 'setDefault', locationId })
        : await setDefaultClientLocation(locationId);
      if (isClientLocationActionError(result)) {
        toast({
          title: t('status.error', 'Error'),
          description: getErrorMessage(result),
          variant: 'destructive',
        });
        return;
      }
      toast({
        title: t('status.success', 'Success'),
        description: t('clients.locations.success.setDefault', 'Default location updated'),
      });
      await loadLocations();
    } catch (error) {
      console.error('Error setting default location:', error);
      toast({
        title: t('status.error', 'Error'),
        description: t('clients.locations.errors.setDefault', 'Failed to set default location'),
        variant: 'destructive',
      });
    }
  };

  const handleCountryChange = (countryCode: string, countryName: string) => {
    setFormData(prev => ({
      ...prev,
      country_code: countryCode,
      country_name: countryName
    }));
  };

  // Read-only mode - show all locations
  if (!isEditing) {
    if (isLocationsLoading) {
      return <ReadOnlyLocationSummarySkeleton />;
    }

    if (locations.length === 0) {
      return (
        <div className="text-center py-empty text-gray-500">
          <MapPin className="h-8 w-8 mx-auto mb-head text-gray-300" />
          <p className="text-sm">{t('clients.locations.empty.title', 'No locations added yet')}</p>
        </div>
      );
    }
    
    return (
      <div className="space-y-block">
        {locations.map((location) => (
          <LocationCard
            key={location.location_id}
            location={location}
            onEdit={() => {}} // No-op in read-only mode
            onDelete={() => {}} // No-op in read-only mode
            onSetDefault={() => {}} // No-op in read-only mode
            showActions={false}
            contacts={showContacts ? contactsByLocation[location.location_id] ?? [] : []}
            renderEquipment={equipmentRendererFor(location)}
          />
        ))}
      </div>
    );
  }

  // Editing mode - show full management interface
  return (
    <ReflectionContainer id="client-locations-manager" label={t('clients.locations.managerLabel', 'Client locations manager')}>
      <div className="space-y-field">
        <div className="flex items-center justify-between mb-head">
          <h3 className="text-lg font-medium">{t('clients.locations.listTitle', 'Locations')}</h3>
          <CreateButton
            id="add-client-location-button"
            variant="default"
            data-automation-id="add-client-location-button"
            onClick={handleAddLocation} 
            size="sm"
            disabled={isLocationsLoading}
            label={t('clients.locations.buttons.add', 'Add location')}
          />
        </div>
      </div>
      {/* Location Form Dialog */}
      <Dialog
        id="client-location-dialog"
        isOpen={isDialogOpen}
        onClose={() => {
          setIsDialogOpen(false);
          setHasAttemptedSubmit(false);
          setValidationErrors([]);
        }}
        className="max-w-2xl max-h-[90vh]"
        title={editingLocation
          ? t('clients.locations.dialog.editTitle', 'Edit location')
          : t('clients.locations.dialog.addTitle', 'Add new location')}
        footer={
          <div className="flex justify-end space-x-toolbar">
            <Button
              id="cancel-location-button"
              data-automation-id="cancel-location-button"
              variant="outline"
              onClick={() => {
                setIsDialogOpen(false);
                setHasAttemptedSubmit(false);
                setValidationErrors([]);
              }}
              disabled={isLoading || isResolvingLegacyCountry}
              type="button"
            >
              {t('actions.cancel', 'Cancel')}
            </Button>
            <Button
              id="save-location-button"
              data-automation-id="save-location-button"
              type="button"
              onClick={() => (document.getElementById('client-location-form') as HTMLFormElement | null)?.requestSubmit()}
              disabled={isLoading || isResolvingLegacyCountry}
              className={(!isFieldDisabled('address_line1') && !formData.address_line1) || (!isFieldDisabled('city') && !formData.city) || (!isFieldDisabled('country_name') && !formData.country_name) ? 'opacity-50' : ''}
            >
              {isLoading
                ? t('common:actions.saving')
                : t('clients.locations.buttons.save', 'Save location')}
            </Button>
          </div>
        }
      >
        <DialogContent>

          <form id="client-location-form" onSubmit={(e) => { e.preventDefault(); handleSaveLocation(); }} className="space-y-field" noValidate>
            {saveError && <Alert variant="destructive"><AlertDescription>{saveError}</AlertDescription></Alert>}
            {hasAttemptedSubmit && validationErrors.length > 0 && (
              <Alert variant="destructive" className="mb-block">
                <AlertDescription>
                  <p className="font-medium mb-head">{t('clients.locations.validation.title', 'Please fill in the required fields:')}</p>
                  <ul className="list-disc list-inside space-y-fact">
                    {validationErrors.map((err, index) => (
                      <li key={index}>{err}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            <div {...locationNameFieldProps}>
              <Label htmlFor="location-name-input">{t('clients.locations.form.locationName', 'Location name')}</Label>
              <Input
                id="location-name-input"
                disabled={isFieldDisabled('location_name')}
                value={formData.location_name}
                onChange={(e) => {
                  setFormData(prev => ({ ...prev, location_name: e.target.value }));
                  clearErrorIfSubmitted();
                }}
                placeholder={t('clients.locations.form.placeholder.locationName', 'e.g., Main office, Warehouse')}
              />
            </div>
            
            <div {...addressLine1FieldProps}>
              <Label htmlFor="address-line1-input">{t('clients.locations.form.addressLine1', 'Address Line 1')}{!isFieldDisabled('address_line1') && ' *'}</Label>
              <Input
                id="address-line1-input"
                disabled={isFieldDisabled('address_line1')}
                value={formData.address_line1}
                onChange={(e) => {
                  setFormData(prev => ({ ...prev, address_line1: e.target.value }));
                  clearErrorIfSubmitted();
                }}
                placeholder={t('clients.locations.form.placeholder.addressLine1', 'Enter address *')}
                className={hasAttemptedSubmit && !isFieldDisabled('address_line1') && !formData.address_line1.trim() ? 'border-red-500' : ''}
                required={!isFieldDisabled('address_line1')}
              />
            </div>
            
            <div {...addressLine2FieldProps}>
              <Label htmlFor="address-line2-input">{t('clients.locations.form.addressLine2', 'Address line 2')}</Label>
              <Input
                id="address-line2-input"
                disabled={isFieldDisabled('address_line2')}
                value={formData.address_line2}
                onChange={(e) => setFormData(prev => ({ ...prev, address_line2: e.target.value }))}
              />
            </div>
            
            <div>
              <Label htmlFor="address-line3-input">{t('clients.locations.form.addressLine3', 'Address line 3')}</Label>
              <Input
                id="address-line3-input"
                disabled={isFieldDisabled('address_line3')}
                value={formData.address_line3}
                onChange={(e) => setFormData(prev => ({ ...prev, address_line3: e.target.value }))}
              />
            </div>
            
            <div className="grid grid-cols-2 gap-field">
              <div {...cityFieldProps}>
                <Label htmlFor="city-input">{t('clients.locations.form.city', 'City')}{!isFieldDisabled('city') && ' *'}</Label>
                <Input
                  id="city-input"
                  disabled={isFieldDisabled('city')}
                  value={formData.city}
                  onChange={(e) => {
                    setFormData(prev => ({ ...prev, city: e.target.value }));
                    clearErrorIfSubmitted();
                  }}
                  placeholder={t('clients.locations.form.placeholder.city', 'Enter city *')}
                  className={hasAttemptedSubmit && !isFieldDisabled('city') && !formData.city.trim() ? 'border-red-500' : ''}
                  required={!isFieldDisabled('city')}
                />
              </div>
              
              <div {...stateProvinceFieldProps}>
                <Label htmlFor="state-province-input">{t('clients.locations.form.stateProvince', 'State/province')}</Label>
                <Input
                  id="state-province-input"
                  disabled={isFieldDisabled('state_province')}
                  value={formData.state_province}
                  onChange={(e) => setFormData(prev => ({ ...prev, state_province: e.target.value }))}
                />
              </div>
              
              <div {...postalCodeFieldProps}>
                <Label htmlFor="postal-code-input">{t('clients.locations.form.postalCode', 'Postal code')}</Label>
                <Input
                  id="postal-code-input"
                  disabled={isFieldDisabled('postal_code')}
                  value={formData.postal_code}
                  onChange={(e) => setFormData(prev => ({ ...prev, postal_code: e.target.value }))}
                />
              </div>
              
              <div {...countryPickerFieldProps}>
                <Label htmlFor="country-picker">{t('clients.locations.form.country', 'Country')}{!isFieldDisabled('country_code') && ' *'}</Label>
                <div className={hasAttemptedSubmit && !isFieldDisabled('country_code') && (!formData.country_code || !formData.country_name) ? 'ring-1 ring-red-500 rounded-lg' : ''}>
                  <CountryPicker
                    data-automation-id="country-picker"
                    value={formData.country_code}
                    onValueChange={(code, name) => {
                      handleCountryChange(code, name);
                      clearErrorIfSubmitted();
                    }}
                    countries={countries}
                    disabled={isLoadingCountries || isLoading || isFieldDisabled('country_code') || isFieldDisabled('country_name')}
                    placeholder={isLoadingCountries
                      ? t('clients.locations.form.placeholder.loadingCountries', 'Loading countries...')
                      : t('clients.locations.form.placeholder.country', 'Select country *')}
                    buttonWidth="full"
                  />
                </div>
              </div>
              
              <div {...phoneFieldProps}>
                <PhoneInput
                  disabled={isFieldDisabled('phone') || isFieldDisabled('phone_extension')}
                  label={t('clients.locations.form.phone', 'Phone')}
                  value={formData.phone || ''}
                  onChange={(value) => setFormData(prev => ({ ...prev, phone: value }))}
                  extension={formData.phone_extension || ''}
                  onExtensionChange={(value) => setFormData(prev => ({ ...prev, phone_extension: value }))}
                  extensionLabel={t('clients.locations.form.extension', 'Extension')}
                  countryCode={formData.country_code}
                  allowExtensions={true}
                  data-automation-id="phone-input"
                />
              </div>
              
              <div {...emailFieldProps} className="space-y-label">
                <Label htmlFor="email-input" className="block">{t('clients.locations.form.email', 'Email')}</Label>
                <Input
                  id="email-input"
                  disabled={isFieldDisabled('email')}
                  type="email"
                  value={formData.email}
                  onChange={(e) => setFormData(prev => ({ ...prev, email: e.target.value }))}
                />
              </div>
            </div>
            
            <div {...taxRegionFieldProps}>
              <Label htmlFor="tax-region-select">{t('clients.locations.form.taxRegion', 'Tax region')}</Label>
              <CustomSelect
                id="tax-region-select"
                disabled={isLoadingCountries || isFieldDisabled('region_code')}
                value={formData.region_code || 'none'}
                onValueChange={(value) => setFormData(prev => ({ ...prev, region_code: value === 'none' ? null : value }))}
                options={[
                  { value: 'none', label: t('clients.locations.form.placeholder.taxRegionOption', 'Select a tax region...') },
                  ...taxRegions.map(region => ({
                    value: region.region_code,
                    label: region.region_name
                  }))
                ]}
                placeholder={t('clients.locations.form.placeholder.taxRegion', 'Select a tax region...')}
              />
            </div>
            
            <div {...notesFieldProps}>
              <Label htmlFor="notes-input">{t('clients.locations.form.notes', 'Notes')}</Label>
              <TextArea
                id="notes-input"
                disabled={isFieldDisabled('notes')}
                value={formData.notes}
                onChange={(e) => setFormData(prev => ({ ...prev, notes: e.target.value }))}
                rows={3}
              />
            </div>
            
            <div className="space-y-field">
              <div className="flex items-center space-x-toolbar" {...isDefaultFieldProps}>
                <Switch
                  id="is-default-switch"
                  disabled={isFieldDisabled('is_default')}
                  checked={formData.is_default}
                  onCheckedChange={(checked) => setFormData(prev => ({ ...prev, is_default: checked }))}
                />
                <Label htmlFor="is-default-switch">{t('clients.locations.form.defaultLocation', 'Default location')}</Label>
              </div>
              
              <div className="flex items-center space-x-toolbar" {...isBillingAddressFieldProps}>
                <Switch
                  id="is-billing-address-switch"
                  disabled={isFieldDisabled('is_billing_address')}
                  checked={formData.is_billing_address}
                  onCheckedChange={(checked) => setFormData(prev => ({ ...prev, is_billing_address: checked }))}
                />
                <Label htmlFor="is-billing-address-switch">{t('clients.locations.form.billingAddress', 'Billing address')}</Label>
              </div>
              
              <div className="flex items-center space-x-toolbar" {...isShippingAddressFieldProps}>
                <Switch
                  id="is-shipping-address-switch"
                  disabled={isFieldDisabled('is_shipping_address')}
                  checked={formData.is_shipping_address}
                  onCheckedChange={(checked) => setFormData(prev => ({ ...prev, is_shipping_address: checked }))}
                />
                <Label htmlFor="is-shipping-address-switch">{t('clients.locations.form.shippingAddress', 'Shipping address')}</Label>
              </div>
            </div>

            {/*
              Default billing profile for work at this site (F046). Locations and
              profiles are independent layers that point at each other — a
              location is not the segment, it only suggests one — so this seeds a
              new ticket's profile rather than deciding attribution itself.
              Renders nothing while the client holds a single profile.
            */}
            <BillingProfilePicker
              id="location-default-billing-profile"
              disabled={isFieldDisabled('default_billing_profile_id')}
              clientId={clientId}
              loadProfiles={loadClientBillingProfiles}
              value={formData.default_billing_profile_id ?? null}
              onChange={(billingProfileId) =>
                setFormData(prev => ({ ...prev, default_billing_profile_id: billingProfileId }))
              }
              label={t('clients.locations.form.defaultBillingProfile', 'Default billing profile')}
              unassignedLabel={t('clients.locations.form.defaultBillingProfileNone', 'None')}
              hint={t(
                'clients.locations.form.defaultBillingProfileHelper',
                'New tickets at this location start with this billing profile. It can always be changed on the ticket.',
              )}
            />
            
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <ConfirmationDialog
        id="delete-location-confirmation-dialog"
        isOpen={isDeleteDialogOpen}
        onClose={() => {
          setIsDeleteDialogOpen(false);
          setLocationToDelete(null);
        }}
        onConfirm={confirmDeleteLocation}
        title={t('clients.locations.dialog.deleteTitle', 'Delete location')}
        message={locationToDelete
          ? interpolateFallback(
              t('clients.locations.dialog.deleteMessage', {
                defaultValue: 'Are you sure you want to delete the location "{{name}}"? This action cannot be undone.',
                name: locationToDelete.location_name || t('clients.locations.card.unnamed', 'Unnamed location'),
              }),
              {
                name: locationToDelete.location_name || t('clients.locations.card.unnamed', 'Unnamed location'),
              }
            )
          : ''}
        confirmLabel={t('actions.delete', 'Delete')}
        cancelLabel={t('actions.cancel', 'Cancel')}
      />
      
      {/* Locations List */}
      <div className="space-y-block">
        {isLocationsLoading ? (
          <div
            className="flex flex-col items-center justify-center gap-block py-empty"
            aria-busy="true"
            data-automation-id="client-locations-loading"
          >
            <Spinner size="sm" />
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {t('clients.locations.loading', 'Loading locations...')}
            </p>
          </div>
        ) : (
          <>
            {locations.map((location) => (
              <LocationCard
                key={location.location_id}
                location={location}
                onEdit={handleEditLocation}
                onDelete={handleDeleteLocation}
                onSetDefault={handleSetDefault}
                contacts={showContacts ? contactsByLocation[location.location_id] ?? [] : []}
                renderEquipment={equipmentRendererFor(location)}
              />
            ))}

            {locations.length === 0 && (
              <div className="text-center py-empty text-gray-500">
                <MapPin className="h-12 w-12 mx-auto mb-head text-gray-300" />
                <p>{t('clients.locations.empty.title', 'No locations added yet')}</p>
                <p className="text-sm">{t('clients.locations.empty.description', 'Click "Add location" to get started')}</p>
              </div>
            )}
          </>
        )}
      </div>
    </ReflectionContainer>
  );
}
