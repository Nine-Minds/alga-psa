/**
 * Synthetic tax. The arithmetic (discount spread, exemption, jurisdiction
 * details, override) follows Avalara's worked examples; the rates come from
 * the emulator's own table and mean nothing outside it.
 */
export interface Jurisdiction {
  jurisType: string;
  jurisCode: string;
  jurisName: string;
  rate: number;
}

export interface TaxRules {
  country: string;
  region: string;
  /** Empty where the company does not collect. */
  jurisdictions: Jurisdiction[];
  nontaxableTaxCodes: string[];
}

export interface LineInput {
  number: string;
  amount: number;
  quantity: number;
  taxCode: string;
  itemCode: string;
  description: string;
  ref1: string;
  ref2: string;
  entityUseCode: string;
  discounted: boolean;
  exempt: boolean;
  rules: TaxRules;
}

export interface TaxDetail extends Jurisdiction {
  country: string;
  region: string;
  taxName: string;
  taxType: string;
  taxableAmount: number;
  exemptAmount: number;
  tax: number;
  taxCalculated: number;
}

export interface CalculatedLine {
  lineNumber: string;
  lineAmount: number;
  quantity: number;
  discountAmount: number;
  exemptAmount: number;
  taxableAmount: number;
  tax: number;
  taxCalculated: number;
  isItemTaxable: boolean;
  taxCode: string;
  itemCode: string;
  description: string;
  entityUseCode: string;
  ref1: string;
  ref2: string;
  details: TaxDetail[];
}

const toCents = (amount: number) => Math.sign(amount) * Math.round(Math.abs(amount) * 100 + 1e-7);
const fromCents = (cents: number) => (cents === 0 ? 0 : cents / 100);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** Split `total` cents by weight; the last weighted share takes the remainder. */
export function spread(total: number, weights: number[]): number[] {
  const whole = sum(weights);
  if (whole === 0) return weights.map(() => 0);
  const last = weights.reduce((found, weight, index) => (weight !== 0 ? index : found), 0);
  let left = total;
  return weights.map((weight, index) => {
    if (index === last) return left;
    if (index > last) return 0;
    const share = Math.round((total * weight) / whole);
    left -= share;
    return share;
  });
}

export function calculate(inputs: LineInput[], discount: number, taxAmount: number | null) {
  const discounts = spread(toCents(discount), inputs.map((line) => (line.discounted ? toCents(line.amount) : 0)));
  const work = inputs.map((line, index) => {
    const net = toCents(line.amount) - discounts[index];
    const { jurisdictions, nontaxableTaxCodes } = line.rules;
    const itemTaxable = !nontaxableTaxCodes.includes(line.taxCode);
    const taxable = itemTaxable && !line.exempt && jurisdictions.length > 0 ? net : 0;
    // Each jurisdiction is rounded to the cent on its own.
    const taxes = jurisdictions.map((entry) => toCents((taxable * entry.rate) / 100));
    return { line, net, itemTaxable, taxable, taxes, calculated: sum(taxes) };
  });

  let overrides: number[] | null = null;
  if (taxAmount !== null) {
    const base = work.map((entry) => (entry.calculated !== 0 ? entry.calculated : 0));
    overrides = spread(toCents(taxAmount), base.some(Boolean) ? base : work.map((entry) => entry.net));
  }

  const lines = work.map(({ line, net, itemTaxable, taxable, taxes, calculated }, index): CalculatedLine => {
    const tax = overrides ? overrides[index] : calculated;
    const detailTax = overrides ? spread(tax, taxes.some(Boolean) ? taxes : taxes.map(() => 1)) : taxes;
    return {
      lineNumber: line.number, lineAmount: line.amount, quantity: line.quantity, discountAmount: fromCents(discounts[index]),
      exemptAmount: fromCents(net - taxable), taxableAmount: fromCents(taxable), tax: fromCents(tax), taxCalculated: fromCents(calculated),
      isItemTaxable: itemTaxable, taxCode: line.taxCode, itemCode: line.itemCode, description: line.description,
      entityUseCode: line.entityUseCode, ref1: line.ref1, ref2: line.ref2,
      details: line.rules.jurisdictions.map((entry, position) => ({
        ...entry, country: line.rules.country, region: line.rules.region, taxName: `${line.rules.region} ${entry.jurisType.toUpperCase()} TAX`, taxType: 'Sales',
        taxableAmount: fromCents(taxable), exemptAmount: fromCents(net - taxable), tax: fromCents(detailTax[position]), taxCalculated: fromCents(taxes[position]),
      })),
    };
  });
  const total = (pick: (line: CalculatedLine) => number) => fromCents(sum(lines.map((line) => toCents(pick(line)))));
  return {
    lines,
    totalAmount: fromCents(sum(work.map((entry) => entry.net))),
    totalExempt: total((line) => line.exemptAmount),
    totalDiscount: total((line) => line.discountAmount),
    totalTax: total((line) => line.tax),
    totalTaxable: total((line) => line.taxableAmount),
    totalTaxCalculated: total((line) => line.taxCalculated),
  };
}
