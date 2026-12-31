/** Between the tax provider contract (integer minor units) and AvaTax (major units). */
import { TaxProviderError } from '@alga-psa/billing/lib/tax-provider/errors';
import type {
  TaxProviderAddress,
  TaxProviderAddressCheck,
  TaxProviderCalculation,
  TaxProviderDocumentInput,
  TaxProviderLine,
  TaxProviderLineResult,
} from '@alga-psa/billing/lib/tax-provider/types';
import { fromMinorUnits, toMinorUnits } from '@alga-psa/core/formatters';
import type { AvataxAddress, AvataxAddressResolution, AvataxLineInput, AvataxTransaction, AvataxTransactionInput } from '../contracts';

/**
 * Sent as the exemption number where no certificate number accompanies an exempt
 * line. It shows up in Avalara's exemption reporting. The line may be exempt for
 * a reason other than a certificate, or its certificate may differ from another
 * line's: the contract carries one certificate, for a wholly exempt document.
 */
export const AVALARA_NO_CERTIFICATE = 'EXEMPT-NO-CERT';
/** The one line of a document that has none: AvaTax refuses an empty document. */
const NO_LINES = 'NO-LINES';
const EXEMPTION_NUMBER_LENGTH = 25;
const DESCRIPTION_LENGTH = 2096;

/** 1 for a sale, -1 for a return. */
export type Sign = 1 | -1;

function toAvataxAmount(minor: number, currency: string, sign: Sign): number {
  return minor === 0 ? 0 : sign * fromMinorUnits(minor, 'en-US', currency);
}

/** Rounds the magnitude, so a return mirrors its sale exactly. */
function fromAvataxAmount(major: number, currency: string): number {
  const minor = toMinorUnits(Math.abs(major), 'en-US', currency);
  return minor === 0 ? 0 : Math.sign(major) * minor;
}

export function toAvataxAddress(address: TaxProviderAddress): AvataxAddress {
  const { countryCode, ...rest } = address;
  return Object.fromEntries(
    Object.entries({ ...rest, country: countryCode }).filter(([, value]) => value),
  ) as AvataxAddress;
}

export function toAddressCheck(resolution: AvataxAddressResolution): TaxProviderAddressCheck {
  return {
    suggestions: (resolution.validatedAddresses ?? []).map((address) => ({
      line1: address.line1 || null,
      line2: address.line2 || null,
      line3: address.line3 || null,
      city: address.city || null,
      region: address.region || null,
      postalCode: address.postalCode || null,
      countryCode: address.country || null,
    })),
    messages: (resolution.messages ?? []).map(({ severity, summary, details }) => ({
      severity: severity ?? null,
      summary: summary ?? null,
      details: details ?? null,
    })),
  };
}

function addressesFor(input: TaxProviderDocumentInput, destination: TaxProviderAddress | null, what: string) {
  // Never substituted by another address: that would tax the sale in the wrong place.
  if (!destination) {
    throw new TaxProviderError(`${what} has no delivery address. Add an address to the client or its location.`, {
      reason: 'invalid_address',
    });
  }
  if (!input.sellerAddress) {
    throw new TaxProviderError('Your company has no address to calculate tax from. Add one to your default location.', {
      reason: 'invalid_address',
    });
  }
  return {
    shipFrom: toAvataxAddress(input.sellerAddress),
    shipTo: toAvataxAddress(destination),
    ...(input.customerAddress ? { billTo: toAvataxAddress(input.customerAddress) } : {}),
  };
}

function certificate(input: TaxProviderDocumentInput): string | undefined {
  return input.exemption.certificateNumber?.slice(0, EXEMPTION_NUMBER_LENGTH) || undefined;
}

function isExempt(input: TaxProviderDocumentInput, line: TaxProviderLine): boolean {
  return input.exemption.isExempt || line.isExempt;
}

/**
 * An exempt line keeps its tax code, so Avalara reports an exempt sale of that
 * product rather than a sale of a non-taxable one. The exemption number is what
 * guarantees no tax; a usage code alone exempts only where the state honours it.
 */
