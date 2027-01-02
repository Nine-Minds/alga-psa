'use client';

import React from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { BucketOverlayInput, TemplateWizardData } from '../TemplateWizard';
import { Badge } from '@alga-psa/ui/components/Badge';
import { getRecurringAuthoringPreview } from '../../recurringAuthoringPreview';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useFormatBillingFrequency } from '@alga-psa/billing/hooks/useBillingEnumOptions';
import { useTemplateMoney } from '../../useTemplateMoney';
import { draftToInput, minutesToHoursText } from '../../prepaidBlockConfigDraft';
import { describeRollover } from '../../prepaidBlockLabels';
import { DEFAULT_HOURLY_MINUTES } from '../../../../../constants/billing';

interface TemplateReviewContractStepProps {
  data: TemplateWizardData;
  updateData: (data: Partial<TemplateWizardData>) => void;
}

export function TemplateReviewContractStep({
  data,
}: TemplateReviewContractStepProps) {
  const { t } = useTranslation('msp/contracts');
  const formatBillingFrequency = useFormatBillingFrequency();

  const money = useTemplateMoney(data.currency_code);

  // The terms the template's hourly lines will carry: a blank field is the shared
  // default the server writes, an explicit 0 stays 0 ("none").
  const effectiveMinimumBillableTime = data.minimum_billable_time ?? DEFAULT_HOURLY_MINUTES;
  const effectiveRoundUpToNearest = data.round_up_to_nearest ?? DEFAULT_HOURLY_MINUTES;

  const recurringPreview = getRecurringAuthoringPreview({
    cadenceOwner: data.cadence_owner,
    billingTiming: data.billing_timing,
    billingFrequency: data.billing_frequency,
    enableProration: data.enable_proration,
  }, t);

  const formatBucketSummary = (
    overlay?: BucketOverlayInput | null,
    mode: 'hours' | 'usage' = 'hours',
    unitOfMeasure?: string
  ): string | null => {
    if (!overlay) return null;

    const segments: string[] = [];
    if (overlay.total_minutes != null) {
      if (mode === 'hours') {
        segments.push(
          t('templateReview.bucket.hoursIncluded', {
            value: (overlay.total_minutes / 60).toFixed(2),
            defaultValue: '{{value}} hours included',
          })
        );
      } else {
        segments.push(
          t('templateReview.bucket.unitsIncluded', {
            value: overlay.total_minutes,
            unit:
              unitOfMeasure ||
              t('templateReview.bucket.unitsFallback', {
                defaultValue: 'units',
              }),
            defaultValue: '{{value}} {{unit}} included',
          })
        );
      }
    }

    if (overlay.overage_rate != null) {
      const unitLabel =
        mode === 'hours'
          ? t('templateReview.bucket.hourSingular', { defaultValue: 'hour' })
          : unitOfMeasure ||
            t('templateReview.bucket.unitSingular', {
              defaultValue: 'unit',
            });
      segments.push(
        t('templateReview.bucket.overage', {
          amount: money(overlay.overage_rate),
          unit: unitLabel,
          defaultValue: 'Overage {{amount}}/{{unit}}',
        })
      );
    }

    if (overlay.allow_rollover) {
      segments.push(t('templateReview.bucket.rolloverEnabled', { defaultValue: 'Rollover enabled' }));
    }

    if (overlay.billing_period) {
      segments.push(
        t('templateReview.bucket.period', {
          period: overlay.billing_period,
          defaultValue: 'Period: {{period}}',
        })
      );
    }

    return segments.length > 0 ? segments.join(' • ') : null;
  };

  const fixedServices = data.fixed_services;
  const productServices = data.product_services;
  const hourlyServices = data.hourly_services;
  const usageServices = data.usage_services ?? [];
  const prepaidBlockLines = (data.prepaid_block_drafts ?? []).filter((line) =>
    line.services.some((service) => service.service_id),
  );
  const formattedBillingFrequency = (data.cadence_owner ?? 'client') === 'client'
    ? t('recurringPreview.cadenceOwner.client.label', { defaultValue: 'Client billing schedule' })
    : data.billing_frequency
      ? formatBillingFrequency(data.billing_frequency)
      : t('templateReview.fallback.none', { defaultValue: '—' });

  return (
    <div className="space-y-block">
      <h3 className="text-lg font-semibold">
        {t('templateReview.heading', { defaultValue: 'Review template' })}
      </h3>
      <p className="text-sm text-[rgb(var(--color-text-500))]">
        {t('templateReview.description', {
          defaultValue:
            "Confirm the template contents. Rates are stored in the template's base currency. Other currencies use the template's price sets, or you enter the amounts when you create a contract.",
        })}
      </p>

      <div className="max-h-[420px] overflow-y-auto pr-toolbar space-y-block">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {t('templateReview.sections.basics', { defaultValue: 'Template basics' })}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-head text-sm">
            <div className="flex items-center justify-between">
              <span className="text-[rgb(var(--color-text-500))]">
                {t('templateReview.fields.templateName', { defaultValue: 'Template name' })}
              </span>
              <span className="font-medium text-[rgb(var(--color-text-900))]">
                {data.contract_name || t('templateReview.fallback.none', { defaultValue: '—' })}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[rgb(var(--color-text-500))]">
                {t('templateReview.fields.billingFrequency', { defaultValue: 'Billing frequency' })}
              </span>
              <span className="font-medium text-[rgb(var(--color-text-900))]">{formattedBillingFrequency}</span>
            </div>
        <p className="text-xs text-[rgb(var(--color-text-400))]" data-automation-id="template-frequency-guidance">
          {t('templateBasics.help.billingFrequencyContractCadence', {
            defaultValue: "Applies when lines bill on the contract's own cadence.",
          })}
          {(data.cadence_owner ?? 'client') === 'client' ? ' ' + t('templateBasics.help.billingFrequencyFollowsClient', {
            defaultValue: "Lines that invoice on the client's billing schedule follow that client's billing cycle instead, or their billing profile's if it sets one; their rate is charged once per billing period.",
          }) : null}
        </p>

            <div className="flex items-center justify-between">
              <span className="text-[rgb(var(--color-text-500))]">
                {t('templateReview.fields.baseCurrency', { defaultValue: 'Base currency' })}
              </span>
              <span className="font-medium text-[rgb(var(--color-text-900))]">
                {data.currency_code || t('templateReview.fallback.none', { defaultValue: '—' })}
              </span>
            </div>
            <div>
              <span className="text-[rgb(var(--color-text-500))] block mb-fact">
                {t('templateReview.fields.internalNotes', { defaultValue: 'Internal notes' })}
              </span>
              <p className="text-[rgb(var(--color-text-900))]">
                {data.description?.trim()
                  ? data.description
                  : t('templateReview.fallback.noNotes', { defaultValue: 'No notes added.' })}
              </p>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-toolbar">
              {t('templateReview.sections.fixedFeeServices', { defaultValue: 'Fixed fee services' })}
              <Badge variant="outline">{fixedServices.length}</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-block text-sm">
            {fixedServices.length === 0 ? (
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('templateReview.empty.fixed', { defaultValue: 'No fixed fee services selected.' })}
              </p>
            ) : (
              <>
                <div className="text-xs text-[rgb(var(--color-text-500))] flex flex-wrap gap-block mb-head pb-line border-b border-[rgb(var(--color-border-200))]">
                  <span>
                    {t('templateReview.fixed.cadenceOwnerLabel', { defaultValue: 'Cadence owner:' })}{' '}
                    {data.cadence_owner === 'contract'
                      ? t('templateReview.fixed.cadenceOwner.contract', {
                          defaultValue: 'Contract anniversary',
                        })
                      : t('templateReview.fixed.cadenceOwner.client', {
                          defaultValue: 'Client billing schedule',
                        })}
                  </span>
                  <span>
                    {t('templateReview.fixed.billingTimingLabel', { defaultValue: 'Billing timing:' })}{' '}
                    {data.billing_timing === 'advance'
                      ? t('templateReview.fixed.billingTiming.advance', { defaultValue: 'Advance' })
                      : t('templateReview.fixed.billingTiming.arrears', { defaultValue: 'Arrears' })}
                  </span>
                  <span>
                    {t('templateReview.fixed.partialPeriodLabel', {
                      defaultValue: 'Partial-period adjustment:',
                    })}{' '}
                    {data.enable_proration
                      ? t('templateReview.common.enabled', { defaultValue: 'Enabled' })
                      : t('templateReview.common.disabled', { defaultValue: 'Disabled' })}
                  </span>
                </div>
                <div className="text-xs text-[rgb(var(--color-text-500))] space-y-fact">
                  <p>{recurringPreview.cadenceOwnerSummary}</p>
                  <p>{recurringPreview.firstInvoiceSummary}</p>
                  <p>{recurringPreview.partialPeriodSummary}</p>
                  <p className="font-medium">{recurringPreview.materializedPeriodsHeading}</p>
                  <p>{recurringPreview.materializedPeriodsSummary}</p>
                  <ul className="list-disc pl-indent space-y-fact">
                    {recurringPreview.materializedPeriods.map((period) => (
                      <li key={`${period.servicePeriodLabel}:${period.invoiceWindowLabel}`}>
                        <span>
                          <strong>{t('templateReview.fixed.serviceLabel', { defaultValue: 'Service:' })}</strong>{' '}
                          {period.servicePeriodLabel}
                        </span>
                        <span className="block">
                          <strong>
                            {t('templateReview.fixed.invoiceWindowLabel', { defaultValue: 'Invoice window:' })}
                          </strong>{' '}
                          {period.invoiceWindowLabel}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
                {fixedServices.map((service, index) => (
                  <div
                    key={`${service.service_id}-${index}`}
                    className="border border-[rgb(var(--color-border-200))] rounded-md p-tile bg-[rgb(var(--color-border-50))]"
                  >
                    <p className="font-medium text-[rgb(var(--color-text-900))]">
                      {service.service_name ||
                        t('templateReview.fallback.unnamedService', { defaultValue: 'Unnamed service' })}
                    </p>
                    <div className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                      {service.pricing_basis === 'unit'
                        ? t('templateReview.common.recurringQuantity', { defaultValue: 'Recurring quantity:' })
                        : t('templateReview.common.quantity', { defaultValue: 'Quantity:' })}{' '}
                      {service.quantity ?? (service.pricing_basis === 'unit' ? 0 : 1)}
                    </div>
                    {service.pricing_basis === 'unit' && (
                      <div className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                        {t('templateReview.fixed.unitRateLabel', { defaultValue: 'Unit rate:' })}{' '}
                        {service.unit_rate != null
                          ? money(service.unit_rate)
                          : t('templateReview.fixed.unitRateFromCatalog', {
                              defaultValue: "Catalog price in the client's currency",
                            })}
                      </div>
                    )}
                  </div>
                ))}
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-toolbar">
              {t('templateReview.sections.products', { defaultValue: 'Products' })}
              <Badge variant="outline">{productServices.length}</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-block text-sm">
            {productServices.length === 0 ? (
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('templateReview.empty.products', { defaultValue: 'No products selected.' })}
              </p>
            ) : (
              productServices.map((product, index) => (
                <div
                  key={`${product.service_id}-${index}`}
                  className="border border-[rgb(var(--color-border-200))] rounded-md p-tile bg-[rgb(var(--color-border-50))]"
                >
                  <p className="font-medium text-[rgb(var(--color-text-900))]">
                    {product.service_name ||
                      t('templateReview.fallback.unnamedProduct', { defaultValue: 'Unnamed product' })}
                  </p>
                  <div className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                    {t('templateReview.common.quantity', { defaultValue: 'Quantity:' })}{' '}
                    {product.quantity ?? 1}
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-toolbar">
              {t('templateReview.sections.hourlyServices', { defaultValue: 'Hourly services' })}
              <Badge variant="outline">{hourlyServices.length}</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-block text-sm">
            {hourlyServices.length === 0 ? (
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('templateReview.empty.hourly', { defaultValue: 'No hourly services selected.' })}
              </p>
            ) : (
              <>
                {/* Always shown: the template's hourly lines bill under these terms whether or not
                    the author typed anything, and an explicit 0 is "none", not "unset". */}
                <div className="text-xs text-[rgb(var(--color-text-500))] flex flex-wrap gap-block mb-head pb-line border-b border-[rgb(var(--color-border-200))]">
                  <span id="template-review-hourly-minimum">
                    {t('templateReview.hourly.minimumBillableTimeLabel', {
                      defaultValue: 'Minimum billable time:',
                    })}{' '}
                    {effectiveMinimumBillableTime === 0
                      ? t('templateReview.hourly.noMinimum', { defaultValue: 'No minimum' })
                      : t('templateReview.hourly.minutes', {
                          count: effectiveMinimumBillableTime,
                          defaultValue: '{{count}} minutes',
                        })}
                  </span>
                  <span id="template-review-hourly-rounding">
                    {t('templateReview.hourly.roundUpLabel', { defaultValue: 'Round up:' })}{' '}
                    {effectiveRoundUpToNearest === 0
                      ? t('templateReview.hourly.noRounding', { defaultValue: 'No rounding' })
                      : t('templateReview.hourly.minutes', {
                          count: effectiveRoundUpToNearest,
                          defaultValue: '{{count}} minutes',
                        })}
                  </span>
                </div>
                {hourlyServices.map((service, index) => (
                  <div
                    key={`${service.service_id}-${index}`}
                    className="border border-[rgb(var(--color-border-200))] rounded-md p-tile bg-[rgb(var(--color-border-50))]"
                  >
                    <p className="font-medium text-[rgb(var(--color-text-900))]">
                      {service.service_name ||
                        t('templateReview.fallback.unnamedService', { defaultValue: 'Unnamed service' })}
                    </p>
                    {formatBucketSummary(service.bucket_overlay, 'hours') && (
                      <div className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                        {t('templateReview.common.bucket', { defaultValue: 'Bucket:' })}{' '}
                        {formatBucketSummary(service.bucket_overlay, 'hours')}
                      </div>
                    )}
                  </div>
                ))}
              </>
            )}
          </CardContent>
        </Card>

        {prepaidBlockLines.length > 0 && (
          <Card id="template-review-prepaid-blocks">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-toolbar">
                {t('templateReview.sections.prepaidBlocks', { defaultValue: 'Prepaid block lines' })}
                <Badge variant="outline">{prepaidBlockLines.length}</Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-block text-sm">
              {prepaidBlockLines.map((line, index) => {
                const parsed = draftToInput(line.block);
                const config = 'input' in parsed ? parsed.input : null;
                const priceText = config?.block_price == null
                  ? t('templateReview.prepaid.catalogPrice', { defaultValue: 'the catalog price' })
                  : money(config.block_price);
                return (
                  <div
                    key={index}
                    id={`template-review-prepaid-block-${index}`}
                    className="border border-[rgb(var(--color-border-200))] rounded-md p-tile bg-[rgb(var(--color-border-50))]"
                  >
                    <p className="font-medium text-[rgb(var(--color-text-900))]">
                      {line.name?.trim() ||
                        t('wizardPrepaidBlock.lineNamePlaceholder', { defaultValue: 'Prepaid block' })}
                    </p>
                    <p className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                      {line.services
                        .filter((service) => service.service_id)
                        .map((service) => service.service_name || service.service_id)
                        .join(', ')}
                    </p>
                    {config && config.issue_mode === 'cadence' && (
                      <p id={`template-review-prepaid-block-${index}-summary`} className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                        {t('templateReview.prepaid.cadenceSummaryNeutral', {
                          hours: minutesToHoursText(config.block_minutes),
                          price: priceText,
                          defaultValue: "{{hours}} h every billing period for {{price}} (in the client's currency)",
                        })}
                        {`, ${describeRollover(t, config.rollover_periods ?? 0)}`}
                      </p>
                    )}
                    {config && config.issue_mode !== 'cadence' && (
                      <p className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                        {t('templateReview.prepaid.blockSummaryNeutral', {
                          hours: minutesToHoursText(config.block_minutes),
                          price: priceText,
                          defaultValue: "{{hours}} hours for {{price}} (in the client's currency)",
                        })}
                      </p>
                    )}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-toolbar">
              {t('templateReview.sections.usageBasedServices', { defaultValue: 'Usage-based services' })}
              <Badge variant="outline">{usageServices.length}</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-block text-sm">
            {usageServices.length === 0 ? (
              <p className="text-xs text-[rgb(var(--color-text-500))]">
                {t('templateReview.empty.usage', { defaultValue: 'No usage-based services selected.' })}
              </p>
            ) : (
              usageServices.map((service, index) => (
                <div
                  key={`${service.service_id}-${index}`}
                  className="border border-[rgb(var(--color-border-200))] rounded-md p-tile bg-[rgb(var(--color-border-50))]"
                >
                  <p className="font-medium text-[rgb(var(--color-text-900))]">
                    {service.service_name ||
                      t('templateReview.fallback.unnamedService', { defaultValue: 'Unnamed service' })}
                  </p>
                  {service.unit_of_measure && (
                    <div className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                      {t('templateReview.usage.unitLabel', { defaultValue: 'Unit:' })}{' '}
                      {service.unit_of_measure}
                    </div>
                  )}
                  {formatBucketSummary(service.bucket_overlay, 'usage', service.unit_of_measure) && (
                    <div className="text-xs text-[rgb(var(--color-text-500))] mt-fact">
                      {t('templateReview.common.bucket', { defaultValue: 'Bucket:' })}{' '}
                      {formatBucketSummary(service.bucket_overlay, 'usage', service.unit_of_measure)}
                    </div>
                  )}
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
