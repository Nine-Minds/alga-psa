import { PROVIDER_LINKS } from '../marketplaceRecords';

type Row = Record<string, any>;

/**
 * How a marketplace rule arrives. One that names an offer or a subscription of a provider cannot work before the
 * provider is connected here: it is kept switched off, with what it waits for by name. Renewal rules arrive switched
 * off, as everything else that would start something by itself. The `note` goes into the `metadata` of the row and says how it was.
 */
export function arrivingRule(entity: string, payload: Row): { status: string; note: Row } | undefined {
  if (entity === 'marketplace_renewal_rules') {
    return payload.state === 'active' ? { status: 'disabled', note: { status_at_source: payload.state } } : undefined;
  }
  if (entity !== 'marketplace_pricing_assignments' && entity !== 'marketplace_quantity_links') return undefined;
  const waits = Object.entries(PROVIDER_LINKS).filter(([, column]) => payload[column] != null).map(([object, column]) => [object, JSON.parse(String(payload[column]))]);
  if (!waits.length) return undefined;
  return {
    status: payload.state === 'active' ? 'inactive' : payload.state,
    note: { held_by_import: { status_at_source: payload.state, waits_for: Object.fromEntries(waits) } },
  };
}
