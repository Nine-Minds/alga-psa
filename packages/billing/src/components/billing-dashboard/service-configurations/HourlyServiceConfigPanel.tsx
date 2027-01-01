'use client'

import React, { useState, useEffect } from 'react';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Label } from '@alga-psa/ui/components/Label';
import { Card } from '@alga-psa/ui/components/Card';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { IContractLineServiceHourlyConfig, IUserTypeRate } from '@alga-psa/types';
import { Trash2 } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';
import { DEFAULT_HOURLY_MINUTES } from '../../../constants/billing';
import { wholeMinutes } from '../../../lib/billing/compute/hourlyTerms';

interface HourlyServiceConfigPanelProps {
  configuration: Partial<IContractLineServiceHourlyConfig>;
  userTypeRates?: IUserTypeRate[];
  onConfigurationChange: (updates: Partial<IContractLineServiceHourlyConfig>) => void;
  onUserTypeRatesChange?: (rates: IUserTypeRate[]) => void;
  className?: string;
  disabled?: boolean;
}

export function HourlyServiceConfigPanel({
  configuration,
  userTypeRates = [],
  onConfigurationChange,
  onUserTypeRatesChange,
  className = '',
  disabled = false
}: HourlyServiceConfigPanelProps) {
  const { t } = useTranslation('msp/service-catalog');
  const { money } = useCurrencyFormat();
  // A stored 0 is a real value ("no minimum" / "no rounding") and must survive
  // the round trip; only an unset configuration starts on the shared default.
  const [minimumBillableTime, setMinimumBillableTime] = useState(
    configuration.minimum_billable_time ?? DEFAULT_HOURLY_MINUTES,
  );
  const [roundUpToNearest, setRoundUpToNearest] = useState(
    configuration.round_up_to_nearest ?? DEFAULT_HOURLY_MINUTES,
  );
  const [newUserType, setNewUserType] = useState('');
  const [newUserTypeRate, setNewUserTypeRate] = useState<number | undefined>(undefined);
  const [validationErrors, setValidationErrors] = useState<{
    minimumBillableTime?: string;
    roundUpToNearest?: string;
    overtimeRate?: string;
    overtimeThreshold?: string;
    afterHoursMultiplier?: string;
    newUserTypeRate?: string;
  }>({});

  // Update local state when props change
  useEffect(() => {
    setMinimumBillableTime(configuration.minimum_billable_time ?? DEFAULT_HOURLY_MINUTES);
    setRoundUpToNearest(configuration.round_up_to_nearest ?? DEFAULT_HOURLY_MINUTES);
  }, [configuration]);

  // Validate inputs when they change
  useEffect(() => {
    const errors: {
      minimumBillableTime?: string;
      roundUpToNearest?: string;
      overtimeRate?: string;
      overtimeThreshold?: string;
      afterHoursMultiplier?: string;
      newUserTypeRate?: string;
    } = {};

    if (minimumBillableTime < 0) {
      errors.minimumBillableTime = t('hourlyConfig.fields.minimumBillableTime.errorNegative', {
        defaultValue: 'Minimum billable time cannot be negative',
      });
    }

    if (roundUpToNearest < 0) {
      errors.roundUpToNearest = t('hourlyConfig.fields.roundUpToNearest.errorNegative', {
        defaultValue: 'Round up value cannot be negative',
      });
    }

    if (newUserTypeRate !== undefined && newUserTypeRate < 0) {
      errors.newUserTypeRate = t('hourlyConfig.fields.newUserTypeRate.errorNegative', {
        defaultValue: 'User type rate cannot be negative',
      });
    }

    setValidationErrors(errors);
  }, [
    minimumBillableTime,
    roundUpToNearest,
    newUserTypeRate,
    t
  ]);

  const handleMinimumBillableTimeChange = (minutes: number | undefined) => {
    const value = wholeMinutes(minutes);
    setMinimumBillableTime(value);
    onConfigurationChange({ minimum_billable_time: value });
  };

  const handleRoundUpToNearestChange = (minutes: number | undefined) => {
    const value = wholeMinutes(minutes);
    setRoundUpToNearest(value);
    onConfigurationChange({ round_up_to_nearest: value });
  };

  const handleAddUserTypeRate = () => {
    if (!onUserTypeRatesChange || !newUserType || newUserTypeRate === undefined || newUserTypeRate < 0) {
      return;
    }

    const newRate: Partial<IUserTypeRate> = {
      user_type: newUserType,
      rate: newUserTypeRate // Already in cents from state
    };

    onUserTypeRatesChange([...userTypeRates, newRate as IUserTypeRate]);
    setNewUserType('');
    setNewUserTypeRate(undefined);
  };

  const handleRemoveUserTypeRate = (index: number) => {
    if (!onUserTypeRatesChange) return;
    const updatedRates = [...userTypeRates];
    updatedRates.splice(index, 1);
    onUserTypeRatesChange(updatedRates);
  };

  const userTypeOptions = [
    {
      value: 'technician',
      label: t('hourlyConfig.userTypeRates.options.technician', {
        defaultValue: 'Technician',
      }),
    },
    {
      value: 'engineer',
      label: t('hourlyConfig.userTypeRates.options.engineer', {
        defaultValue: 'Engineer',
      }),
    },
    {
      value: 'consultant',
      label: t('hourlyConfig.userTypeRates.options.consultant', {
        defaultValue: 'Consultant',
      }),
    },
    {
      value: 'project_manager',
      label: t('hourlyConfig.userTypeRates.options.project_manager', {
        defaultValue: 'Project manager',
      }),
    },
    {
      value: 'admin',
      label: t('hourlyConfig.userTypeRates.options.admin', {
        defaultValue: 'Administrator',
      }),
    }
  ];

  return (
    <Card className={`p-card ${className}`}>
      <div className="space-y-head">
        <h3 className="text-md font-medium">
          {t('hourlyConfig.title', { defaultValue: 'Hourly rate configuration' })}
        </h3>
        <div className="grid gap-field">
          <div className="grid grid-cols-2 gap-field">
            <div>
              <Label htmlFor="minimum-billable-time">
                {t('hourlyConfig.fields.minimumBillableTime.label', {
                  defaultValue: 'Minimum billable time (minutes)',
                })}
              </Label>
              <NumericInput
                id="minimum-billable-time"
                disabled={disabled}
                className={validationErrors.minimumBillableTime ? 'border-red-500' : ''}
                maxDecimals={0}
                min={0}
                value={minimumBillableTime || undefined}
                onChange={handleMinimumBillableTimeChange}
              />
              {validationErrors.minimumBillableTime ? (
                <p className="text-sm text-red-500 mt-help">{validationErrors.minimumBillableTime}</p>
              ) : (
                <p className="text-sm text-muted-foreground mt-fact">
                  {t('hourlyConfig.fields.minimumBillableTime.help', {
                    defaultValue: 'Minimum time to bill (e.g., 15 minutes)',
                  })}
                </p>
              )}
            </div>
            <div>
              <Label htmlFor="round-up-to-nearest">
                {t('hourlyConfig.fields.roundUpToNearest.label', {
                  defaultValue: 'Round up to nearest (minutes)',
                })}
              </Label>
              <NumericInput
                id="round-up-to-nearest"
                disabled={disabled}
                className={validationErrors.roundUpToNearest ? 'border-red-500' : ''}
                maxDecimals={0}
                min={0}
                value={roundUpToNearest || undefined}
                onChange={handleRoundUpToNearestChange}
              />
              {validationErrors.roundUpToNearest ? (
                <p className="text-sm text-red-500 mt-help">{validationErrors.roundUpToNearest}</p>
              ) : (
                <p className="text-sm text-muted-foreground mt-fact">
                  {t('hourlyConfig.fields.roundUpToNearest.help', {
                    defaultValue: 'Round time entries up to nearest increment',
                  })}
                </p>
              )}
            </div>
          </div>

          {/* User Type Rates Section */}
          {onUserTypeRatesChange && (
            <div className="border p-tile rounded-md bg-muted">
              <h4 className="font-medium mb-head">
                {t('hourlyConfig.userTypeRates.title', {
                  defaultValue: 'User type rates',
                })}
              </h4>
              
              {userTypeRates.length > 0 && (
                <div className="mb-block">
                  <div className="grid grid-cols-3 gap-2 font-medium text-sm mb-1">
                    <div>
                      {t('hourlyConfig.userTypeRates.headers.userType', {
                        defaultValue: 'User type',
                      })}
                    </div>
                    <div>
                      {t('hourlyConfig.userTypeRates.headers.rate', {
                        defaultValue: 'Rate',
                      })}
                    </div>
                    <div></div>
                  </div>
                  {userTypeRates.map((item, index) => (
                    <div key={index} className="grid grid-cols-3 gap-2 items-center mb-1">
                      <div>{userTypeOptions.find(opt => opt.value === item.user_type)?.label || item.user_type}</div>
                      <div>{money(Number(item.rate))}</div>
                      <Button
                        type="button"
                        onClick={() => handleRemoveUserTypeRate(index)}
                        variant="ghost"
                        size="sm"
                        id={`remove-user-type-rate-${index}`}
                        disabled={disabled}
                        className="text-red-600 hover:text-red-800 p-0 h-control w-control"
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
              
              <div className="grid grid-cols-3 gap-field items-end">
                <div>
                  <Label htmlFor="new-user-type">
                    {t('hourlyConfig.fields.newUserType.label', {
                      defaultValue: 'User type',
                    })}
                  </Label>
                  <CustomSelect
                    id="new-user-type"
                    options={userTypeOptions}
                    onValueChange={setNewUserType}
                    value={newUserType}
                    placeholder={t('hourlyConfig.fields.newUserType.placeholder', {
                      defaultValue: 'Select user type',
                    })}
                    disabled={disabled}
                  />
                </div>
                <div>
                  <Label htmlFor="new-user-type-rate">
                    {t('hourlyConfig.fields.newUserTypeRate.label', {
                      defaultValue: 'Rate',
                    })}
                  </Label>
                  <CurrencyInput
                    id="new-user-type-rate"
                    disabled={disabled}
                    className={validationErrors.newUserTypeRate ? 'border-red-500' : ''}
                    min={0}
                    value={newUserTypeRate === undefined ? undefined : newUserTypeRate / 100}
                    onChange={(rate) => setNewUserTypeRate(rate === undefined ? undefined : Math.round(rate * 100))}
                  />
                  {validationErrors.newUserTypeRate && (
                    <p className="text-sm text-red-500 mt-help">{validationErrors.newUserTypeRate}</p>
                  )}
                </div>
                <CreateButton
                  type="button"
                  onClick={handleAddUserTypeRate}
                  id="add-user-type-rate"
                  disabled={disabled || !newUserType || newUserTypeRate === undefined || newUserTypeRate < 0}
                  label={t('hourlyConfig.userTypeRates.actions.addRate', { defaultValue: 'Add rate' })}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </Card>
  );
}
