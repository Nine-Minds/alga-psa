import { currencyFractionDigits, isSupportedCurrency } from '@alga-psa/core/formatters';

export type AdjustmentMode = 'refund' | 'account_credit' | 'split' | 'refund_and_request_repayment';

interface AdjustmentAmounts {
  currency: string;
  mode: AdjustmentMode;
  gross: number;
  cash: number;
  futureCredit: number;
  priceReduction: number;
}

interface SourceAmounts {
  /** Exact decimal text at invoice quantity precision (up to six decimal places). */
  quantity: string;
  /** Positive discount magnitude. Revenue is already discounted and excludes tax. */
  discount: number;
  revenue: number;
  gross: number;
  taxes: readonly { taxId: string; amount: number }[];
}

export interface AdjustmentSourceLine extends SourceAmounts {
  lineId: string;
  currency: string;
  pricing: 'inclusive' | 'exclusive';
  /** Taxable lines include each original component, including zero-valued components. */
  taxTreatment: 'taxable' | 'exempt' | 'unknown';
  taxes: readonly { taxId: string; amount: number; rate?: string }[];
  serviceId?: string;
  revenueAccountId?: string;
  dimensions?: Readonly<Record<string, string>>;
}

/** Pass previously applied price-correction lines here, regardless of their fulfillment leg. */
export interface PriorAdjustmentLine extends SourceAmounts {
  lineId: string;
  currency: string;
}

export type AdjustmentLineSelection =
  | { lineId: string; kind: 'whole' }
  | { lineId: string; kind: 'quantity'; quantity: string }
  | { lineId: string; kind: 'gross'; gross: number };

export interface CustomAdjustmentMapping {
  adjustmentItemId?: string;
  /** One mapping per contributing source line. Tax codes refer to the configured adjustment item. */
  lines: readonly {
    lineId: string;
    revenueAccountId?: string;
    taxTreatment?: 'original' | 'exempt';
    taxes?: readonly { taxId: string; taxCode: string }[];
  }[];
}

type AdjustmentSelection =
  | { kind: 'lines'; lines: readonly AdjustmentLineSelection[] }
  | { kind: 'custom'; mapping?: CustomAdjustmentMapping };

export type InvoiceAdjustmentInput = AdjustmentAmounts & {
  /** Must match the supported currency's minor-unit exponent. */
  fractionDigits: number;
} & (
  | { mode: 'refund_and_request_repayment' }
  | {
      mode: Exclude<AdjustmentMode, 'refund_and_request_repayment'>;
      /** For custom adjustments, supply the eligible source lines. */
      lines: readonly AdjustmentSourceLine[];
      priorCorrections?: readonly PriorAdjustmentLine[];
      selection: AdjustmentSelection;
    }
);

interface LegAmounts {
  gross: number;
  revenue: number;
  discount: number;
}

export interface AllocatedAdjustmentLine extends PriorAdjustmentLine {
  source: AdjustmentSourceLine;
  cash: LegAmounts;
  futureCredit: LegAmounts;
  taxes: readonly {
    taxId: string;
    amount: number;
    cash: number;
    futureCredit: number;
    taxCode?: string;
  }[];
  mapping?: { adjustmentItemId: string; revenueAccountId: string };
}

export interface ResolutionIssue {
  code: 'missing_adjustment_item' | 'missing_line_mapping' | 'ambiguous_line_mapping'
    | 'missing_revenue_account' | 'unresolved_tax_treatment';
  lineId?: string;
  sourceTaxIds?: readonly string[];
}

type InvalidCode = 'currency' | 'precision' | 'amount' | 'mode' | 'totals'
  | 'snapshot' | 'prior_correction' | 'selection';

export type InvoiceAdjustmentResult =
  | { kind: 'allocated'; amounts: AdjustmentAmounts; lines: readonly AllocatedAdjustmentLine[] }
  | { kind: 'invalid'; code: InvalidCode; field: string; message: string; lineId?: string }
  | { kind: 'needs_resolution'; issues: readonly ResolutionIssue[] };

