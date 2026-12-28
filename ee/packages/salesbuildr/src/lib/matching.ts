/**
 * Pure matchers for the first connection. They only propose: an admin confirms
 * every link, and several candidates are shown rather than one being picked.
 */
import type { SalesbuildrCompany, SalesbuildrContact, SalesbuildrProduct } from './client';

export interface Candidate {
  id: string;
  name: string;
  detail: string | null;
  source: 'source_id' | 'name' | 'email' | 'mpn' | 'internal_product_id';
}

const MAX_CANDIDATES = 10;

export function normalizeCompanyName(name: string | null | undefined): string {
  return (name ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function normalizeSku(sku: string | null | undefined): string {
  return (sku ?? '').trim();
}

export function normalizeEmail(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase();
}

/** The systems Salesbuildr has native connectors for, by the start of their key. */
const SOURCE_FAMILIES: ReadonlyArray<readonly [string, string]> = [
  ['autotask', 'autotask'],
  ['connectwise', 'connectwise'],
  ['cwmanage', 'connectwise'],
  ['halo', 'halo'],
  ['hubspot', 'hubspot'],
];

export function sourceFamily(value: string): string | null {
  const key = value.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SOURCE_FAMILIES.find(([prefix]) => key.startsWith(prefix))?.[1] ?? null;
}

export interface SourceId {
  /** Migration namespace, e.g. `connectwise:acme`. */
  namespace: string;
  id: string;
}

/** Ids in `externalIdentifiers`, whose values the spec leaves untyped. */
export function externalIdentifierEntries(value: unknown): Array<{ key: string; id: string }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => {
    if (typeof entry === 'string' && entry.trim()) return [{ key, id: entry.trim() }];
    if (typeof entry === 'number' && Number.isFinite(entry)) return [{ key, id: String(entry) }];
    return [];
  });
}

export interface CompanyIndex {
  byId: Map<string, SalesbuildrCompany>;
  bySourceId: Map<string, Array<{ key: string; company: SalesbuildrCompany }>>;
  byName: Map<string, SalesbuildrCompany[]>;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function indexCompanies(companies: readonly SalesbuildrCompany[]): CompanyIndex {
  const index: CompanyIndex = { byId: new Map(), bySourceId: new Map(), byName: new Map() };
  for (const company of companies) {
    index.byId.set(company.id, company);
    for (const { key, id } of externalIdentifierEntries(company.externalIdentifiers)) push(index.bySourceId, id, { key, company });
    const name = normalizeCompanyName(company.name);
    if (name) push(index.byName, name, company);
  }
  return index;
}

/**
 * Tier (a): an id a migration recorded for the client equals one of the
 * company's external identifiers. Ids of two systems that are both recognised
 * and differ are not compared: ConnectWise company 120 is not Autotask 120.
 * Tier (b): the exact normalized name.
 */
export function matchCompany(
  client: { name: string; sourceIds: readonly SourceId[] },
  index: CompanyIndex,
  taken: ReadonlySet<string>,
): Candidate[] {
  const found = new Map<string, Candidate>();
  for (const source of client.sourceIds) {
    const family = sourceFamily(source.namespace);
    for (const { key, company } of index.bySourceId.get(source.id.trim()) ?? []) {
      const other = sourceFamily(key);
      if (taken.has(company.id) || (family && other && family !== other)) continue;
      found.set(company.id, { id: company.id, name: company.name ?? company.id, detail: `${key}: ${source.id}`, source: 'source_id' });
    }
  }
  if (found.size === 0) {
    for (const company of index.byName.get(normalizeCompanyName(client.name)) ?? []) {
      if (!taken.has(company.id)) found.set(company.id, { id: company.id, name: company.name ?? company.id, detail: null, source: 'name' });
    }
  }
  return [...found.values()].slice(0, MAX_CANDIDATES);
}

export function indexContacts(contacts: readonly SalesbuildrContact[]): Map<string, SalesbuildrContact[]> {
  const index = new Map<string, SalesbuildrContact[]>();
  for (const contact of contacts) {
    const email = normalizeEmail(contact.email);
    if (email && contact.companyId) push(index, `${contact.companyId}|${email}`, contact);
  }
  return index;
}

/** By email, within the company the contact's client is linked to. */
export function matchContact(
  contact: { email: string | null; companyId: string },
  index: ReadonlyMap<string, SalesbuildrContact[]>,
  taken: ReadonlySet<string>,
): Candidate[] {
  const email = normalizeEmail(contact.email);
  if (!email) return [];
  return (index.get(`${contact.companyId}|${email}`) ?? [])
    .filter((candidate) => !taken.has(candidate.id))
    .slice(0, MAX_CANDIDATES)
    .map((candidate) => ({
      id: candidate.id,
      name: [candidate.firstName, candidate.lastName].filter(Boolean).join(' ') || email,
      detail: null,
      source: 'email' as const,
    }));
}

/** By name, within the company the opportunity's client is linked to. */
export function opportunityMatchKey(companyId: string | null, name: string | null): string {
  return `${companyId ?? ''}|${normalizeCompanyName(name)}`;
}

export interface ProductIndex {
  byMpn: Map<string, SalesbuildrProduct[]>;
  byInternalId: Map<string, SalesbuildrProduct[]>;
}

export function indexProducts(products: readonly SalesbuildrProduct[]): ProductIndex {
  const index: ProductIndex = { byMpn: new Map(), byInternalId: new Map() };
  for (const product of products) {
    const mpn = normalizeSku(product.mpn);
    const internal = normalizeSku(product.internalProductId);
    if (mpn) push(index.byMpn, mpn, product);
    if (internal) push(index.byInternalId, internal, product);
  }
  return index;
}

export function matchProduct(sku: string | null, index: ProductIndex, taken: ReadonlySet<string>): Candidate[] {
  const key = normalizeSku(sku);
  if (!key) return [];
  const found = new Map<string, Candidate>();
  const add = (product: SalesbuildrProduct, source: 'mpn' | 'internal_product_id') => {
    if (!taken.has(product.id) && !found.has(product.id)) {
      found.set(product.id, { id: product.id, name: product.name ?? product.id, detail: key, source });
    }
  };
  for (const product of index.byMpn.get(key) ?? []) add(product, 'mpn');
  for (const product of index.byInternalId.get(key) ?? []) add(product, 'internal_product_id');
  return [...found.values()].slice(0, MAX_CANDIDATES);
}
