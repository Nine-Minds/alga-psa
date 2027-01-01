import { AvataxWireError, type AvataxTransaction, type Json } from './core';
import type { TaxDetail } from './calculate';

const INCLUDES = ['Lines', 'Details', 'Summary', 'Addresses', 'SummaryOnly', 'LinesOnly'];

function summarize(doc: AvataxTransaction): Json[] {
  const groups = new Map<string, TaxDetail>();
  for (const detail of doc.lines.flatMap((line) => line.details)) {
    const key = [detail.country, detail.region, detail.jurisType, detail.jurisCode, detail.rate].join('|');
    const group = groups.get(key);
    if (!group) { groups.set(key, { ...detail }); continue; }
    for (const field of ['taxableAmount', 'exemptAmount', 'tax', 'taxCalculated'] as const) {
      group[field] = Math.round((group[field] + detail[field]) * 100) / 100;
    }
  }
  return [...groups.values()].map(({ taxableAmount, exemptAmount, ...rest }) => ({ ...rest, taxable: taxableAmount, exemption: exemptAmount }));
}

/** Without `$include` AvaTax returns `Summary,Addresses`: no lines, so no tax per line. */
export function present(doc: AvataxTransaction, include: unknown): Json {
  const asked = typeof include === 'string' && include.trim() ? include.split(',').map((name) => name.trim()) : ['Summary', 'Addresses'];
  const has = (name: string) => asked.some((entry) => entry.toLowerCase() === name.toLowerCase());
  const unknown = asked.find((name) => !INCLUDES.some((known) => known.toLowerCase() === name.toLowerCase()));
  if (unknown) throw new AvataxWireError(501, 'NotImplemented', `$include=${unknown} is not implemented by the emulator.`, '$include');

  const { request: _request, lines, addresses, ...header } = doc;
  const details = (has('Details') || has('Summary')) && !has('LinesOnly') && !has('SummaryOnly');
  const withLines = (has('Lines') || has('Details') || has('LinesOnly')) && !has('SummaryOnly');
  return {
    ...header, customerUsageType: doc.entityUseCode,
    ...(withLines ? {
      lines: lines.map(({ details: lineDetails, ...line }) => ({
        ...line, transactionId: doc.id, customerUsageType: line.entityUseCode, taxDate: doc.taxDate, ...(details ? { details: lineDetails } : {}),
      })),
    } : {}),
    ...(has('Addresses') ? { addresses } : {}),
    ...(has('Summary') || has('SummaryOnly') ? { summary: summarize(doc) } : {}),
  };
}
