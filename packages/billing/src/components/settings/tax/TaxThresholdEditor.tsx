'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import type { TFunction } from 'i18next';
import * as z from 'zod';
import toast from 'react-hot-toast';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { MoreVertical, PlusCircle, Info, AlertTriangle } from 'lucide-react';

import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import GenericDialog from '@alga-psa/ui/components/GenericDialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from '@alga-psa/ui/components/DropdownMenu';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useCurrencyFormat } from '@alga-psa/ui/lib';

import { ITaxRateThreshold } from '@alga-psa/types';
import { ColumnDefinition } from '@alga-psa/types';
import {
  getTaxRateThresholdsByTaxRate,
  createTaxRateThreshold,
  updateTaxRateThreshold,
  deleteTaxRateThreshold,
} from '../../../actions/taxSettingsActions';

// Zod schema for form validation
const buildTaxThresholdSchema = (t: TFunction) => z.object({
  min_amount: z.number().min(0, t('tax.thresholds.validation.minAmountMin', {
    defaultValue: 'Min amount must be 0 or greater',
  })),
  max_amount: z.number().nullable().optional(),
  rate: z.number().min(0, t('tax.thresholds.validation.rateMin', { defaultValue: 'Rate must be 0 or greater' })).max(100, t('tax.thresholds.validation.rateMax', {
    defaultValue: 'Rate cannot exceed 100%',
  })),
}).refine(
  (data) => {
    if (data.max_amount !== null && data.max_amount !== undefined) {
      return data.max_amount > data.min_amount;
    }
    return true;
  },
  {
    message: t('tax.thresholds.validation.maxAboveMin', {
      defaultValue: 'Max amount must be greater than min amount',
    }),
    path: ['max_amount'],
  }
);

type TaxThresholdFormData = z.infer<ReturnType<typeof buildTaxThresholdSchema>>;

type ReturnedActionError = ActionMessageError | ActionPermissionError;

const isReturnedActionError = (value: unknown): value is ReturnedActionError =>
  isActionMessageError(value) || isActionPermissionError(value);

interface TaxThresholdEditorProps {
  taxRateId: string;
  currency?: string;
  isReadOnly?: boolean;
}

