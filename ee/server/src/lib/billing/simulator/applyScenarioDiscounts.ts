import { Temporal } from '@js-temporal/polyfill';
import { formatCurrencyWithSymbol } from '@alga-psa/core/formatters';
import type { ScenarioDiscount } from '@alga-psa/types';
import type { ContractBillingCalculationResult } from '@alga-psa/billing/lib/billing/domain';
import {
  evaluateContractInvoiceAdjustments,
  type InvoiceAdjustmentCharge,
  type AutomaticDiscountPolicy,
} from '@alga-psa/shared/billingClients/contractInvoiceAdjustments';
import { resolveRecurringDiscountScope } from '@alga-psa/shared/billingClients/contractMonthlyValue';

/**
 * Settle the simulated recurring policies like persisted invoice discounts.
 * The domain's legacy candidate adapter discards scope; leave live engine
 * behavior unchanged and feed its priced charges to the settlement evaluator.
 */
export function applyScenarioDiscounts(
  calculation: ContractBillingCalculationResult,
  discounts: ScenarioDiscount[],
  tenant: string,
): ContractBillingCalculationResult {
  const assignmentId = 'scenario-assignment';
  const charges = new Map<string, InvoiceAdjustmentCharge>();
  for (const [index, charge] of calculation.sourceCharges.entries()) {
    const fixed = charge.type === 'fixed';
    const lineId = charge.client_contract_line_id;
    const itemId = fixed && lineId ? `fixed:${lineId}` : `charge:${index}`;
    const servicePeriods = (charge.recurringDetailPeriods?.length ? charge.recurringDetailPeriods : [charge])
      .flatMap((period) => period.servicePeriodStart && period.servicePeriodEnd ? [{
        start: period.servicePeriodStart.slice(0, 10),
        end: Temporal.PlainDate.from(period.servicePeriodEnd.slice(0, 10)).add({ days: 1 }).toString(),
      }] : []);
    const amount = Number(charge.total);
    const existing = charges.get(itemId);
    if (existing) {
      existing.net_amount += amount;
      (existing.period_allocations ??= []).push({ net_amount: amount, service_periods: servicePeriods });
      (existing.service_periods ??= []).push(...servicePeriods);
    } else {
      charges.set(itemId, {
        item_id: itemId, client_contract_id: assignmentId,
        contract_line_ids: lineId ? [lineId] : [],
        // Products keep their service; fixed allocations persist as one
        // serviceless parent per line, including unit-priced fixed services.
        service_id: fixed ? null : charge.serviceId,
        description: charge.serviceName, quantity: 1, unit_price: amount, net_amount: amount,
        service_periods: servicePeriods,
        ...(fixed && amount >= 0 ? { period_allocations: [{ net_amount: amount, service_periods: servicePeriods }] } : {}),
      });
    }
  }
  // Invoice preview admits policies using represented service coverage. In
  // arrears that coverage precedes the invoice window (and may end after the
  // discount does); the evaluator handles each explicit scope's overlap.
  const periods = [...charges.values()].flatMap((charge) => charge.service_periods ?? []);
  const coverageStart = periods.map((period) => period.start).sort()[0] ?? calculation.invoiceWindow.start;
  const coverageEnd = periods.map((period) => period.end).sort().at(-1) ?? calculation.invoiceWindow.endExclusive;
  const fallbackPeriods = periods.length ? periods : [{ start: coverageStart, end: coverageEnd }];
  for (const charge of charges.values()) {
    if (!charge.service_periods?.length) charge.service_periods = fallbackPeriods;
    for (const allocation of charge.period_allocations ?? []) {
      if (!allocation.service_periods.length) allocation.service_periods = fallbackPeriods;
    }
  }
  const policies = new Map<string, AutomaticDiscountPolicy>();
  for (const discount of discounts) {
    const id = discount.source_identity ?? discount.discount_id;
    if (policies.has(id)) continue;
    const effectivePeriod = {
      start: discount.start_date.slice(0, 10),
      end: discount.end_date?.slice(0, 10) ?? '9999-12-31',
    };
    // Legacy definitions retain invoice-wide coverage after admission;
    // explicit scopes additionally restrict individual charge periods.
    if (effectivePeriod.start >= coverageEnd || effectivePeriod.end <= coverageStart) continue;
    const eligibleLine = discount.contract_line_keys.find((key) =>
      [...charges.values()].some((charge) => charge.net_amount > 0 && charge.contract_line_ids?.includes(key)));
    if (discount.contract_line_keys.length && !eligibleLine) continue;
    policies.set(id, {
      discount_id: id, discount_name: discount.discount_name,
      discount_type: discount.discount_type, value: discount.value,
      scope: resolveRecurringDiscountScope(discount.scope),
      contract_line_id: eligibleLine ?? null,
      client_contract_id: discount.scope == null && discount.contract_line_keys.length ? null : assignmentId,
      applies_to_service_id: discount.scope === 'service' ? discount.scope_service_id : null,
      priority: discount.priority,
      effective_period: discount.scope == null ? null : effectivePeriod,
    });
  }
  const evaluated = evaluateContractInvoiceAdjustments({
    charges: [...charges.values()], automaticDiscounts: [...policies.values()],
  });
  const formatCents = (amount: number) => formatCurrencyWithSymbol(amount / 100, 'en-US', calculation.currencyCode);
  const explanations = evaluated.discounts.map((discount) => ({
    chargeKey: `discount:${discount.discount_id}`,
    serviceName: discount.discount_name,
    chargeType: 'discount',
    inputs: [{ label: 'Type', value: discount.discount_type === 'percentage' ? `${discount.value}%` : 'Fixed' }],
    steps: [discount.discount_type === 'percentage'
      ? `${formatCents(discount.base_amount)} × ${discount.value}% = −${formatCents(discount.amount)}`
      : `Fixed discount = −${formatCents(discount.amount)}`],
    markers: [],
  }));
  const calculatedDiscounts = evaluated.discounts.map((discount) => ({
    lineKey: `discount:${discount.discount_id}`, obligationId: `discount:${discount.discount_id}`,
    description: discount.discount_name, amount: discount.amount,
    discountType: discount.discount_type,
    value: discount.discount_type === 'percentage' ? discount.value / 100 : discount.value, tenant,
  }));
  return {
    ...calculation,
    discounts: calculatedDiscounts,
    lines: [...calculation.lines, ...calculatedDiscounts.map((discount, index) => ({
      lineKey: discount.lineKey, obligationId: discount.obligationId,
      chargeFamily: 'discount' as const, description: discount.description,
      quantity: 1, unitRate: -discount.amount, netAmount: -discount.amount,
      taxAmount: 0, grossAmount: -discount.amount, currencyCode: calculation.currencyCode,
      explanation: explanations[index], markers: [],
    }))],
    subtotal: calculation.subtotal - evaluated.automaticDiscountAmount,
    total: calculation.total - evaluated.automaticDiscountAmount,
  };
}
