import type { SalesbuildrEmulatorCore, SalesbuildrRecord, SalesbuildrResource } from './core';

type Json = Record<string, unknown>;

const NO_ITEM: Json = {
  category: null, cost: null, mpn: null, markup: null, deliveryDate: null, discount: null, distributorProductId: null, unit: null, manufacturer: null,
  term: 'one-time', commitmentTerm: null, originalPrice: null, pricingBook: null, specialBidNumber: null, product: null, requiresProcurement: false,
  description: null, shortDescription: null, supplier: null, setupPrice: null, setupCost: null,
};
const cents = (value: number) => Math.round(value * 100) / 100;

/** A stored record as the API returns it. */
export function present(core: SalesbuildrEmulatorCore, resource: SalesbuildrResource, record: SalesbuildrRecord): Json {
  // `number` of a company is accepted on write but absent from the documented response.
  const { number, isActive: _isActive, updatedDate, ...rest } = record;
  if (resource === 'company') return { deliveryAddresses: [], address: null, ...rest };
  if (resource === 'contact') return { deleted: null, ...rest };
  if (resource === 'opportunity') return opportunity(core, rest, updatedDate);
  if (resource === 'quote') return quote(core, { number: number ?? null, ...rest });
  return rest;
}

function opportunity(core: SalesbuildrEmulatorCore, record: Json, updatedAt: string): Json {
  const stage = core.stages.get(String(record.pipelineStageId)) ?? null;
  return {
    description: null, contactId: null, companyId: null, pipelineStageId: null, expectedCloseDate: null, currency: 'USD', deletedAt: null, closedAt: null,
    lostDate: null, lossReason: null, lossReasonDetails: null, ...record, pipelineStage: stage, pipelineStageDisplayValue: stage?.name ?? null, updatedAt,
  };
}

/** Company, contact, opportunity and products are stored as ids and returned as the people reading a quote see them. */
function quote(core: SalesbuildrEmulatorCore, record: Json): Json {
  const { companyId, contactId, opportunityId, items, ...rest } = record;
  const find = (resource: SalesbuildrResource, id: unknown) => core.records[resource].get(String(id));
  const company = find('company', companyId);
  const contact = find('contact', contactId);
  const deal = find('opportunity', opportunityId);
  const lines = (items as Json[]).map((item, index): Json => {
    const { productId, ...line } = item;
    const product = find('product', productId);
    return {
      ...NO_ITEM, id: `itm_${index + 1}`,
      ...(product ? { name: product.name, mpn: product.mpn ?? null, price: product.price ?? 0, cost: product.cost ?? null, term: product.term ?? 'one-time' } : {}),
      ...line,
      ...(product ? { product: { id: product.id, name: product.name, externalIdentifier: product.externalIdentifier } } : {}),
    };
  });
  return {
    approvers: [], primary: true, poNumber: null, title: null, deletedAt: null, discount: null, currency: 'USD', tenantCurrency: 'USD',
    link: `https://emulator.salesbuildr.com/quotes/${String(record.id)}`, shareLink: `https://emulator.salesbuildr.com/share/${String(record.id)}-private`,
    company: company ? { id: company.id, name: company.name, externalIdentifier: company.externalIdentifier } : null,
    contact: contact ? { id: contact.id, name: [contact.firstName, contact.lastName].filter(Boolean).join(' '), email: contact.email ?? null } : null,
    opportunity: deal ? { id: deal.id, name: deal.name } : null,
    totals: totals(lines),
    ...rest,
    items: lines,
  };
}

/** One total per billing term, before any discount on the whole quote. */
function totals(lines: Json[]): Json[] {
  const byTerm = new Map<string, { price: number; cost: number }>();
  const add = (term: string, price: unknown, cost: unknown, quantity: unknown) => {
    const total = byTerm.get(term) ?? { price: 0, cost: 0 };
    byTerm.set(term, { price: total.price + Number(price ?? 0) * Number(quantity), cost: total.cost + Number(cost ?? 0) * Number(quantity) });
  };
  for (const line of lines) {
    add(String(line.term), line.price, line.cost, line.quantity);
    if (line.setupPrice) add('one-time', line.setupPrice, line.setupCost, line.quantity);
  }
  return [...byTerm].map(([label, total]) => ({ label, price: cents(total.price), cost: cents(total.cost) }));
}
