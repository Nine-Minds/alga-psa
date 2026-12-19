'use client';

import React, { useState, useEffect } from 'react';
import { Card, CardHeader, CardContent, CardTitle, CardFooter } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '@alga-psa/ui/components/Table';
import { PlusCircle, Trash2 } from 'lucide-react';
import { IService } from '@alga-psa/types';
import { getServiceRateTiers, updateServiceRateTiers } from '@alga-psa/billing/actions/serviceRateTierActions';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

// Define the rate tier interface
interface RateTier {
  id: string;
  minQuantity: number;
  maxQuantity: number | null;
  rate: number;
  isNew?: boolean;
}

interface ServiceRateTiersProps {
  service: IService;
  onUpdate?: () => void;
}

const isReturnedActionError = (result: unknown) => (
  isActionMessageError(result) || isActionPermissionError(result)
);

export function ServiceRateTiers({ service, onUpdate }: ServiceRateTiersProps) {
  const { t } = useTranslation('msp/service-catalog');
  const { formatCurrency } = useFormatters();
  const [tiers, setTiers] = useState<RateTier[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const currencyCode = service.prices?.[0]?.currency_code || 'USD';

  // Load existing tiers from the database
  useEffect(() => {
    const fetchTiers = async () => {
      try {
        setIsLoading(true);
        setError(null);
        
        const serviceTiers = await getServiceRateTiers(service.service_id);
        if (isReturnedActionError(serviceTiers)) {
          setError(getErrorMessage(serviceTiers));
          setTiers([
            {
              id: `tier-${Date.now()}`,
              minQuantity: 1,
              maxQuantity: null,
              rate: service.default_rate ?? 0,
              isNew: true
            }
          ]);
          return;
        }
        
        if (serviceTiers.length > 0) {
          // Convert from IServiceRateTier to RateTier format
          const formattedTiers = serviceTiers.map(tier => ({
            id: tier.tier_id,
            minQuantity: tier.min_quantity,
            maxQuantity: tier.max_quantity,
            rate: tier.rate
          }));
          
          setTiers(formattedTiers);
        } else {
          // Initialize with a default tier based on service default_rate
          setTiers([
            {
              id: `tier-${Date.now()}`,
              minQuantity: 1,
              maxQuantity: null,
              rate: service.default_rate ?? 0,
              isNew: true
            }
          ]);
        }
      } catch (err) {
        console.error('Error loading service rate tiers:', err);
        setError(t('rateTiers.errors.load', { defaultValue: 'Failed to load rate tiers' }));
        
        // Set default tier on error
        setTiers([
          {
            id: `tier-${Date.now()}`,
            minQuantity: 1,
            maxQuantity: null,
            rate: service.default_rate ?? 0,
            isNew: true
          }
        ]);
      } finally {
        setIsLoading(false);
      }
    };

    fetchTiers();
  }, [service.service_id, service.default_rate, t]);

  const addTier = () => {
    // Find the highest max quantity to set as the new min quantity
    const highestMax = tiers.reduce((max, tier) => {
      if (tier.maxQuantity !== null && tier.maxQuantity > max) {
        return tier.maxQuantity;
      }
      return max;
    }, 0);

    const newMinQuantity = highestMax > 0 ? highestMax + 1 : 1;
    
    // Create a new tier with a 5% discount from the previous tier
    const previousRate = tiers.length > 0 ? tiers[tiers.length - 1].rate : service.default_rate ?? 0;
    const discountedRate = Math.round(previousRate * 0.95 * 100) / 100; // 5% discount, rounded to 2 decimal places

    const newTier: RateTier = {
      id: `tier-${Date.now()}`,
      minQuantity: newMinQuantity,
      maxQuantity: null,
      rate: discountedRate,
      isNew: true
    };

    // If there's an existing tier with null maxQuantity, update it
    const updatedTiers = [...tiers];
    const unlimitedTierIndex = updatedTiers.findIndex(tier => tier.maxQuantity === null);
    
    if (unlimitedTierIndex !== -1) {
      updatedTiers[unlimitedTierIndex] = {
        ...updatedTiers[unlimitedTierIndex],
        maxQuantity: newMinQuantity - 1
      };
    }

    setTiers([...updatedTiers, newTier]);
  };

  const removeTier = (id: string) => {
    // Don't allow removing the last tier
    if (tiers.length <= 1) {
      setError(t('rateTiers.errors.lastTier', { defaultValue: 'Cannot remove the last tier' }));
      return;
    }

    const tierIndex = tiers.findIndex(tier => tier.id === id);
    if (tierIndex === -1) return;

    const updatedTiers = [...tiers];
    
    // If removing a tier that's not the last one, update the next tier's minQuantity
    if (tierIndex < tiers.length - 1) {
      const currentTier = tiers[tierIndex];
      const nextTier = updatedTiers[tierIndex + 1];
      
      updatedTiers[tierIndex + 1] = {
        ...nextTier,
        minQuantity: currentTier.minQuantity
      };
    }
    
    // If removing a tier that's not the first one, update the previous tier's maxQuantity
    if (tierIndex > 0) {
      const currentTier = tiers[tierIndex];
      const prevTier = updatedTiers[tierIndex - 1];
      
      updatedTiers[tierIndex - 1] = {
        ...prevTier,
        maxQuantity: currentTier.maxQuantity
      };
    }
    
    setTiers(updatedTiers.filter(tier => tier.id !== id));
  };

  const updateTierField = (id: string, field: keyof RateTier, value: number | null) => {
    const updatedTiers = tiers.map(tier => {
      if (tier.id === id) {
        return { ...tier, [field]: value };
      }
      return tier;
    });
    
    // Sort tiers by minQuantity to maintain order
    updatedTiers.sort((a, b) => a.minQuantity - b.minQuantity);
    
    setTiers(updatedTiers);
  };

  const handleSave = async () => {
    try {
      setIsSaving(true);
      setError(null);

      // Validate tiers
      for (let i = 0; i < tiers.length; i++) {
        const tier = tiers[i];
        
        if (tier.minQuantity <= 0) {
          setError(t('rateTiers.errors.minPositive', {
            defaultValue: 'Minimum quantity must be greater than 0',
          }));
          setIsSaving(false);
          return;
        }
        
        if (tier.maxQuantity !== null && tier.maxQuantity <= tier.minQuantity) {
          setError(t('rateTiers.errors.maxGreaterThanMin', {
            defaultValue: 'Maximum quantity must be greater than minimum quantity',
          }));
          setIsSaving(false);
          return;
        }
        
        if (tier.rate < 0) {
          setError(t('rateTiers.errors.rateNegative', {
            defaultValue: 'Rate cannot be negative',
          }));
          setIsSaving(false);
          return;
        }
        
        // Check for overlapping ranges
        for (let j = 0; j < tiers.length; j++) {
          if (i !== j) {
            const otherTier = tiers[j];
            
            const thisMin = tier.minQuantity;
            const thisMax = tier.maxQuantity === null ? Infinity : tier.maxQuantity;
            const otherMin = otherTier.minQuantity;
            const otherMax = otherTier.maxQuantity === null ? Infinity : otherTier.maxQuantity;
            
            if ((thisMin <= otherMax && thisMax >= otherMin) ||
                (otherMin <= thisMax && otherMax >= thisMin)) {
              setError(t('rateTiers.errors.overlap', {
                defaultValue: 'Tier ranges cannot overlap',
              }));
              setIsSaving(false);
              return;
            }
          }
        }
      }

      // Convert tiers to the format expected by the API
      const tierData = tiers.map(tier => ({
        min_quantity: tier.minQuantity,
        max_quantity: tier.maxQuantity,
        rate: tier.rate
      }));

      // Save tiers to the database
      const result = await updateServiceRateTiers(service.service_id, tierData);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      
      // Mark all tiers as not new
      setTiers(tiers.map(tier => ({ ...tier, isNew: false })));

      if (onUpdate) {
        onUpdate();
      }
      
      // Show success message
      setError(null);
    } catch (err) {
      console.error('Error saving rate tiers:', err);
      setError(t('rateTiers.errors.save', { defaultValue: 'Failed to save rate tiers' }));
    } finally {
      setIsSaving(false);
    }
  };

  const formatTierRate = (value: number) => formatCurrency(value, currencyCode);

  return (
    <Card className="w-full">
      <CardHeader>
        <CardTitle>
          {t('rateTiers.title', { defaultValue: 'Rate Tiers & Quantity Discounts' })}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="flex justify-center items-center h-40">
            <p className="text-muted-foreground">
              {t('rateTiers.loading', { defaultValue: 'Loading rate tiers...' })}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {t('rateTiers.description', {
              defaultValue:
                'Configure different rates based on quantity ranges. Higher quantities can have discounted rates.',
            })}
          </p>
          
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>
                  {t('rateTiers.table.minQuantity', { defaultValue: 'Min Quantity' })}
                </TableHead>
                <TableHead>
                  {t('rateTiers.table.maxQuantity', { defaultValue: 'Max Quantity' })}
                </TableHead>
                <TableHead>
                  {t('rateTiers.table.rate', {
                    unit: service.unit_of_measure,
                    defaultValue: 'Rate ({{unit}})',
                  })}
                </TableHead>
                <TableHead className="w-[100px]">
                  {t('rateTiers.table.actions', { defaultValue: 'Actions' })}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tiers.map((tier) => (
                <TableRow key={tier.id} className={tier.isNew ? "bg-blue-50" : ""}>
                  <TableCell>
                    <Input
                      id={`min-quantity-${tier.id}`}
                      type="number"
                      value={tier.minQuantity}
                      onChange={(e) => updateTierField(tier.id, 'minQuantity', parseInt(e.target.value) || 0)}
                      min={1}
                      className="w-24"
                    />
                  </TableCell>
                  <TableCell>
                    <Input
                      id={`max-quantity-${tier.id}`}
                      type="number"
                      value={tier.maxQuantity === null ? '' : tier.maxQuantity}
                      onChange={(e) => {
                        const value = e.target.value === '' ? null : parseInt(e.target.value);
                        updateTierField(tier.id, 'maxQuantity', value);
                      }}
                      min={tier.minQuantity + 1}
                      placeholder={t('rateTiers.table.unlimited', { defaultValue: 'Unlimited' })}
                      className="w-24"
                    />
                  </TableCell>
                  <TableCell>
                    <div>
                      <Input
                        id={`rate-${tier.id}`}
                        type="number"
                        value={tier.rate}
                        onChange={(e) => updateTierField(tier.id, 'rate', parseFloat(e.target.value) || 0)}
                        min={0}
                        step={0.01}
                        className="w-24"
                      />
                      <p className="mt-1 text-xs text-muted-foreground">
                        {t('rateTiers.formattedRate', {
                          rate: formatTierRate(tier.rate),
                          unit: service.unit_of_measure,
                          defaultValue: '{{rate}} per {{unit}}',
                        })}
                      </p>
                    </div>
                  </TableCell>
                  <TableCell>
                    <Button
                      id={`remove-tier-${tier.id}`}
                      variant="ghost"
                      size="sm"
                      onClick={() => removeTier(tier.id)}
                      disabled={tiers.length <= 1}
                    >
                      <Trash2 className="h-4 w-4 text-red-500" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          
          <div className="flex justify-start">
            <Button
              id="add-tier-button"
              variant="outline"
              size="sm"
              onClick={addTier}
              className="flex items-center gap-1"
            >
              <PlusCircle className="h-4 w-4" />
              {t('rateTiers.actions.addTier', { defaultValue: 'Add Tier' })}
            </Button>
          </div>
          
          {error && <p className="text-red-500 text-sm">{error}</p>}
          </div>
        )}
      </CardContent>
      <CardFooter className="flex justify-end">
        <Button 
          id="save-rate-tiers-button"
          onClick={handleSave} 
          disabled={isSaving}
        >
          {isSaving
            ? t('rateTiers.actions.saving', { defaultValue: 'Saving...' })
            : t('rateTiers.actions.save', { defaultValue: 'Save Rate Tiers' })}
        </Button>
      </CardFooter>
    </Card>
  );
}
