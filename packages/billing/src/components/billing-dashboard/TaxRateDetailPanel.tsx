'use client';

import React, { useState } from 'react';
import { SettingsFact, SettingsFacts, SettingsPart, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@alga-psa/ui/components/Tabs';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Info, Layers, BarChart2, Calendar, AlertCircle } from 'lucide-react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';

import { TaxCapReadout } from './TaxCapFields';
import { ITaxRate } from '@alga-psa/types';
import { TaxComponentEditor } from '../settings/tax/TaxComponentEditor';
import { TaxThresholdEditor } from '../settings/tax/TaxThresholdEditor';
import { TaxHolidayManager } from '../settings/tax/TaxHolidayManager';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface TaxRateDetailPanelProps {
  taxRate: ITaxRate;
  onBack: () => void;
  isReadOnly?: boolean;
}

export function TaxRateDetailPanel({ taxRate, onBack, isReadOnly = false }: TaxRateDetailPanelProps) {
  const { t } = useTranslation('msp/service-catalog');
  const [activeTab, setActiveTab] = useState('details');

  // Determine the tax rate type
  const isComposite = taxRate.is_composite;

  return (
    <SettingsSection
      id="tax-rate-detail-panel"
      title={(
        <span className="flex items-center gap-toolbar">
          <BackNav id="back-to-tax-rates-button" onBack={onBack} backTo="taxRates" />
          {taxRate.description || taxRate.region_code}
        </span>
      )}
      badges={isComposite ? (
        <Badge variant="outline">
          {t('taxRateDetail.values.composite', { defaultValue: 'Composite' })}
        </Badge>
      ) : undefined}
      description={t('taxRateDetail.subtitle', {
        regionCode: taxRate.region_code,
        percentage: taxRate.tax_percentage,
        defaultValue: '{{regionCode}} - {{percentage}}%',
      })}
    >
      <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
        <TabsList className="grid w-full grid-cols-4">
          <TabsTrigger value="details">
            <Info className="h-4 w-4 mr-toolbar" />
            {t('taxRateDetail.tabs.details', { defaultValue: 'Details' })}
          </TabsTrigger>
          <TabsTrigger value="components">
            <Layers className="h-4 w-4 mr-toolbar" />
            {t('taxRateDetail.tabs.components', { defaultValue: 'Components' })}
          </TabsTrigger>
          <TabsTrigger value="brackets">
            <BarChart2 className="h-4 w-4 mr-toolbar" />
            {t('taxRateDetail.tabs.brackets', { defaultValue: 'Brackets' })}
          </TabsTrigger>
          <TabsTrigger value="holidays">
            <Calendar className="h-4 w-4 mr-toolbar" />
            {t('taxRateDetail.tabs.holidays', { defaultValue: 'Holidays' })}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="details" className="mt-field">
          <div className="space-y-field">
            <SettingsFacts>
              <SettingsFact label={t('taxRateDetail.fields.regionCode', { defaultValue: 'Region code' })}>
                {taxRate.region_code}
              </SettingsFact>
              <SettingsFact label={t('taxRateDetail.fields.taxPercentage', { defaultValue: 'Tax percentage' })}>
                {taxRate.tax_percentage}%
              </SettingsFact>
              <SettingsFact label={t('taxRateDetail.fields.description', { defaultValue: 'Description' })}>
                {taxRate.description || t('taxRateDetail.values.dash', { defaultValue: '-' })}
              </SettingsFact>
              <SettingsFact label={t('taxRateDetail.fields.taxType', { defaultValue: 'Tax type' })}>
                {taxRate.tax_type || t('taxRateDetail.values.dash', { defaultValue: '-' })}
              </SettingsFact>
              <SettingsFact label={t('taxRateDetail.fields.startDate', { defaultValue: 'Start date' })}>
                {new Date(taxRate.start_date).toLocaleDateString()}
              </SettingsFact>
              <SettingsFact label={t('taxRateDetail.fields.endDate', { defaultValue: 'End date' })}>
                {taxRate.end_date
                  ? new Date(taxRate.end_date).toLocaleDateString()
                  : t('taxRateDetail.values.noEndDate', { defaultValue: 'No end date' })}
              </SettingsFact>
              <SettingsFact label={t('taxRateDetail.fields.isComposite', { defaultValue: 'Is composite' })}>
                {taxRate.is_composite
                  ? t('taxRateDetail.values.yes', { defaultValue: 'Yes' })
                  : t('taxRateDetail.values.no', { defaultValue: 'No' })}
              </SettingsFact>
              <SettingsFact label={t('taxRateDetail.fields.isActive', { defaultValue: 'Is active' })}>
                <Badge variant={taxRate.is_active ? 'default' : 'outline'}>
                  {taxRate.is_active
                    ? t('taxRateDetail.values.active', { defaultValue: 'Active' })
                    : t('taxRateDetail.values.inactive', { defaultValue: 'Inactive' })}
                </Badge>
              </SettingsFact>
            </SettingsFacts>

            <SettingsPart title={t('taxRates.cap.title')} help={t('taxRates.cap.scope')}>
              <TaxCapReadout rate={taxRate} />
              <SettingsFacts>
                <SettingsFact label={t('taxRates.cap.currency')}>
                  {taxRate.currency_code || t('taxRates.cap.universal')}
                </SettingsFact>
              </SettingsFacts>
            </SettingsPart>

            {/* Tax Precedence Info */}
            <Alert variant="info" showIcon>
              <AlertDescription>
                <p className="font-medium mb-head">
                  {t('taxRateDetail.precedence.title', {
                    defaultValue: 'Tax calculation precedence',
                  })}
                </p>
                <ol className="list-decimal list-inside space-y-fact text-sm">
                  <li>
                    {t('taxRateDetail.precedence.clientExempt', {
                      defaultValue:
                        'Client tax exempt flag is checked first (if exempt, no tax applied)',
                    })}
                  </li>
                  <li>
                    {t('taxRateDetail.precedence.serviceSpecific', {
                      defaultValue: 'Service-specific tax rate is used if assigned',
                    })}
                  </li>
                  <li>
                    {t('taxRateDetail.precedence.clientDefault', {
                      defaultValue: 'Client default tax rate is used as fallback',
                    })}
                  </li>
                  <li>
                    {t('taxRateDetail.precedence.regionLookup', {
                      defaultValue:
                        'Tax region lookup determines applicable rate based on location',
                    })}
                  </li>
                </ol>
              </AlertDescription>
            </Alert>
          </div>
        </TabsContent>

        <TabsContent value="components" className="mt-field">
          {isComposite && <p className="mb-field text-sm">{t('taxRates.cap.composite')}</p>}
          {!isComposite ? (
            <Alert variant="info" showIcon={false}>
              <AlertCircle className="h-4 w-4 absolute left-4 top-4" />
              <AlertDescription>
                <p>
                  {t('taxRateDetail.components.simpleRateMessage', {
                    defaultValue:
                      'This is a simple tax rate, not a composite rate. Tax components are only used for composite taxes.',
                  })}
                </p>
                <p className="mt-text">
                  {t('taxRateDetail.components.enableCompositeMessage', {
                    defaultValue:
                      'To use tax components, mark this rate as composite when editing it.',
                  })}
                </p>
              </AlertDescription>
            </Alert>
          ) : (
            <TaxComponentEditor
              taxRateId={taxRate.tax_rate_id}
              isReadOnly={isReadOnly}
            />
          )}
        </TabsContent>

        <TabsContent value="brackets" className="mt-field">
          <div className="space-y-field">
            <Alert variant="info" showIcon>
              <AlertDescription>
                <p>
                  {t('taxRateDetail.brackets.precedence', {
                    defaultValue:
                      'When brackets are defined, they take precedence over the flat percentage rate.',
                  })}
                </p>
              </AlertDescription>
            </Alert>
            <TaxThresholdEditor
              taxRateId={taxRate.tax_rate_id}
              isReadOnly={isReadOnly}
            />
          </div>
        </TabsContent>

        <TabsContent value="holidays" className="mt-field">
          <TaxHolidayManager
            taxRateId={taxRate.tax_rate_id}
            taxRateName={taxRate.description || taxRate.region_code}
            isReadOnly={isReadOnly}
          />
        </TabsContent>
      </Tabs>
    </SettingsSection>
  );
}

export default TaxRateDetailPanel;