function toAvataxLine(input: TaxProviderDocumentInput, line: TaxProviderLine, sign: Sign): AvataxLineInput {
  // The certificate belongs to the document's exemption, not to a single exempt line.
  const exemptionCode = (input.exemption.isExempt ? certificate(input) : undefined) ?? AVALARA_NO_CERTIFICATE;
  const usageCode = input.exemption.isExempt ? input.exemption.usageCode : null;
  return {
    number: line.lineId,
    amount: toAvataxAmount(line.amount, input.currencyCode, sign),
    quantity: line.quantity,
    ref1: line.itemId,
    ...(line.taxCode ? { taxCode: line.taxCode } : {}),
    ...(line.description ? { description: line.description.slice(0, DESCRIPTION_LENGTH) } : {}),
    ...(isExempt(input, line) ? { exemptionCode } : {}),
    ...(usageCode ? { entityUseCode: usageCode } : {}),
    addresses: addressesFor(input, line.address, `Line "${line.description ?? line.lineId}"`),
  };
}

export function toAvataxTransaction(
  input: TaxProviderDocumentInput,
  companyCode: string,
  sign: Sign,
): AvataxTransactionInput & { code: string } {
  return {
    code: input.documentCode,
    companyCode,
    date: input.documentDate,
    customerCode: input.customer.clientId,
    currencyCode: input.currencyCode,
    ...(input.exemption.isExempt
      ? {
          exemptionNo: certificate(input) ?? AVALARA_NO_CERTIFICATE,
          ...(input.exemption.usageCode ? { entityUseCode: input.exemption.usageCode } : {}),
        }
      : {}),
    lines: input.lines.length
      ? input.lines.map((line) => toAvataxLine(input, line, sign))
      : [{ number: NO_LINES, amount: 0, taxCode: 'NT', addresses: addressesFor(input, input.customerAddress, 'The document') }],
  };
}

/** `write` says whether the call that answered may have recorded the document. */
export function toCalculation(
  input: TaxProviderDocumentInput,
  transaction: AvataxTransaction,
  write: boolean,
): TaxProviderCalculation {
  const money = (major: number) => fromAvataxAmount(major, input.currencyCode);
  const byNumber = new Map((transaction.lines ?? []).map((line) => [line.lineNumber, line]));

  let totalAmount = 0;
  const lines = input.lines.map((line): TaxProviderLineResult => {
    const result = byNumber.get(line.lineId);
    if (!result) {
      throw new TaxProviderError(`Avalara returned no tax for line ${line.lineId}.`, {
        reason: 'unavailable',
        ambiguous: write,
      });
    }
    const taxAmount = money(result.tax);
    if (taxAmount !== 0 && isExempt(input, line)) {
      throw new TaxProviderError(`Avalara taxed line ${line.lineId}, which is exempt.`, { reason: 'rejected' });
    }
    totalAmount += money(result.lineAmount);
    return {
      lineId: line.lineId,
      taxableAmount: money(result.taxableAmount ?? 0),
      taxAmount,
      jurisdictions: (result.details ?? []).map((detail) => ({
        jurisdictionType: detail.jurisType ?? null,
        jurisdictionCode: detail.jurisCode ?? null,
        jurisdictionName: detail.jurisName ?? null,
        taxName: detail.taxName ?? null,
        // 0.07 * 100 is 7.000000000000001.
        ratePercent: detail.rate == null ? null : Math.round(detail.rate * 1e8) / 1e6,
        taxableAmount: detail.taxableAmount == null ? null : money(detail.taxableAmount),
        taxAmount: money(detail.tax),
      })),
    };
  });

  return {
    documentCode: input.documentCode,
    currencyCode: input.currencyCode,
    // Summed from the lines, so the document always adds up in minor units.
    totalAmount,
    taxableAmount: lines.reduce((sum, line) => sum + line.taxableAmount, 0),
    taxAmount: lines.reduce((sum, line) => sum + line.taxAmount, 0),
    lines,
  };
}
