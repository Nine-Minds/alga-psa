'use client';

// Onboarding step: seed initial billing/service type configuration.

import React, { useState, useEffect } from 'react';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import CurrencyPicker from '@alga-psa/ui/components/CurrencyPicker';
import type { StepProps } from '@alga-psa/types';
import { ChevronDown, ChevronUp, Trash2, Settings } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import {
  getStandardServiceTypes,
  importServiceTypes,
  getTenantServiceTypes,
  createTenantServiceType,
} from '@alga-psa/onboarding/actions';
import { getCurrencySymbol } from '@alga-psa/core';
import { deleteReferenceDataItem } from '@alga-psa/reference-data/actions';
import { useSession } from 'next-auth/react';
import { Switch } from '@alga-psa/ui/components/Switch';
import toast from 'react-hot-toast';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export function BillingSetupStep({ data, updateData, attemptedToProceed = false }: StepProps) {
  const { data: session } = useSession();
  const { t } = useTranslation('msp/onboarding');
  const isServiceCreated = !!data.serviceId;
  const [showServiceTypes, setShowServiceTypes] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [standardTypes, setStandardTypes] = useState<Array<{ id: string; name: string; display_order?: number }>>([]);
  const [tenantTypes, setTenantTypes] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedTypes, setSelectedTypes] = useState<string[]>([]);
  const [hasAutoSelectedSuggestions, setHasAutoSelectedSuggestions] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [importResult, setImportResult] = useState<{ imported: number; skipped: number } | null>(null);
  const [isLoadingTypes, setIsLoadingTypes] = useState(false);
  const [tenantTypesLoaded, setTenantTypesLoaded] = useState(false);

  // Form state for new service type
  const [serviceTypeForm, setServiceTypeForm] = useState<{ name: string; description: string; isActive: boolean; displayOrder: number | undefined }>({
    name: '',
    description: '',
    isActive: true,
    displayOrder: undefined
  });

  // The service types panel is the only path to a usable Service Type
  // dropdown, so keep it open automatically until the tenant has at least
  // one type — no "Manage Service Types" click required to get started.
  const isPanelOpen = showServiceTypes || (tenantTypesLoaded && tenantTypes.length === 0);

  useEffect(() => {
    loadTenantServiceTypes();
  }, []);

  // Keep the standard-catalog suggestions in sync with what the tenant
  // already has, and gently pre-check them the first time so confirming is
  // a single click instead of a separate "Import from Standard" detour.
  // Runs once the tenant's types have loaded (even if that load failed) and
  // again whenever they change.
  useEffect(() => {
    loadStandardServiceTypes();
  }, [tenantTypes, tenantTypesLoaded]);

  const loadStandardServiceTypes = async () => {
    // Wait for the tenant's own types: filtering (and the one-time
    // auto-select below) against the initial empty state would surface — and
    // pre-check — types the tenant already has.
    if (!tenantTypesLoaded) return;

    const result = await getStandardServiceTypes();
    if (result.success && result.data) {
      // Filter out any types that might have been imported since last load
      const availableTypes = result.data.filter(st =>
        !tenantTypes.some(tt => tt.name === st.name)
      );
      setStandardTypes(availableTypes);

      if (!hasAutoSelectedSuggestions && tenantTypes.length === 0 && availableTypes.length > 0) {
        setSelectedTypes(availableTypes.map(st => st.id));
        setHasAutoSelectedSuggestions(true);
      } else {
        const availableIds = new Set(availableTypes.map(st => st.id));
        setSelectedTypes(prev => prev.filter(id => availableIds.has(id)));
      }
    }
  };

  const loadTenantServiceTypes = async () => {
    setIsLoadingTypes(true);
    const result = await getTenantServiceTypes();
    if (result.success && result.data) {
      setTenantTypes(result.data);
      // Set default service type if none selected
      if (!data.serviceTypeId && result.data.length > 0) {
        updateData({ serviceTypeId: result.data[0].id });
      }
    }
    setTenantTypesLoaded(true);
    setIsLoadingTypes(false);
  };

  const handleImport = async () => {
    if (selectedTypes.length === 0) return;

    setIsImporting(true);
    setImportResult(null);

    const result = await importServiceTypes(selectedTypes);
    if (result.success && result.data) {
      setImportResult(result.data);
      setSelectedTypes([]);
      // Reloading tenant types re-runs the [tenantTypes] effect, which
      // refreshes the standard suggestions with a fresh (non-stale) filter.
      await loadTenantServiceTypes();
    }

    setIsImporting(false);
  };

  const toggleTypeSelection = (typeId: string) => {
    setSelectedTypes(prev => 
      prev.includes(typeId) 
        ? prev.filter(id => id !== typeId)
        : [...prev, typeId]
    );
  };

  const serviceTypeOptions = tenantTypes.map(type => ({
    value: type.id,
    label: type.name
  }));

  const removeServiceType = async (typeId: string) => {
    try {
      const result = await deleteReferenceDataItem('service_types', typeId);
      if (result.success) {
        // Remove from tenant types
        setTenantTypes(prev => prev.filter(t => t.id !== typeId));
        
        // If this was the selected type, clear it
        if (data.serviceTypeId === typeId) {
          updateData({ serviceTypeId: undefined });
        }
        
        // Refresh data from server
        loadTenantServiceTypes();
        toast.success(t('billingSetupStep.serviceTypes.toasts.deleted', {
          defaultValue: 'Service type deleted successfully'
        }));
      } else {
        toast.error(result.error || t('billingSetupStep.serviceTypes.errors.delete', {
          defaultValue: 'Failed to delete service type'
        }));
      }
    } catch (error) {
      handleError(error, t('billingSetupStep.serviceTypes.errors.delete', {
        defaultValue: 'Failed to delete service type'
      }));
    }
  };

  return (
    <div className="space-y-field">
      <div className="space-y-title">
        <h2 className="text-xl font-semibold">
          {t('billingSetupStep.header.title', {
            defaultValue: 'Billing setup'
          })}
        </h2>
        <p className="text-sm text-gray-600">
          {t('billingSetupStep.header.description', {
            defaultValue: 'Set your default currency and create your first service.'
          })}
        </p>
      </div>

      <div className="space-y-label">
        <Label htmlFor="default-currency">
          {t('billingSetupStep.fields.defaultCurrency.label', {
            defaultValue: 'Default currency *'
          })}
        </Label>
        <CurrencyPicker
          id="default-currency"
          value={data.currencyCode || 'USD'}
          onValueChange={(value) => updateData({ currencyCode: value })}
          className="max-w-[200px]"
        />
        <p className="text-sm text-gray-600">
          {t('billingSetupStep.fields.defaultCurrency.description', {
            defaultValue: 'This currency will be used as the default across all billing: services, contracts, quotes, and invoices. You can override it per client later.'
          })}
        </p>
      </div>

      <hr className="border-gray-200" />

      <div className="space-y-title">
        <h3 className="text-lg font-medium">
          {t('billingSetupStep.header.serviceTitle', {
            defaultValue: 'Create your first service'
          })}
        </h3>
        <p className="text-sm text-gray-600">
          {t('billingSetupStep.header.serviceDescription', {
            defaultValue: 'Add a service and choose how it should be billed. Service type identifies the service category, while billing mode controls pricing behavior.'
          })}
        </p>
      </div>

      {isServiceCreated && (
        <Alert variant="success">
          <AlertDescription>
            <p className="font-medium">
              {t('billingSetupStep.created.title', {
                defaultValue: 'Service created successfully!'
              })}
            </p>
            <p className="text-sm mt-fact">
              {t('billingSetupStep.created.description', {
                defaultValue: '{{serviceName}} has been added to your service catalog.',
                serviceName: data.serviceName
              })}
            </p>
          </AlertDescription>
        </Alert>
      )}

      <div className="space-y-field">
        {/* Service Type comes first: it's the one prerequisite (the panel
            below seeds it in a click), so the form reads top-down instead of
            leading with fields that can't be submitted yet. */}
        <div className="space-y-label">
          <Label htmlFor="serviceTypeId">
            {t('billingSetupStep.fields.serviceType.label', {
              defaultValue: 'Service type *'
            })}
            {(!data.serviceTypeId && attemptedToProceed) && (
              <span className="text-xs text-red-600 ml-2">
                {t('billingSetupStep.fields.serviceType.required', {
                  defaultValue: '(Required)'
                })}
              </span>
            )}
          </Label>
          <div className="grid grid-cols-[1fr_auto] gap-2">
            <CustomSelect
              id="service-type-select"
              value={data.serviceTypeId || ''}
              onValueChange={(value) => updateData({ serviceTypeId: value })}
              options={serviceTypeOptions}
              disabled={isLoadingTypes || serviceTypeOptions.length === 0}
              placeholder={serviceTypeOptions.length === 0
                ? t('billingSetupStep.fields.serviceType.emptyPlaceholder', {
                    defaultValue: 'Create or import service types'
                  })
                : t('billingSetupStep.fields.serviceType.placeholder', {
                    defaultValue: 'Select a service type'
                  })}
            />
            <Button
              id="manage-service-types-button"
              type="button"
              variant="outline"
              onClick={() => setShowServiceTypes(!showServiceTypes)}
              className="flex items-center gap-toolbar"
            >
              <Settings className="w-4 h-4" />
              <span>
                {t('billingSetupStep.serviceTypes.actions.manage', {
                  defaultValue: 'Manage service types'
                })}
              </span>
            </Button>
          </div>
          {serviceTypeOptions.length === 0 && !isLoadingTypes && (
            <p className="text-xs text-gray-600">
              {t('billingSetupStep.fields.serviceType.emptyHelp', {
                defaultValue: 'Confirm a suggested service type below, or add your own. You can change these later.'
              })}
            </p>
          )}
        </div>

        {/* Service Types Management Section */}
        {isPanelOpen && (
          <div className="border rounded-lg p-tile space-y-field">
            <Alert variant="info" className="mb-block">
              <AlertDescription>
                <span className="font-semibold">
                  {t('billingSetupStep.serviceTypes.noteLabel', {
                    defaultValue: 'Note:'
                  })}
                </span>{' '}
                {t('billingSetupStep.serviceTypes.description', {
                  defaultValue: 'Service types are taxonomy labels for organization and filtering. Billing mode is configured separately on each service. You can rename, add, or remove types anytime later from Settings.'
                })}
              </AlertDescription>
            </Alert>

            <div className="flex gap-toolbar">
              <CreateButton
                id="add-service-type-btn"
                type="button"
                variant="outline"
                onClick={() => {
                  setShowAddForm(prev => !prev);
                  if (!showAddForm) {
                    // Calculate next order number
                    const maxOrder = tenantTypes.reduce((max, t) => {
                      const order = (t as any).order_number || (t as any).display_order || 0;
                      return Math.max(max, order);
                    }, 0);
                    setServiceTypeForm(prev => ({ ...prev, displayOrder: maxOrder + 1 }));
                  }
                }}
                className="flex-1"
                label={t('billingSetupStep.serviceTypes.actions.add', { defaultValue: 'Add service type' })}
              />
            </div>

            {/* Add New Service Type Form */}
            {showAddForm && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-field">
                <h4 className="font-medium">
                  {t('billingSetupStep.serviceTypes.addForm.title', {
                    defaultValue: 'Add new service type'
                  })}
                </h4>
                
                <div className="space-y-field">
                  <div>
                    <Label htmlFor="serviceTypeName">
                      {t('billingSetupStep.serviceTypes.addForm.fields.name.label', {
                        defaultValue: 'Name *'
                      })}
                    </Label>
                    <Input
                      id="serviceTypeName"
                      value={serviceTypeForm.name}
                      onChange={(e) => setServiceTypeForm(prev => ({ ...prev, name: e.target.value }))}
                      placeholder={t('billingSetupStep.serviceTypes.addForm.fields.name.placeholder', {
                        defaultValue: 'e.g., Premium support'
                      })}
                    />
                  </div>

                  <div>
                    <Label htmlFor="serviceTypeDescription">
                      {t('billingSetupStep.serviceTypes.addForm.fields.description.label', {
                        defaultValue: 'Description'
                      })}
                    </Label>
                    <TextArea
                      id="serviceTypeDescription"
                      value={serviceTypeForm.description}
                      onChange={(e) => setServiceTypeForm(prev => ({ ...prev, description: e.target.value }))}
                      placeholder={t('billingSetupStep.serviceTypes.addForm.fields.description.placeholder', {
                        defaultValue: 'Describe this service type...'
                      })}
                      rows={2}
                    />
                  </div>

                  <div>
                    <Label htmlFor="displayOrder">
                      {t('billingSetupStep.serviceTypes.addForm.fields.displayOrder.label', {
                        defaultValue: 'Display order'
                      })}
                    </Label>
                    <NumericInput
                      id="displayOrder"
                      placeholder={t('billingSetupStep.serviceTypes.addForm.fields.displayOrder.placeholder', {
                        defaultValue: 'Leave empty for auto-generate'
                      })}
                      maxDecimals={0}
                      min={0}
                      value={serviceTypeForm.displayOrder}
                      onChange={(displayOrder) => setServiceTypeForm(prev => ({ ...prev, displayOrder }))}
                    />
                    <p className="text-xs text-muted-foreground mt-help">
                      {t('billingSetupStep.serviceTypes.addForm.fields.displayOrder.help', {
                        defaultValue: 'Controls the order in which service types appear in dropdown menus throughout the platform. Lower numbers appear first.'
                      })}
                    </p>
                  </div>

                </div>

                <div className="flex gap-toolbar justify-end">
                  <Button
                    id="cancel-service-type-form"
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setShowAddForm(false);
                      setServiceTypeForm({
                        name: '',
                        description: '',
                        isActive: true,
                        displayOrder: undefined
                      });
                    }}
                  >
                    {t('common.actions.cancel', {
                      defaultValue: 'Cancel'
                    })}
                  </Button>
                  <Button
                    id="save-service-type-form"
                    type="button"
                    onClick={async () => {
                      if (!serviceTypeForm.name.trim()) {
                        toast.error(t('billingSetupStep.serviceTypes.errors.nameRequired', {
                          defaultValue: 'Service type name is required'
                        }));
                        return;
                      }

                      try {
                        // Get the latest service types directly from the API
                        const result = await getTenantServiceTypes();
                        let latestTypes: any[] = [];
                        if (result.success && result.data) {
                          latestTypes = result.data;
                        }

                        // Check if service type already exists using latest data
                        const nameExists = latestTypes.some(type => 
                          type.name.toLowerCase() === serviceTypeForm.name.trim().toLowerCase()
                        );
                        
                        if (nameExists) {
                          toast.error(t('billingSetupStep.serviceTypes.errors.duplicate', {
                            defaultValue: 'Service type with this name already exists'
                          }));
                          return;
                        }
                        
                        // Calculate the actual next order number to avoid conflicts
                        const allOrders = latestTypes.map(t => 
                          t.order_number || t.display_order || 0
                        );
                        const maxOrder = allOrders.length > 0 ? Math.max(...allOrders) : 0;
                        let finalOrder = maxOrder + 1;
                        
                        // If user provided a custom order, check if it's available
                        if (serviceTypeForm.displayOrder && serviceTypeForm.displayOrder > 0) {
                          const usedOrders = new Set(allOrders);
                          if (usedOrders.has(serviceTypeForm.displayOrder)) {
                            // Order is taken, use the next available
                            finalOrder = maxOrder + 1;
                          } else {
                            // Use the user's preferred order
                            finalOrder = serviceTypeForm.displayOrder;
                          }
                        }

                        console.log('Creating service type with order:', finalOrder, 'Existing orders:', allOrders);

                        const created = await createTenantServiceType({
                          name: serviceTypeForm.name,
                          description: serviceTypeForm.description || null,
                          is_active: true,
                          order_number: finalOrder
                        });
                        if (!created.success) {
                          throw new Error(created.error || t('billingSetupStep.serviceTypes.errors.create', {
                            defaultValue: 'Failed to create service type'
                          }));
                        }

                        // Reload tenant types
                        await loadTenantServiceTypes();
                        
                        // Reset form and close
                        setServiceTypeForm({
                          name: '',
                          description: '',
                          isActive: true,
                          displayOrder: undefined
                        });
                        setShowAddForm(false);
                      } catch (error) {
                        handleError(error, t('billingSetupStep.serviceTypes.errors.createRetry', {
                          defaultValue: 'Failed to create service type. Please try again.'
                        }));
                      }
                    }}
                    disabled={!serviceTypeForm.name.trim()}
                  >
                    {t('billingSetupStep.serviceTypes.actions.confirmAdd', {
                      defaultValue: 'Add service type'
                    })}
                  </Button>
                </div>
              </div>
            )}

            {/* Suggested standard service types — shown inline instead of
                behind a separate "Import from Standard" dialog, pre-checked
                so confirming is a single click. */}
            {standardTypes.length > 0 && (
              <div className="border rounded-lg p-tile bg-gray-50 space-y-field">
                <h4 className="font-medium">
                  {t('billingSetupStep.serviceTypes.import.title', {
                    defaultValue: 'Suggested service types'
                  })}
                </h4>

                <p className="text-sm text-gray-600">
                  {t('billingSetupStep.serviceTypes.import.description', {
                    defaultValue: 'These are standard for most MSPs. Uncheck any you don\'t want, then confirm to add the rest. You can rename or remove them later.'
                  })}
                </p>

                {importResult && importResult.imported > 0 && (
              <Alert variant="success">
                <AlertDescription>
                  <p className="font-medium">
                    {importResult.imported === 1
                      ? t('billingSetupStep.serviceTypes.import.success.titleOne', {
                          defaultValue: 'Service type imported successfully!'
                        })
                      : t('billingSetupStep.serviceTypes.import.success.titleOther', {
                          defaultValue: 'Service types imported successfully!'
                        })}
                  </p>
                  <p className="text-sm mt-fact">
                    {t('billingSetupStep.serviceTypes.import.success.description', {
                      defaultValue: '{{count}} types added to your catalog.',
                      count: importResult.imported
                    })}
                    {importResult.skipped > 0 && ` ${t('billingSetupStep.serviceTypes.import.success.skipped', {
                      defaultValue: '{{count}} skipped.',
                      count: importResult.skipped
                    })}`}
                  </p>
                </AlertDescription>
              </Alert>
            )}

            <div className="border rounded-lg overflow-hidden">
              <div className="max-h-64 overflow-y-auto">
                <table className="w-full">
                  <thead className="bg-gray-50 border-b sticky top-0 z-10">
                  <tr>
                    <th className="px-tile-x py-list-row">
                      <div className="flex items-center gap-toolbar">
                        <Checkbox
                          checked={standardTypes.length > 0 && 
                            standardTypes.every(t => selectedTypes.includes(t.id))}
                          onChange={() => {
                            if (standardTypes.every(t => selectedTypes.includes(t.id))) {
                              setSelectedTypes([]);
                            } else {
                              setSelectedTypes(standardTypes.map(t => t.id));
                            }
                          }}
                          disabled={standardTypes.length === 0}
                        />
                      </div>
                    </th>
                    <th className="px-tile-x py-list-row text-left text-sm font-medium text-gray-700">
                      {t('billingSetupStep.serviceTypes.table.headers.name', {
                        defaultValue: 'Name'
                      })}
                    </th>
                    <th className="px-tile-x py-list-row text-left text-sm font-medium text-gray-700">
                      {t('billingSetupStep.serviceTypes.table.headers.order', {
                        defaultValue: 'Order'
                      })}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {standardTypes.map((type, idx) => (
                    <tr key={type.id} className="hover:bg-gray-50">
                      <td className="px-tile-x py-list-row">
                        <Checkbox
                          checked={selectedTypes.includes(type.id)}
                          onChange={() => toggleTypeSelection(type.id)}
                        />
                      </td>
                      <td className="px-tile-x py-list-row text-sm">{type.name}</td>
                      <td className="px-tile-x py-list-row text-sm text-gray-600">{type.display_order || 0}</td>
                    </tr>
                  ))}
                  </tbody>
                </table>
              </div>
            </div>

                <Button
                  id="import-service-types"
                  type="button"
                  onClick={handleImport}
                  disabled={selectedTypes.length === 0 || isImporting}
                  className="w-full"
                >
                  {isImporting
                    ? t('billingSetupStep.serviceTypes.import.actions.importing', {
                        defaultValue: 'Adding...'
                      })
                    : t('billingSetupStep.serviceTypes.import.actions.importSelected', {
                        defaultValue: 'Confirm & add ({{count}})',
                        count: selectedTypes.length
                      })}
                </Button>
              </div>
            )}

            {/* Current Service Types */}
            {tenantTypes.length > 0 && (
              <div className="mt-field">
                <Label className="mb-label block">
                  {t('billingSetupStep.serviceTypes.current.title', {
                    defaultValue: 'Current service types'
                  })}
                </Label>
                <div className="border rounded-lg overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50 border-b">
                      <tr>
                        <th className="px-2 py-1 text-left text-xs font-medium text-gray-700">
                          {t('billingSetupStep.serviceTypes.table.headers.name', {
                            defaultValue: 'Name'
                          })}
                        </th>
                        <th className="px-2 py-1 text-center text-xs font-medium text-gray-700">
                          {t('billingSetupStep.serviceTypes.table.headers.order', {
                            defaultValue: 'Order'
                          })}
                        </th>
                        <th className="px-2 py-1 text-center text-xs font-medium text-gray-700">
                          {t('billingSetupStep.serviceTypes.table.headers.actions', {
                            defaultValue: 'Actions'
                          })}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="bg-white">
                      {tenantTypes.map((type, idx) => (
                        <tr key={type.id}>
                          <td className="px-2 py-1 text-xs">{type.name}</td>
                          <td className="px-2 py-1 text-center text-xs text-gray-600">
                            {(type as any).order_number || (type as any).display_order || '-'}
                          </td>
                          <td className="px-2 py-1 text-center">
                            <Button
                              id={`service-type-remove-${idx}`}
                              data-type-id={type.id}
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => removeServiceType(type.id)}
                              className="p-1 h-6 w-6"
                              title={t('billingSetupStep.serviceTypes.current.removeTitle', {
                                defaultValue: 'Remove service type'
                              })}
                            >
                              <Trash2 className="h-3 w-3 text-gray-500 hover:text-red-600" />
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="space-y-label">
          <Label htmlFor="serviceName">
            {t('billingSetupStep.fields.serviceName.label', {
              defaultValue: 'Service name *'
            })}
          </Label>
          <Input
            id="serviceName"
            value={data.serviceName}
            onChange={(e) => updateData({ serviceName: e.target.value })}
            placeholder={t('billingSetupStep.fields.serviceName.placeholder', {
              defaultValue: 'Managed IT services'
            })}
          />
        </div>

        <div>
          <Label htmlFor="serviceDescription" className="block mb-label">
            {t('billingSetupStep.fields.serviceDescription.label', {
              defaultValue: 'Service description'
            })}
          </Label>
          <TextArea
            id="serviceDescription"
            value={data.serviceDescription}
            onChange={(e) => updateData({ serviceDescription: e.target.value })}
            placeholder={t('billingSetupStep.fields.serviceDescription.placeholder', {
              defaultValue: 'Comprehensive IT support and management services...'
            })}
            rows={3}
            className="!max-w-none"
          />
        </div>

        <div className="space-y-label">
          <Label htmlFor="serviceBillingMode">
            {t('billingSetupStep.fields.billingMode.label', {
              defaultValue: 'Billing mode'
            })}
          </Label>
          <CustomSelect
            id="serviceBillingMode"
            value={data.serviceBillingMode || 'hourly'}
            onValueChange={(value) => updateData({ serviceBillingMode: value as 'fixed' | 'hourly' | 'usage' })}
            options={[
              { value: 'fixed', label: t('billingSetupStep.billingMethods.fixed', { defaultValue: 'Fixed' }) },
              { value: 'hourly', label: t('billingSetupStep.billingMethods.hourly', { defaultValue: 'Hourly' }) },
              { value: 'usage', label: t('billingSetupStep.billingMethods.usage', { defaultValue: 'Usage' }) },
            ]}
          />
        </div>

        <div className="space-y-label">
          <Label htmlFor="servicePrice">
            {t('billingSetupStep.fields.defaultRate.label', {
              defaultValue: 'Default rate'
            })}
          </Label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-500 pointer-events-none">
              {getCurrencySymbol(data.currencyCode || 'USD')}
            </span>
            <Input
              id="servicePrice"
              value={data.servicePrice}
              onChange={(e) => updateData({ servicePrice: e.target.value })}
              placeholder={t('billingSetupStep.fields.defaultRate.placeholder', {
                defaultValue: '150'
              })}
              style={{ paddingLeft: `${getCurrencySymbol(data.currencyCode || 'USD').length * 0.6 + 0.75}rem` }}
            />
          </div>
        </div>
      </div>

      {serviceTypeOptions.length === 0 && attemptedToProceed && (
        <Alert variant="destructive">
          <AlertDescription>
            <span className="font-semibold">
              {t('billingSetupStep.validation.actionRequiredLabel', {
                defaultValue: 'Action required:'
              })}
            </span>{' '}
            {t('billingSetupStep.validation.actionRequiredDescription', {
              defaultValue: 'Confirm a suggested service type above, or add your own, before creating a service.'
            })}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