export function TaxThresholdEditor({ taxRateId, currency, isReadOnly = false }: TaxThresholdEditorProps) {
  const { t } = useTranslation('msp/billing-settings');
  const { symbol } = useCurrencyFormat();
  const currencySymbol = currency ?? symbol();
  const [thresholds, setThresholds] = useState<ITaxRateThreshold[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingThreshold, setEditingThreshold] = useState<ITaxRateThreshold | null>(null);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [thresholdToDelete, setThresholdToDelete] = useState<ITaxRateThreshold | null>(null);
  const [previewAmount, setPreviewAmount] = useState<number>(75000);

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  const taxThresholdSchema = useMemo(() => buildTaxThresholdSchema(t), [t]);
  const form = useForm<TaxThresholdFormData>({
    resolver: zodResolver(taxThresholdSchema),
    defaultValues: {
      min_amount: 0,
      max_amount: null,
      rate: 0,
    },
  });

  const fetchThresholds = useCallback(async () => {
    if (!taxRateId) return;
    setIsLoading(true);
    try {
      const fetchedThresholds = await getTaxRateThresholdsByTaxRate(taxRateId);
      if (isReturnedActionError(fetchedThresholds)) {
        setThresholds([]);
        handleError(fetchedThresholds, t('tax.thresholds.errors.load', { defaultValue: 'Failed to load tax brackets.' }));
        return;
      }
      setThresholds(fetchedThresholds);
    } catch (error) {
      handleError(error, t('tax.thresholds.errors.load', { defaultValue: 'Failed to load tax brackets.' }));
    } finally {
      setIsLoading(false);
    }
  }, [taxRateId, t]);

  useEffect(() => {
    fetchThresholds();
  }, [fetchThresholds]);

  // Check for gaps and overlaps in brackets
  const bracketIssues = useMemo(() => {
    const issues: string[] = [];
    const sortedThresholds = [...thresholds].sort((a, b) => a.min_amount - b.min_amount);

    for (let i = 0; i < sortedThresholds.length; i++) {
      const current = sortedThresholds[i];
      const next = sortedThresholds[i + 1];

      if (next) {
        const currentMax = current.max_amount;
        if (currentMax === null || currentMax === undefined) {
          issues.push(t('tax.thresholds.issueNoMax', {
            from: `${currencySymbol}${current.min_amount.toLocaleString()}`,
            defaultValue: 'Bracket starting at {{from}} has no max but is not the last bracket.'
          }));
        } else if (currentMax < next.min_amount) {
          issues.push(t('tax.thresholds.issueGap', {
            from: `${currencySymbol}${currentMax.toLocaleString()}`,
            to: `${currencySymbol}${next.min_amount.toLocaleString()}`,
            defaultValue: 'Gap between {{from}} and {{to}}'
          }));
        } else if (currentMax > next.min_amount) {
          issues.push(t('tax.thresholds.issueOverlap', {
            at: `${currencySymbol}${currentMax.toLocaleString()}`,
            defaultValue: 'Overlap between brackets at {{at}}'
          }));
        }
      }
    }

    return issues;
  }, [thresholds, currencySymbol, t]);

  // Get suggested min_amount for new bracket
  const getSuggestedMinAmount = useCallback(() => {
    if (thresholds.length === 0) return 0;
    const sortedThresholds = [...thresholds].sort((a, b) => a.min_amount - b.min_amount);
    const lastThreshold = sortedThresholds[sortedThresholds.length - 1];
    return lastThreshold.max_amount ?? lastThreshold.min_amount + 1;
  }, [thresholds]);

  const handleOpenDialog = (threshold: ITaxRateThreshold | null = null) => {
    setEditingThreshold(threshold);
    if (threshold) {
      form.reset({
        min_amount: threshold.min_amount,
        max_amount: threshold.max_amount ?? null,
        rate: threshold.rate,
      });
    } else {
      form.reset({
        min_amount: getSuggestedMinAmount(),
        max_amount: null,
        rate: 0,
      });
    }
    setIsDialogOpen(true);
  };

  const handleCloseDialog = () => {
    setIsDialogOpen(false);
    setEditingThreshold(null);
    form.reset();
  };

  const handleOpenDeleteDialog = (threshold: ITaxRateThreshold) => {
    setThresholdToDelete(threshold);
    setIsDeleteDialogOpen(true);
  };

  const handleCloseDeleteDialog = () => {
    setIsDeleteDialogOpen(false);
    setThresholdToDelete(null);
  };

  const onSubmit = async (data: TaxThresholdFormData) => {
    setIsSubmitting(true);
    const isEditing = !!editingThreshold;
    const successMessage = isEditing
      ? t('tax.thresholds.toast.updated', { defaultValue: 'Tax bracket updated successfully.' })
      : t('tax.thresholds.toast.created', { defaultValue: 'Tax bracket created successfully.' });
    const errorMessage = isEditing
      ? t('tax.thresholds.errors.update', { defaultValue: 'Failed to update tax bracket.' })
      : t('tax.thresholds.errors.create', { defaultValue: 'Failed to create tax bracket.' });

    try {
      const result = editingThreshold
        ? await updateTaxRateThreshold(editingThreshold.tax_rate_threshold_id, {
            min_amount: data.min_amount,
            max_amount: data.max_amount ?? undefined,
            rate: data.rate,
          })
        : await createTaxRateThreshold({
            tax_rate_id: taxRateId,
            min_amount: data.min_amount,
            max_amount: data.max_amount ?? undefined,
            rate: data.rate,
          });
      if (isReturnedActionError(result)) {
        handleError(result);
        return;
      }
      toast.success(successMessage);
      await fetchThresholds();
      handleCloseDialog();
    } catch (error: any) {
      handleError(error, errorMessage);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteThreshold = async () => {
    if (!thresholdToDelete) return;
    setIsSubmitting(true);

    try {
      const result = await deleteTaxRateThreshold(thresholdToDelete.tax_rate_threshold_id);
      if (isReturnedActionError(result)) {
        handleError(result);
        return;
      }
      toast.success(t('tax.thresholds.toast.deleted', { defaultValue: 'Tax bracket deleted successfully.' }));
      await fetchThresholds();
      handleCloseDeleteDialog();
    } catch (error: any) {
      handleError(error, t('tax.thresholds.errors.delete', { defaultValue: 'Failed to delete tax bracket.' }));
    } finally {
      setIsSubmitting(false);
    }
  };

  // Calculate progressive tax for preview amount
  const calculatePreview = useMemo(() => {
    const sortedThresholds = [...thresholds].sort((a, b) => a.min_amount - b.min_amount);
    let remainingAmount = previewAmount;
    let totalTax = 0;
    const breakdown: { min: number; max: number | null; rate: number; taxable: number; tax: number }[] = [];

    for (const threshold of sortedThresholds) {
      if (remainingAmount <= 0) break;

      const bracketMin = threshold.min_amount;
      const bracketMax = threshold.max_amount;
      const rate = threshold.rate;

      // Calculate how much of this bracket applies
      let taxableInBracket: number;
      if (bracketMax === null || bracketMax === undefined) {
        // Unlimited bracket
        taxableInBracket = remainingAmount;
      } else {
        const bracketSize = bracketMax - bracketMin;
        taxableInBracket = Math.min(remainingAmount, bracketSize);
      }

      const bracketTax = (taxableInBracket * rate) / 100;
      totalTax += bracketTax;
      remainingAmount -= taxableInBracket;

      breakdown.push({
        min: bracketMin,
        max: bracketMax ?? null,
        rate,
        taxable: taxableInBracket,
        tax: bracketTax,
      });
    }

    const effectiveRate = previewAmount > 0 ? (totalTax / previewAmount) * 100 : 0;

    return { totalTax, effectiveRate, breakdown };
  }, [thresholds, previewAmount]);

  const formatCurrency = (amount: number) => {
    return `${currencySymbol}${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  const columns: ColumnDefinition<ITaxRateThreshold>[] = [
    {
      title: t('tax.thresholds.table.minAmount', { defaultValue: 'Min amount' }),
      dataIndex: 'min_amount',
      render: (value: number) => formatCurrency(value),
    },
    {
      title: t('tax.thresholds.table.maxAmount', { defaultValue: 'Max amount' }),
      dataIndex: 'max_amount',
      keep: 2,
      render: (value: number | null | undefined) =>
        value ? formatCurrency(value) : t('tax.thresholds.noLimit', { defaultValue: 'No limit' }),
    },
    {
      title: t('common.columns.rate', { defaultValue: 'Rate' }),
      dataIndex: 'rate',
      keep: 1,
      render: (value: number) => `${value}%`,
    },
    {
      title: t('common.columns.actions', { defaultValue: 'Actions' }),
      dataIndex: 'actions',
      width: '80px',
      render: (_: any, threshold: ITaxRateThreshold) => {
        if (isReadOnly) return null;
        return (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                className="h-8 w-8 p-0"
                id={`tax-threshold-actions-menu-${threshold.tax_rate_threshold_id}`}
                onClick={(e: React.MouseEvent) => e.stopPropagation()}
                disabled={isSubmitting}
              >
                <span className="sr-only">{t('common.a11y.openMenu', { defaultValue: 'Open menu' })}</span>
                <MoreVertical className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                id={`edit-tax-threshold-${threshold.tax_rate_threshold_id}`}
                onClick={(e: React.MouseEvent) => {
                  e.stopPropagation();
                  handleOpenDialog(threshold);
                }}
                disabled={isSubmitting}
              >
                {t('tax.thresholds.actions.edit', { defaultValue: 'Edit' })}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                id={`delete-tax-threshold-${threshold.tax_rate_threshold_id}`}
                onClick={(e: React.MouseEvent) => {
                  e.stopPropagation();
                  handleOpenDeleteDialog(threshold);
                }}
                className="text-red-600 focus:text-red-600"
                disabled={isSubmitting}
              >
                {t('tax.thresholds.actions.delete', { defaultValue: 'Delete' })}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        );
      },
    },
  ];

  return (
    <div className="space-y-4" id="tax-threshold-editor">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h4 className="text-sm font-medium">
            {t('tax.thresholds.title', { defaultValue: 'Progressive tax brackets' })}
          </h4>
          <Tooltip content={t('tax.thresholds.tooltip', {
            defaultValue: 'Define progressive tax brackets where different rates apply to different portions of the amount. Each bracket applies only to the amount within its range.'
          })}>
            <Info className="h-4 w-4 text-muted-foreground cursor-help" />
          </Tooltip>
        </div>
        {!isReadOnly && (
          <Button
            size="sm"
            onClick={() => handleOpenDialog()}
            id="add-tax-threshold-button"
            disabled={isSubmitting}
          >
            <PlusCircle className="mr-2 h-4 w-4" />
            {t('tax.thresholds.actions.add', { defaultValue: 'Add bracket' })}
          </Button>
        )}
      </div>

      {bracketIssues.length > 0 && (
        <Alert variant="destructive" showIcon={false}>
          <AlertTriangle className="h-4 w-4 absolute left-4 top-4" />
          <AlertDescription>
            <p className="font-medium">
              {t('tax.thresholds.issuesTitle', { defaultValue: 'Bracket configuration issues:' })}
            </p>
            <ul className="list-disc list-inside mt-1">
              {bracketIssues.map((issue, index) => (
                <li key={index}>{issue}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {isLoading && (
        <div className="text-center p-4 text-muted-foreground">
          {t('tax.thresholds.loading', { defaultValue: 'Loading brackets...' })}
        </div>
      )}

      {!isLoading && thresholds.length === 0 && (
        <div className="text-center p-4 text-muted-foreground border border-dashed rounded-lg">
          {t('tax.thresholds.empty', {
            defaultValue: 'No tax brackets defined. Add brackets to use progressive taxation.'
          })}
        </div>
      )}

      {!isLoading && thresholds.length > 0 && (
        <>
          <DataTable
            id="tax-thresholds-table"
            columns={columns}
            data={thresholds}
            onRowClick={isReadOnly ? undefined : (row) => handleOpenDialog(row)}
            pagination={true}
            currentPage={currentPage}
            onPageChange={setCurrentPage}
            pageSize={pageSize}
            onItemsPerPageChange={handlePageSizeChange}
          />

          {/* Progressive Tax Calculation Preview */}
          <div className="bg-muted/50 rounded-lg p-4 mt-4">
            <div className="flex items-center justify-between mb-3">
              <h5 className="text-sm font-medium">
                {t('tax.thresholds.preview.title', { defaultValue: 'Calculation preview' })}
              </h5>
              <div className="flex items-center gap-2">
                <Label htmlFor="preview-amount" className="text-sm">
                  {t('tax.thresholds.preview.amount', { defaultValue: 'Amount:' })}
                </Label>
                <Input
                  id="preview-amount"
                  type="number"
                  className="w-32"
                  value={previewAmount}
                  onChange={(e) => setPreviewAmount(parseFloat(e.target.value) || 0)}
                />
              </div>
            </div>
            <div className="space-y-1 text-sm">
              {calculatePreview.breakdown.map((item, index) => (
                <div key={index} className="flex justify-between">
                  <span>
                    {formatCurrency(item.min)} - {item.max
                      ? formatCurrency(item.max)
                      : t('tax.thresholds.above', { defaultValue: 'above' })} @ {item.rate}%:
                  </span>
                  <span>
                    {t('tax.thresholds.preview.taxable', {
                      amount: formatCurrency(item.taxable),
                      tax: formatCurrency(item.tax),
                      defaultValue: '{{amount}} taxable = {{tax}}'
                    })}
                  </span>
                </div>
              ))}
              <div className="border-t pt-1 mt-1 flex justify-between font-medium">
                <span>{t('tax.thresholds.preview.totalTax', { defaultValue: 'Total tax:' })}</span>
                <span>
                  {formatCurrency(calculatePreview.totalTax)} (
                  {t('tax.thresholds.preview.effective', {
                    rate: calculatePreview.effectiveRate.toFixed(2),
                    defaultValue: 'Effective: {{rate}}%'
                  })}
                  )
                </span>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Add/Edit Dialog */}
      <GenericDialog
        isOpen={isDialogOpen}
        onClose={handleCloseDialog}
        title={
          editingThreshold
            ? t('tax.thresholds.dialog.editTitle', { defaultValue: 'Edit tax bracket' })
            : t('tax.thresholds.dialog.addTitle', { defaultValue: 'Add tax bracket' })
        }
        id="tax-threshold-dialog"
      >
        <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4 py-4" id="tax-threshold-form">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1">
              <Label htmlFor="tax-threshold-min-field">
                {t('tax.thresholds.fields.minAmount.label', { defaultValue: 'Min amount *' })}
              </Label>
              <Controller
                name="min_amount"
                control={form.control}
                render={({ field }) => (
                  <Input
                    id="tax-threshold-min-field"
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder={t('tax.thresholds.fields.minAmount.placeholder', {
                      defaultValue: 'e.g., 0'
                    })}
                    value={field.value}
                    onChange={(e) => field.onChange(parseFloat(e.target.value) || 0)}
                    disabled={isSubmitting}
                    aria-invalid={form.formState.errors.min_amount ? "true" : "false"}
                  />
                )}
              />
              {form.formState.errors.min_amount && (
                <p className="text-sm text-red-600" role="alert">
                  {form.formState.errors.min_amount?.message}
                </p>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="tax-threshold-max-field">
                {t('tax.thresholds.fields.maxAmount.label', {
                  defaultValue: 'Max amount (leave empty for no limit)'
                })}
              </Label>
              <Controller
                name="max_amount"
                control={form.control}
                render={({ field }) => (
                  <Input
                    id="tax-threshold-max-field"
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder={t('tax.thresholds.fields.maxAmount.placeholder', {
                      defaultValue: 'e.g., 10000 or empty'
                    })}
                    value={field.value ?? ''}
                    onChange={(e) => {
                      const value = e.target.value;
                      field.onChange(value === '' ? null : parseFloat(value));
                    }}
                    disabled={isSubmitting}
                    aria-invalid={form.formState.errors.max_amount ? "true" : "false"}
                  />
                )}
              />
              {form.formState.errors.max_amount && (
                <p className="text-sm text-red-600" role="alert">
                  {form.formState.errors.max_amount?.message}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="tax-threshold-rate-field">
              {t('tax.thresholds.fields.rate.label', { defaultValue: 'Rate (%) *' })}
            </Label>
            <Controller
              name="rate"
              control={form.control}
              render={({ field }) => (
                <Input
                  id="tax-threshold-rate-field"
                  type="number"
                  step="0.01"
                  min="0"
                  max="100"
                  placeholder={t('tax.thresholds.fields.rate.placeholder', {
                    defaultValue: 'e.g., 10'
                  })}
                  value={field.value}
                  onChange={(e) => field.onChange(parseFloat(e.target.value) || 0)}
                  disabled={isSubmitting}
                  aria-invalid={form.formState.errors.rate ? "true" : "false"}
                />
              )}
            />
            {form.formState.errors.rate && (
              <p className="text-sm text-red-600" role="alert">
                {form.formState.errors.rate?.message}
              </p>
            )}
          </div>

          <FormActions
            id="tax-threshold-dialog"
            cancelId="tax-threshold-dialog-cancel-button"
            saveId="tax-threshold-dialog-save-button"
            mode={editingThreshold ? 'edit' : 'create'}
            isSaving={isSubmitting}
            onCancel={handleCloseDialog}
            className="pt-4"
          />
        </form>
      </GenericDialog>

      {/* Delete Confirmation Dialog */}
      <GenericDialog
        isOpen={isDeleteDialogOpen}
        onClose={handleCloseDeleteDialog}
        title={t('tax.thresholds.dialog.deleteTitle', { defaultValue: 'Delete tax bracket' })}
        id="tax-threshold-delete-dialog"
      >
        <div className="py-4">
          <p className="text-sm text-muted-foreground">
            {t('tax.thresholds.delete.message', {
              range: `${formatCurrency(thresholdToDelete?.min_amount ?? 0)} - ${
                thresholdToDelete?.max_amount
                  ? formatCurrency(thresholdToDelete.max_amount)
                  : t('tax.thresholds.noLimit', { defaultValue: 'No limit' })
              }`,
              defaultValue: 'Are you sure you want to delete the bracket {{range}}? This action cannot be undone.'
            })}
          </p>
          {thresholds.length <= 1 && (
            <Alert variant="destructive" showIcon={false} className="mt-4">
              <AlertTriangle className="h-4 w-4 absolute left-4 top-4" />
              <AlertDescription>
                {t('tax.thresholds.delete.lastWarning', {
                  defaultValue: 'Warning: This is the last bracket. Deleting it will disable progressive taxation for this rate.'
                })}
              </AlertDescription>
            </Alert>
          )}
          <div className="flex justify-end space-x-2 pt-4">
            <Button type="button" variant="outline" onClick={handleCloseDeleteDialog} id="cancel-delete-tax-threshold-button">
              {t('tax.thresholds.actions.cancel', { defaultValue: 'Cancel' })}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleDeleteThreshold}
              disabled={isSubmitting}
              id="confirm-delete-tax-threshold-button"
            >
              {isSubmitting
                ? t('tax.thresholds.actions.deleting', { defaultValue: 'Deleting...' })
                : t('tax.thresholds.actions.delete', { defaultValue: 'Delete' })}
            </Button>
          </div>
        </div>
      </GenericDialog>
    </div>
  );
}

export default TaxThresholdEditor;