class InvalidAdjustment extends Error {
  constructor(
    readonly code: InvalidCode,
    readonly field: string,
    message: string,
    readonly lineId?: string,
  ) {
    super(message);
  }
}

function requireValid(
  condition: boolean, code: InvalidCode, field: string, message: string, lineId?: string,
): asserts condition {
  if (!condition) throw new InvalidAdjustment(code, field, message, lineId);
}

function minorUnits(value: number, field: string, minimum = 0, lineId?: string): bigint {
  requireValid(Number.isSafeInteger(value) && value >= minimum, 'amount', field,
    `Supply a safe integer in minor units of at least ${minimum}.`, lineId);
  return BigInt(value);
}

function validateAmounts(input: InvoiceAdjustmentInput): AdjustmentAmounts {
  const { mode, currency, gross, cash, futureCredit, priceReduction } = input;
  requireValid(isSupportedCurrency(currency), 'currency', 'currency', 'Supply a supported currency code.');
  requireValid(input.fractionDigits === currencyFractionDigits(currency, 'en'), 'precision', 'fractionDigits',
    'Use the currency’s supported number of fraction digits.');
  const grossMinor = minorUnits(gross, 'gross', 1);
  const cashMinor = minorUnits(cash, 'cash');
  const creditMinor = minorUnits(futureCredit, 'futureCredit');
  minorUnits(priceReduction, 'priceReduction');
  requireValid(cashMinor + creditMinor === grossMinor, 'totals', 'gross',
    'Cash plus future credit must equal gross.');
  switch (mode) {
    case 'refund':
    case 'refund_and_request_repayment':
      requireValid(cash === gross, 'mode', 'cash', 'Refunds require the entire gross in cash.');
      break;
    case 'account_credit':
      requireValid(futureCredit === gross, 'mode', 'futureCredit', 'Account credit requires the entire gross in future credit.');
      break;
    case 'split':
      requireValid(cash > 0 && futureCredit > 0, 'mode', 'cash', 'A split requires positive cash and future credit.');
      break;
    default:
      throw new InvalidAdjustment('mode', 'mode', 'Select a supported adjustment mode.');
  }
  requireValid(priceReduction === (mode === 'refund_and_request_repayment' ? 0 : gross),
    'mode', 'priceReduction', 'Set price reduction to zero for repayment and to gross for price adjustments.');
  return { mode, currency, gross, cash, futureCredit, priceReduction };
}

const QUANTITY_DIGITS = 6;
const QUANTITY_UNIT = 10n ** BigInt(QUANTITY_DIGITS);

function quantityUnits(value: string, code: InvalidCode, lineId: string): bigint {
  const match = typeof value === 'string' ? /^(\d+)(?:\.(\d{1,6}))?$/.exec(value) : null;
  requireValid(match !== null && match[0] === value, code, 'quantity',
    'Supply a nonnegative decimal quantity with up to six fraction digits.', lineId);
  const [, whole, fraction = ''] = match;
  return BigInt(whole) * QUANTITY_UNIT + BigInt(fraction.padEnd(QUANTITY_DIGITS, '0'));
}

function quantityText(units: bigint): string {
  const fraction = (units % QUANTITY_UNIT).toString().padStart(QUANTITY_DIGITS, '0').replace(/0+$/, '');
  return fraction ? `${units / QUANTITY_UNIT}.${fraction}` : (units / QUANTITY_UNIT).toString();
}

