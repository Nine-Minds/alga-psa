import type { ContractWizardFixedLine } from '@alga-psa/types';
import { resolveEffectiveBillingTiming } from '@shared/billingClients/contractLineTimingRule';
import type { ContractWizardData } from '../ContractWizard';
import { meaningfulFixedLines } from '../../../../lib/contractWizardFixedLines';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** A wizard line whose first invoice falls on a date the wizard can state. */
export interface FirstInvoiceLine {
  key: string;
  name: string;
  cadenceOwner: 'client' | 'contract';
  billingTiming: 'arrears' | 'advance';
  billingFrequency: string;
}

/** Lines sharing cadence owner, timing and frequency first invoice on the same date, so they share one sentence. */
export interface FirstInvoiceGroup {
  key: string;
  names: string[];
  cadenceOwner: 'client' | 'contract';
  billingTiming: 'arrears' | 'advance';
  billingFrequency: string;
}

/** The heading a fixed line carries on the review step (its own name, else a numbered fallback). */
export function fixedLineDisplayName(
  line: ContractWizardFixedLine,
  index: number,
  lineCount: number,
  t: Translate,
): string {
  return (
    line.contract_line_name?.trim() ||
    (lineCount > 1
      ? t('wizardReview.sections.fixedFeeServicesNumbered', {
          defaultValue: 'Fixed Fee Services ({{number}})',
          number: index + 1,
        })
      : t('wizardReview.sections.fixedFeeServices', { defaultValue: 'Fixed Fee Services' }))
  );
}

/**
 * Every line that invoices on a recurring schedule: each fixed line and the
 * products line. Hourly and usage lines invoice from recorded work, so they have
 * no first-invoice date to state. Timing is resolved through the shared rule so
 * the notice matches what creation stores.
 */
export function firstInvoiceLines(data: ContractWizardData, t: Translate): FirstInvoiceLine[] {
  const fixedLines = meaningfulFixedLines(data.fixed_lines);
  const lines: FirstInvoiceLine[] = fixedLines.map((line, index) => ({
    key: line.line_key,
    name: fixedLineDisplayName(line, index, fixedLines.length, t),
    cadenceOwner: line.cadence_owner ?? data.cadence_owner ?? 'client',
    billingTiming: resolveEffectiveBillingTiming('Fixed', line.billing_timing ?? data.billing_timing),
    billingFrequency: line.billing_frequency ?? data.billing_frequency,
  }));

  // Resumed quote drafts can contain products on different schedules. Keep
  // each product's schedule until grouping, just as we do for fixed lines.
  for (const [index, product] of data.product_services.entries()) {
    lines.push({
      key: `products-${index}`,
      name: product.service_name || t('wizardReview.sections.products', { defaultValue: 'Products' }),
      cadenceOwner: product.cadence_owner ?? data.cadence_owner ?? 'client',
      billingTiming: resolveEffectiveBillingTiming('Product', data.product_billing_timing ?? data.billing_timing),
      billingFrequency: product.billing_frequency ?? data.billing_frequency,
    });
  }

  return lines;
}

/** True when the contract has at least one line with a first-invoice date to state. */
export function hasFirstInvoiceLines(data: ContractWizardData): boolean {
  return meaningfulFixedLines(data.fixed_lines).length > 0 || data.product_services.length > 0;
}

/** Groups lines by cadence owner, timing and frequency, keeping first-seen order. */
export function groupFirstInvoiceLines(lines: readonly FirstInvoiceLine[]): FirstInvoiceGroup[] {
  const groups = new Map<string, FirstInvoiceGroup>();
  for (const line of lines) {
    const key = `${line.cadenceOwner}|${line.billingTiming}|${line.billingFrequency}`;
    const group = groups.get(key);
    if (group) {
      group.names.push(line.name);
    } else {
      groups.set(key, {
        key,
        names: [line.name],
        cadenceOwner: line.cadenceOwner,
        billingTiming: line.billingTiming,
        billingFrequency: line.billingFrequency,
      });
    }
  }
  return [...groups.values()];
}
