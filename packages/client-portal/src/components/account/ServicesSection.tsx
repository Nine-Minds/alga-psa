'use client';

import { Card } from "@alga-psa/ui/components/Card";
import { Badge } from "@alga-psa/ui/components/Badge";
import { Table } from "@alga-psa/ui/components/Table";
import { Button } from "@alga-psa/ui/components/Button";
import { Dialog, DialogContent, DialogFooter } from "@alga-psa/ui/components/Dialog";
import { useState, useEffect } from 'react';
import {
  getActiveServices,
  getServiceUpgrades,
  upgradeService,
  downgradeService,
  type Service,
  type ServicePlan
} from "@alga-psa/client-portal/actions";
import { useCurrencyFormat } from '@alga-psa/ui/lib/currency/useCurrencyFormat';
import { formatBilledCadence } from '../billing/billedCadenceLabel';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (
  value: unknown
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

export default function ServicesSection() {
  const { t: tAccount } = useTranslation('client-portal');
  const { t: tCommon } = useTranslation('common');
  const { t: tBilling } = useTranslation('features/billing');
  const { money } = useCurrencyFormat();
  const billingLabel = (service: Service) =>
    `${tBilling(`enums.contractLineType.${service.billing.type}`)} · ${formatBilledCadence(tBilling, service.billing.frequency)}`;
  const rateLabel = (service: Service) => service.rate
    ? `${money(Number(service.rate.amount), service.rate.currencyCode)} / ${formatBilledCadence(tBilling, service.billing.frequency)}`
    : '';
  const tAccountServices = (key: string, options?: Record<string, any> | string): string => {
    if (typeof options === 'string') {
      return tAccount(`account.services.${key}`, { defaultValue: options });
    }
    return tAccount(`account.services.${key}`, options) as string;
  };
  const [services, setServices] = useState<Service[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedService, setSelectedService] = useState<Service | null>(null);
  const [availableContractLines, setAvailableContractLines] = useState<ServicePlan[]>([]);
  const [isManaging, setIsManaging] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    const loadServices = async () => {
      try {
        const data = await getActiveServices();
        if (isReturnedActionError(data)) {
          setError(getErrorMessage(data));
          return;
        }
        setServices(data);
      } catch (err) {
        console.error('Failed to load services:', err);
        setError(tAccountServices('loadError', 'Failed to load services'));
      } finally {
        setIsLoading(false);
      }
    };

    loadServices();
  }, []);

  const handleManageService = async (service: Service) => {
    setSelectedService(service);
    setActionError('');
    setIsProcessing(false);

    try {
      const contractLines = await getServiceUpgrades(service.id);
      if (isReturnedActionError(contractLines)) {
        setError(getErrorMessage(contractLines));
        return;
      }
      setAvailableContractLines(contractLines);
      setIsManaging(true);
    } catch (err) {
      console.error('Failed to load service contract lines:', err);
      setError(tAccountServices('loadContractLinesError', 'Failed to load service contract lines'));
    }
  };

  const handleServiceChange = async (contractLineId: string, isUpgrade: boolean) => {
    if (!selectedService) return;
    
    setIsProcessing(true);
    setActionError('');

    try {
      if (isUpgrade) {
        const result = await upgradeService(selectedService.id, contractLineId);
        if (isReturnedActionError(result)) {
          setActionError(getErrorMessage(result));
          return;
        }
      } else {
        const result = await downgradeService(selectedService.id, contractLineId);
        if (isReturnedActionError(result)) {
          setActionError(getErrorMessage(result));
          return;
        }
      }

      // Refresh services list
      const updatedServices = await getActiveServices();
      if (isReturnedActionError(updatedServices)) {
        setActionError(getErrorMessage(updatedServices));
        return;
      }
      setServices(updatedServices);
      
      // Close dialog
      setIsManaging(false);
      setSelectedService(null);
      setAvailableContractLines([]);
    } catch (err) {
      console.error('Failed to update service:', err);
      setActionError(tAccountServices('updateError', 'Failed to update service'));
    } finally {
      setIsProcessing(false);
    }
  };

  if (isLoading) {
    return <div className="text-center py-empty">{tAccountServices('loading', 'Loading services...')}</div>;
  }

  if (error) {
    return (
      <div className="text-center py-empty text-red-500">
        {error}
      </div>
    );
  }

  return (
    <div className="space-y-block">
      {/* Active Services */}
      <section>
        <h3 className="text-lg font-medium mb-head">{tAccountServices('activeTitle', 'Active services')}</h3>
        <Table>
          <thead>
            <tr>
              <th>{tAccountServices('columns.service', 'Service')}</th>
              <th>{tAccountServices('columns.description', 'Description')}</th>
              <th>{tAccountServices('columns.status', 'Status')}</th>
              <th>{tAccountServices('columns.currentContractLine', 'Current contract line')}</th>
              <th>{tAccountServices('columns.nextBilling', 'Next billing')}</th>
              <th>{tCommon('common.actions', 'Actions')}</th>
            </tr>
          </thead>
          <tbody>
            {services.length === 0 ? (
              <tr>
                <td colSpan={6} className="text-center py-list-row text-gray-500">
                  {tAccountServices('empty', 'No active services found')}
                </td>
              </tr>
            ) : (
              services.map((service): React.JSX.Element => (
                <tr key={service.id}>
                  <td className="font-medium">{service.name}</td>
                  <td className="text-sm text-gray-600">{service.description}</td>
                  <td>
                    <Badge variant={
                      service.status === 'active' ? 'success' :
                      service.status === 'pending' ? 'warning' :
                      'default-muted'
                    }>
                      {service.status}
                    </Badge>
                  </td>
                  <td>
                    <div className="text-sm">
                      <div>{billingLabel(service)}</div>
                      {service.rate && (
                        <div className="text-gray-600">{rateLabel(service)}</div>
                      )}
                    </div>
                  </td>
                  <td>{service.nextBillingDate}</td>
                  <td>
                    <Button 
                      id={`manage-service-${service.id}`}
                      variant="ghost" 
                      size="sm"
                      onClick={() => handleManageService(service)}
                      disabled={!service.canManage}
                    >
                      {tAccountServices('actions.manage', 'Manage')}
                    </Button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </Table>
      </section>

      {/* Service Management Dialog */}
      <Dialog isOpen={isManaging} onClose={() => {
        setIsManaging(false);
        setSelectedService(null);
        setAvailableContractLines([]);
        setActionError('');
      }}>
        <DialogContent>
          <div className="space-y-block">
            <h3 className="text-lg font-medium">
              {tAccountServices('manageTitle', {
                defaultValue: 'Manage {{service}}',
                service: selectedService?.name || tAccountServices('genericServiceLabel', 'Service')
              })}
            </h3>

            <div>
              <h4 className="text-sm font-medium mb-title">{tAccountServices('currentContractLine', 'Current contract line')}</h4>
              <div className="text-sm text-gray-600">
                {selectedService && billingLabel(selectedService)}
                {selectedService?.rate && (
                  <span className="ml-toolbar">{rateLabel(selectedService)}</span>
                )}
              </div>
            </div>

            <div>
              <h4 className="text-sm font-medium mb-head">{tAccountServices('availableContractLines', 'Available contract lines')}</h4>
              <div className="space-y-block">
                {availableContractLines.map((contractLine): React.JSX.Element => (
                  <Card key={contractLine.id} className="p-card">
                    <div className="flex justify-between items-start">
                      <div>
                        <h5 className="font-medium">{contractLine.name}</h5>
                        <p className="text-sm text-gray-600 mt-title">{contractLine.description}</p>
                        <div className="mt-fact">
                          <span className="text-sm font-medium">{contractLine.rate.displayAmount}</span>
                        </div>
                      </div>
                      <div>
                        {!contractLine.isCurrentPlan && (
                          <Button
                            id={`contract-line-change-${contractLine.id}`}
                            variant="outline"
                            size="sm"
                            onClick={() => handleServiceChange(
                              contractLine.id,
                              Number(contractLine.rate.amount) > Number(selectedService?.rate?.amount || 0)
                            )}
                            disabled={isProcessing}
                          >
                            {isProcessing
                              ? tCommon('status.processing', 'Processing...')
                              : Number(contractLine.rate.amount) > Number(selectedService?.rate?.amount || 0)
                                ? tAccountServices('actions.upgrade', 'Upgrade')
                                : tAccountServices('actions.downgrade', 'Downgrade')
                            }
                          </Button>
                        )}
                      </div>
                    </div>
                  </Card>
                ))}
              </div>
            </div>

            {actionError && (
              <p className="text-sm text-red-500">{actionError}</p>
            )}

            <DialogFooter>
              <Button
                id="close-service-dialog-button"
                variant="ghost"
                onClick={() => {
                  setIsManaging(false);
                  setSelectedService(null);
                  setAvailableContractLines([]);
                  setActionError('');
                }}
                disabled={isProcessing}
              >
                {tCommon('common.close', 'Close')}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>

      {/* Available Services */}
      <section>
        <h3 className="text-lg font-medium mb-head">{tAccountServices('catalog.title', 'Available services')}</h3>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-block">
          <Card className="p-card hover:shadow-lg transition-shadow duration-200">
            <div className="flex flex-col h-full">
              <h4 className="text-lg font-medium mb-title">{tAccountServices('catalog.managedIt.title', 'Managed IT support')}</h4>
              <p className="text-sm text-gray-600 mb-block flex-grow">
                {tAccountServices('catalog.managedIt.description', '24/7 IT support and monitoring for your business. Includes proactive maintenance, security updates, and dedicated technical support.')}
              </p>
              <div className="flex justify-between items-center mt-auto">
                <span className="text-sm font-medium">{tAccountServices('catalog.managedIt.price', 'Starting at $299/mo')}</span>
                <Button 
                  id="learn-more-managed-it"
                  variant="outline" 
                  size="sm"
                >
                  {tAccountServices('catalog.learnMore', 'Learn more')}
                </Button>
              </div>
            </div>
          </Card>

          <Card className="p-card hover:shadow-lg transition-shadow duration-200">
            <div className="flex flex-col h-full">
              <h4 className="text-lg font-medium mb-title">{tAccountServices('catalog.cloudBackup.title', 'Cloud backup')}</h4>
              <p className="text-sm text-gray-600 mb-block flex-grow">
                {tAccountServices('catalog.cloudBackup.description', 'Secure cloud backup and disaster recovery solutions. Automated backups, quick recovery options, and data encryption included.')}
              </p>
              <div className="flex justify-between items-center mt-auto">
                <span className="text-sm font-medium">{tAccountServices('catalog.cloudBackup.price', 'Starting at $99/mo')}</span>
                <Button 
                  id="learn-more-cloud-backup"
                  variant="outline" 
                  size="sm"
                >
                  {tAccountServices('catalog.learnMore', 'Learn more')}
                </Button>
              </div>
            </div>
          </Card>

          <Card className="p-card hover:shadow-lg transition-shadow duration-200">
            <div className="flex flex-col h-full">
              <h4 className="text-lg font-medium mb-title">{tAccountServices('catalog.cybersecurity.title', 'Cybersecurity')}</h4>
              <p className="text-sm text-gray-600 mb-block flex-grow">
                {tAccountServices('catalog.cybersecurity.description', 'Advanced security monitoring and threat prevention. Includes firewall management, endpoint protection, and regular security assessments.')}
              </p>
              <div className="flex justify-between items-center mt-auto">
                <span className="text-sm font-medium">{tAccountServices('catalog.cybersecurity.price', 'Starting at $199/mo')}</span>
                <Button 
                  id="learn-more-cybersecurity"
                  variant="outline" 
                  size="sm"
                >
                  {tAccountServices('catalog.learnMore', 'Learn more')}
                </Button>
              </div>
            </div>
          </Card>
        </div>
      </section>
    </div>
  );
}