/** Split quantities follow the retained share of original gross, at invoice precision. */
export function retainedCorrectionQuantity(line: PriorAdjustmentLine, gross: number, discount: number): string {
  const units = quantityUnits(line.quantity, 'prior_correction', line.lineId);
  const original = BigInt(line.gross || line.discount);
  if (original === 0n) return line.quantity;
  return quantityText(units * BigInt(line.gross ? gross : discount) / original);
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface Fraction {
  numerator: bigint;
  denominator: bigint;
}

function sum(values: readonly bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

function addFractions(a: Fraction, b: Fraction): Fraction {
  const divisor = gcd(a.denominator, b.denominator);
  return {
    numerator: a.numerator * (b.denominator / divisor) + b.numerator * (a.denominator / divisor),
    denominator: a.denominator * (b.denominator / divisor),
  };
}

function compareRemainders(a: Fraction, b: Fraction): number {
  const difference = b.numerator * a.denominator - a.numerator * b.denominator;
  return difference > 0n ? 1 : difference < 0n ? -1 : 0;
}

/**
 * With no explicit target, round the exact sum half up. All explicit targets
 * are a floor or ceiling of that sum. Input order breaks equal remainders.
 */
function roundShares(shares: readonly Fraction[], target?: bigint): bigint[] {
  const floors = shares.map(({ numerator, denominator }) => numerator / denominator);
  const remainders = shares.map(({ numerator, denominator }, index) => ({
    index, numerator: numerator % denominator, denominator,
  })).filter(({ numerator }) => numerator > 0n);

  let leftover: bigint;
  if (target === undefined) {
    const { numerator, denominator } = remainders.reduce(addFractions, { numerator: 0n, denominator: 1n });
    leftover = (2n * numerator + denominator) / (2n * denominator);
  } else {
    leftover = target - sum(floors);
  }
  if (leftover < 0n || leftover > BigInt(remainders.length)) {
    throw new Error('Rounding target is outside the sum of share floors and ceilings.');
  }

  remainders.sort((a, b) => compareRemainders(a, b) || a.index - b.index);
  for (const { index } of remainders.slice(0, Number(leftover))) floors[index] += 1n;
  return floors;
}

function prorate(amount: bigint, numerator: bigint, denominator: bigint): Fraction {
  return { numerator: amount * numerator, denominator };
}

interface RemainingLine {
  source: AdjustmentSourceLine;
  quantity: bigint;
  gross: bigint;
  discount: bigint;
  /** Revenue first, followed by tax components in taxId order. */
  components: bigint[];
}

function readLineAmounts(
  line: PriorAdjustmentLine, currency: string, code: 'snapshot' | 'prior_correction',
): RemainingLineAmounts {
  const { lineId } = line;
  requireValid(Boolean(lineId), code, 'lineId', 'Provide a stable source line identity.');
  requireValid(line.currency === currency, 'currency', 'currency', 'Source and correction currencies must match.', lineId);
  const quantity = quantityUnits(line.quantity, code, lineId);
  const discount = minorUnits(line.discount, 'discount', 0, lineId);
  const gross = minorUnits(line.gross, 'gross', 0, lineId);
  const revenue = minorUnits(line.revenue, 'revenue', 0, lineId);
  const taxes = new Map<string, bigint>();
  for (const { taxId, amount } of line.taxes) {
    requireValid(Boolean(taxId) && !taxes.has(taxId), code, 'taxes', 'Provide unique original tax identities.', lineId);
    taxes.set(taxId, minorUnits(amount, 'taxes.amount', 0, lineId));
  }
  requireValid(revenue + sum([...taxes.values()]) === gross, code, 'gross',
    'Discounted revenue plus original tax components must equal gross.', lineId);
  return { quantity, gross, discount, revenue, taxes };
}

interface RemainingLineAmounts {
  quantity: bigint;
  gross: bigint;
  discount: bigint;
  revenue: bigint;
  taxes: Map<string, bigint>;
}

function readRemainingLines(
  lines: readonly AdjustmentSourceLine[], priorCorrections: readonly PriorAdjustmentLine[], currency: string,
): Map<string, RemainingLine> {
  const remaining = new Map<string, RemainingLine>();
  for (const line of [...lines].sort((a, b) => compareId(a.lineId, b.lineId))) {
    const { lineId } = line;
    requireValid(!remaining.has(lineId), 'snapshot', 'lineId', 'Provide each original line once.', lineId);
    const { quantity, discount, gross, revenue, taxes } = readLineAmounts(line, currency, 'snapshot');
    requireValid(quantity > 0n, 'snapshot', 'quantity', 'Provide a positive original quantity.', lineId);
    requireValid(line.pricing === 'inclusive' || line.pricing === 'exclusive', 'snapshot', 'pricing',
      'Specify inclusive or exclusive original pricing.', lineId);
    requireValid(
      (line.taxTreatment === 'exempt' && taxes.size === 0)
        || line.taxTreatment === 'taxable' || line.taxTreatment === 'unknown',
      'snapshot', 'taxTreatment', 'Supply a consistent original tax treatment.', lineId,
    );
    const source = { ...line, quantity: quantityText(quantity),
      taxes: [...line.taxes].sort((a, b) => compareId(a.taxId, b.taxId)) };
    const components = [revenue, ...source.taxes.map(tax => BigInt(tax.amount))];
    remaining.set(lineId, { source, quantity, discount, gross, components });
  }

  for (const prior of priorCorrections) {
    const { lineId } = prior;
    const line = remaining.get(lineId);
    requireValid(line !== undefined, 'prior_correction', 'lineId', 'Supply the original line for each prior correction.', lineId);
    const totals = readLineAmounts(prior, currency, 'prior_correction');
    const taxIds = new Set(line.source.taxes.map(tax => tax.taxId));
    requireValid([...totals.taxes.keys()].every(taxId => taxIds.has(taxId)), 'prior_correction', 'taxes',
      'Prior corrections must reference original tax identities.', lineId);
    line.quantity -= totals.quantity;
    line.gross -= totals.gross;
    line.discount -= totals.discount;
    line.components[0] -= totals.revenue;
    line.source.taxes.forEach(({ taxId }, index) => {
      line.components[index + 1] -= totals.taxes.get(taxId) ?? 0n;
    });
  }
  for (const [lineId, line] of remaining) {
    requireValid(line.quantity >= 0n && line.discount >= 0n && line.components.every(value => value >= 0n),
      'prior_correction', 'priorCorrections', 'Prior corrections exceed the original quantity or monetary components.', lineId);
    requireValid(line.quantity > 0n || (line.gross === 0n && line.discount === 0n),
      'prior_correction', 'quantity', 'A fully corrected quantity must exhaust its monetary components.', lineId);
    requireValid(line.source.gross === 0 || line.gross > 0n || line.discount === 0n,
      'prior_correction', 'discount', 'A fully corrected gross must exhaust its associated discount.', lineId);
  }
  return remaining;
}

interface LineShare {
  line: RemainingLine;
  quantity: bigint;
  fraction: Fraction;
  gross: bigint;
}

/** Read the same residuals that the allocator enforces for a new selection. */
export function getInvoiceAdjustmentLineLimits(
  lines: readonly AdjustmentSourceLine[], priorCorrections: readonly PriorAdjustmentLine[], currency: string,
) {
  try {
    return {
      kind: 'limits' as const,
      lines: [...readRemainingLines(lines, priorCorrections, currency)].map(([lineId, line]) => ({
        lineId,
        quantity: quantityText(line.quantity),
        gross: Number(line.gross),
        discount: Number(line.discount),
        revenue: Number(line.components[0]),
        taxes: line.source.taxes.map(({ taxId }, index) => ({ taxId, amount: Number(line.components[index + 1]) })),
      })),
    };
  } catch (error) {
    if (!(error instanceof InvalidAdjustment)) throw error;
    return { kind: 'invalid' as const, code: error.code, field: error.field, message: error.message, lineId: error.lineId };
  }
}

/** Use the same aggregate rounding for the editor and final allocation. */
export function deriveSelectedLineGross(
  lines: readonly AdjustmentSourceLine[], prior: readonly PriorAdjustmentLine[],
  currency: string, selection: readonly AdjustmentLineSelection[],
): number | null {
  try {
    const shares = selectLines(selection, readRemainingLines(lines, prior, currency));
    const amount = Number(sum(shares.map(share => share.gross)));
    return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
  } catch (error) {
    if (!(error instanceof InvalidAdjustment)) throw error;
    return null;
  }
}

function selectLines(
  selections: readonly AdjustmentLineSelection[], remaining: Map<string, RemainingLine>,
): LineShare[] {
  const seen = new Set<string>();
  const selected = [...selections].sort((a, b) => compareId(a.lineId, b.lineId)).map(selection => {
    const { lineId } = selection;
    const line = remaining.get(lineId);
    requireValid(line !== undefined && line.quantity > 0n && !seen.has(lineId), 'selection', 'lineId',
      'Select each available original line at most once.', lineId);
    requireValid(hasOriginalTaxTreatment(line.source), 'snapshot', 'taxTreatment',
      'Provide the original exemption or taxable components for the selected line.', lineId);
    seen.add(lineId);
    switch (selection.kind) {
      case 'whole':
        return { line, quantity: line.quantity, fraction: prorate(1n, 1n, 1n) };
      case 'quantity': {
        const quantity = quantityUnits(selection.quantity, 'selection', lineId);
        requireValid(quantity > 0n && quantity <= line.quantity, 'selection', 'quantity',
          'Select a positive quantity within the original remaining quantity.', lineId);
        return { line, quantity, fraction: prorate(1n, quantity, line.quantity) };
      }
      case 'gross':
        return selectLineGross(line, minorUnits(selection.gross, 'selection.gross', 1, lineId));
      default:
        throw new InvalidAdjustment('selection', 'kind', 'Select whole line, quantity or gross.', lineId);
    }
  });
  const shares = roundShares(selected.map(({ line, fraction }) =>
    prorate(line.gross, fraction.numerator, fraction.denominator)));
  return selected.map((share, index) => ({ ...share, gross: shares[index] }));
}

function selectLineGross(line: RemainingLine, gross: bigint): LineShare {
  requireValid(gross <= line.gross, 'selection', 'selection.gross',
    'Select a gross amount within the remaining source line gross.', line.source.lineId);
  return {
    line, gross, fraction: prorate(1n, gross, line.gross),
    quantity: gross === line.gross ? line.quantity : 0n,
  };
}

function selectCustomLines(remaining: Map<string, RemainingLine>, gross: bigint): LineShare[] {
  const eligible = [...remaining.values()].filter(line => line.gross > 0n);
  const available = sum(eligible.map(line => line.gross));
  requireValid(gross <= available, 'selection', 'gross', 'Custom gross exceeds the eligible remaining original gross.');
  const shares = roundShares(eligible.map(line => prorate(line.gross, gross, available)), gross);
  return eligible.flatMap((line, index) => shares[index] > 0n ? [selectLineGross(line, shares[index])] : []);
}

type LineMapping = CustomAdjustmentMapping['lines'][number];

interface ResolvedLineMapping {
  revenueAccountId: string;
  taxCodes: ReadonlyMap<string, string>;
}

function hasOriginalTaxTreatment(source: AdjustmentSourceLine): boolean {
  return source.taxTreatment === 'exempt' || (source.taxTreatment === 'taxable' && source.taxes.length > 0);
}

function resolveMappings(shares: readonly LineShare[], mapping?: CustomAdjustmentMapping) {
  const issues: ResolutionIssue[] = [];
  const candidates = new Map<string, LineMapping[]>();
  const byLine = new Map<string, ResolvedLineMapping>();
  if (!mapping?.adjustmentItemId?.trim()) issues.push({ code: 'missing_adjustment_item' });
  for (const entry of mapping?.lines ?? []) {
    const entries = candidates.get(entry.lineId) ?? [];
    entries.push(entry);
    candidates.set(entry.lineId, entries);
  }
  for (const { line: { source } } of shares) {
    const { lineId } = source;
    const sourceTaxIds = source.taxes.map(tax => tax.taxId);
    const entries = candidates.get(lineId) ?? [];
    const knownTaxTreatment = hasOriginalTaxTreatment(source);
    if (!knownTaxTreatment) {
      issues.push({ code: 'unresolved_tax_treatment', lineId, sourceTaxIds });
    }
    if (entries.length !== 1) {
      issues.push({ code: entries.length ? 'ambiguous_line_mapping' : 'missing_line_mapping', lineId });
      continue;
    }
    const [entry] = entries;
    if (!entry.revenueAccountId?.trim()) issues.push({ code: 'missing_revenue_account', lineId });
    const taxMappings = entry.taxes ?? [];
    const taxCodes = new Map(taxMappings.filter(tax => tax.taxCode?.trim()).map(tax => [tax.taxId, tax.taxCode]));
    const expectedTreatment = source.taxTreatment === 'exempt' ? 'exempt' : 'original';
    if (knownTaxTreatment && (entry.taxTreatment !== expectedTreatment
        || taxMappings.length !== sourceTaxIds.length || !sourceTaxIds.every(id => taxCodes.has(id)))) {
      issues.push({ code: 'unresolved_tax_treatment', lineId, sourceTaxIds });
    }
    if (entry.revenueAccountId) byLine.set(lineId, { revenueAccountId: entry.revenueAccountId, taxCodes });
  }
  return { issues, byLine };
}

type TaxId = string | null; // The revenue column uses null.

interface ComponentRemainder extends Fraction {
  taxId: TaxId;
  lineIndex: number;
  componentIndex: number;
}

interface LineRounding {
  floors: bigint[];
  room: number;
  remainders: ComponentRemainder[];
  roundedUp: Set<ComponentRemainder>;
}

/**
 * Find room for one minor unit of the requested component. A full line can swap an
 * existing award to another line through an alternating path. Breadth-first
 * search prefers direct awards and only relocates units when needed.
 */
function awardComponentUnit(
  taxId: TaxId, columns: ReadonlyMap<TaxId, ComponentRemainder[]>, rows: readonly LineRounding[],
): boolean {
  const queue = [taxId];
  const visited = new Set(queue);
  const swaps = new Map<TaxId, { add: ComponentRemainder; remove: ComponentRemainder }>();
  for (let index = 0; index < queue.length; index++) {
    for (const cell of columns.get(queue[index]) ?? []) {
      const row = rows[cell.lineIndex];
      if (row.roundedUp.has(cell)) continue;
      if (row.roundedUp.size < row.room) {
        row.roundedUp.add(cell);
        let swap = swaps.get(cell.taxId);
        while (swap) {
          const moved = rows[swap.remove.lineIndex].roundedUp;
          moved.delete(swap.remove);
          moved.add(swap.add);
          swap = swaps.get(swap.add.taxId);
        }
        return true;
      }
      for (const awarded of row.roundedUp) {
        if (visited.has(awarded.taxId)) continue;
        visited.add(awarded.taxId);
        swaps.set(awarded.taxId, { add: cell, remove: awarded });
        queue.push(awarded.taxId);
      }
    }
  }
  return false;
}

function roundLineComponents(shares: readonly LineShare[]): bigint[][] {
  const columns = new Map<TaxId, ComponentRemainder[]>();
  const rows: LineRounding[] = shares.map(({ line, fraction, gross }, lineIndex) => {
    const remainders: ComponentRemainder[] = [];
    const floors = line.components.map((amount, componentIndex) => {
      const { numerator, denominator } = prorate(amount, fraction.numerator, fraction.denominator);
      const remainder = numerator % denominator;
      if (remainder > 0n) {
        const taxId = componentIndex === 0 ? null : line.source.taxes[componentIndex - 1].taxId;
        const cell = { taxId, lineIndex, componentIndex, numerator: remainder, denominator };
        const column = columns.get(taxId) ?? [];
        column.push(cell);
        columns.set(taxId, column);
        remainders.push(cell);
      }
      return numerator / denominator;
    });
    return { floors, room: Number(gross - sum(floors)), remainders, roundedUp: new Set() };
  });
  const totalRoom = rows.reduce((total, row) => total + row.room, 0);
  if (totalRoom === 0) return rows.map(row => row.floors);

  // Compute largest remainders on the aggregate component quotas. The row
  // floors have already been assigned, so these quotas cover fractional shares.
  const orderedColumns = [...columns].sort(([a], [b]) =>
    a === b ? 0 : a === null ? -1 : b === null ? 1 : compareId(a, b));
  const targets = roundShares(orderedColumns.map(([, cells]) => cells.reduce(addFractions, {
    numerator: 0n, denominator: 1n,
  })), BigInt(totalRoom));
  for (const column of columns.values()) {
    // Shares are already in stable source-line order.
    column.sort((a, b) => compareRemainders(a, b) || a.lineIndex - b.lineIndex);
  }
  const targetsByTax = new Map(orderedColumns.map(([id], index) => [id, Number(targets[index])]));
  // Assign tax targets first so that revenue can use the other lines on ties.
  const awardOrder = [...targetsByTax.keys()].filter(id => id !== null);
  for (const id of [...awardOrder, null]) {
    const count = targetsByTax.get(id) ?? 0;
    for (let award = 0; award < count; award++) {
      if (!awardComponentUnit(id, columns, rows)) break;
    }
  }

  // Some aggregate targets cannot fit the fixed line gross amounts. Finish
  // those rows by largest remainder within the unused cells of each line.
  return rows.map(({ floors, room, remainders, roundedUp }) => {
    const unfilled = remainders.filter(cell => !roundedUp.has(cell))
      .sort((a, b) => compareRemainders(a, b) || a.componentIndex - b.componentIndex);
    const awards = [...roundedUp, ...unfilled.slice(0, room - roundedUp.size)];
    for (const { componentIndex } of awards) floors[componentIndex] += 1n;
    return floors;
  });
}

function partitionLines(
  shares: readonly LineShare[], gross: bigint, cash: bigint,
  mapping?: { itemId: string; byLine: ReadonlyMap<string, ResolvedLineMapping> },
): AllocatedAdjustmentLine[] {
  const amounts = roundLineComponents(shares);
  const cashComponents = roundShares(amounts.flat().map(amount => prorate(amount, cash, gross)), cash);
  let offset = 0;
  const cashByLine = amounts.map(components => {
    const leg = cashComponents.slice(offset, offset + components.length);
    offset += components.length;
    return leg;
  });

  const discounts = roundShares(shares.map(({ line, gross: lineGross, fraction }) =>
    lineGross > 0n && lineGross === line.gross
      ? prorate(line.discount, 1n, 1n)
      : prorate(line.discount, fraction.numerator, fraction.denominator)));
  const cashDiscounts = roundShares(shares.map(({ gross: lineGross }, index) =>
    lineGross > 0n
      ? prorate(discounts[index], sum(cashByLine[index]), lineGross)
      : prorate(discounts[index], cash, gross)));

  return shares.map(({ line, quantity, gross: lineGross }, index) => {
    const { source } = line;
    const [revenue, ...taxes] = amounts[index];
    const [cashRevenue, ...cashTaxes] = cashByLine[index];
    const cashGross = sum(cashByLine[index]);
    const discount = discounts[index];
    const cashDiscount = cashDiscounts[index];
    const entry = mapping?.byLine.get(source.lineId);
    return {
      source, lineId: source.lineId, currency: source.currency, quantity: quantityText(quantity),
      gross: Number(lineGross), revenue: Number(revenue), discount: Number(discount),
      cash: { gross: Number(cashGross), revenue: Number(cashRevenue), discount: Number(cashDiscount) },
      futureCredit: {
        gross: Number(lineGross - cashGross), revenue: Number(revenue - cashRevenue),
        discount: Number(discount - cashDiscount),
      },
      taxes: source.taxes.map(({ taxId }, taxIndex) => ({
        taxId, amount: Number(taxes[taxIndex]), cash: Number(cashTaxes[taxIndex]),
        futureCredit: Number(taxes[taxIndex] - cashTaxes[taxIndex]),
        ...(entry && { taxCode: entry.taxCodes.get(taxId) }),
      })),
      ...(mapping && entry && { mapping: { adjustmentItemId: mapping.itemId, revenueAccountId: entry.revenueAccountId } }),
    };
  });
}

/**
 * Allocate a positive adjustment using safe integer minor units and exact
 * decimal quantities. Gross is discounted, tax-inclusive money in both
 * pricing modes. The input supplies tax-exclusive discounted revenue and
 * finalized tax amounts. Discount is tracked alongside gross.
 *
 * Whole lines take the residual. Quantity selections prorate the remaining
 * original components and round the combined gross half up. Exact gross
 * selections prorate the remaining component amounts by gross. Custom gross
 * uses each eligible line's remaining gross as its weight. Supply prior
 * corrections for the same source lines. Partial money
 * selections consume no units. Taking all remaining gross by amount closes
 * the remaining quantity. A quantity selection can round up to the last
 * penny while still preserving the exact selected quantity.
 *
 * Component rounding uses aggregate largest remainders by original tax ID
 * and revenue. Equal shares use line ID order. The rounded line gross takes
 * precedence if the aggregate component targets cannot fit. Cash takes its
 * share of the rounded components in line ID order, with revenue before tax
 * IDs within a line. Credit takes their complements. Each line's discount
 * follows its cash gross share. Zero-gross lines use the request's cash share.
 *
 * Persist the returned lines as prior corrections once applied. Repayment
 * returns the validated cash amounts and no lines. Custom mappings attach
 * accounting identities to the original breakdown and can require resolution.
 */
export function allocateInvoiceAdjustment(input: InvoiceAdjustmentInput): InvoiceAdjustmentResult {
  try {
    const amounts = validateAmounts(input);
    if (input.mode === 'refund_and_request_repayment') return { kind: 'allocated', amounts, lines: [] };
    const remaining = readRemainingLines(input.lines, input.priorCorrections ?? [], amounts.currency);
    const { selection } = input;
    const gross = BigInt(amounts.gross);
    const cash = BigInt(amounts.cash);
    if (selection.kind === 'lines') {
      const shares = selectLines(selection.lines, remaining);
      const selectedGross = sum(shares.map(share => share.gross));
      requireValid(selectedGross === gross, 'totals', 'gross',
        `The selected lines total ${selectedGross} minor units. Use that gross or change the selection.`);
      return { kind: 'allocated', amounts, lines: partitionLines(shares, gross, cash) };
    }
    requireValid(selection.kind === 'custom', 'selection', 'kind', 'Select original lines or a custom gross.');
    const shares = selectCustomLines(remaining, gross);
    const { issues, byLine } = resolveMappings(shares, selection.mapping);
    if (issues.length || !selection.mapping?.adjustmentItemId) return { kind: 'needs_resolution', issues };
    return {
      kind: 'allocated', amounts,
      lines: partitionLines(shares, gross, cash, { itemId: selection.mapping.adjustmentItemId, byLine }),
    };
  } catch (error) {
    if (!(error instanceof InvalidAdjustment)) throw error;
    return { kind: 'invalid', code: error.code, field: error.field, message: error.message, lineId: error.lineId };
  }
}
