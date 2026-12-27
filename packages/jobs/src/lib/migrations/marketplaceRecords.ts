import type { tenantDb } from '@alga-psa/db';
import type { AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { WORKSPACE_MAPPING } from './apply/workspaceMapping';
import { UNCARRIED_DETAIL_LABELS, type BillingDetail } from './uncarriedRecords';
import type { WorkspaceExclude } from './workspaceExport';

type Row = Record<string, any>;

/** An offer or a subscription of a provider, by the name the provider has for it. Another connection to the same account knows it by this. */
export interface ProviderObject {
  provider_key: string;
  account_scope: string | null;
  namespace: string | null;
  family: string | null;
  external_id: string | null;
  display_name: string | null;
  vendor_sku?: string | null;
}
/** The fields a rule names a provider's object in. */
export const PROVIDER_LINKS = { offer: 'offer_link', subscription: 'subscription_link' } as const;

/** Native columns that are read to decide what travels and have no field of their own. */
export const MARKETPLACE_SOURCE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  marketplace_supplier_offers: ['connection_id', 'external_identity_id'],
  marketplace_offer_costs: ['connection_id'],
  marketplace_quantity_links: ['subject_mapping_id'],
};

/**
 * Which marketplace pricing records can leave their workspace.
 *
 * What a provider reported (its offers, their costs, who has which subscription) comes back when the provider is
 * connected again, and names a connection that exists only here. A record that is nothing without it stays behind
 * and is counted; a rule that only points at it travels with its name. Entities are read in the order of the format,
 * so what a record needs was decided before it.
 */
export class MarketplaceRecords {
  private readonly carried = new Map<string, Set<string>>();
  private readonly offers = new Map<string, Row>();
  private readonly links = new Map<string, Partial<Record<'offer_link' | 'subscription_link', string>>>();
  constructor(private readonly own: ReturnType<typeof tenantDb>, private readonly exclude: WorkspaceExclude) {}

  /** The rows that travel. The rest is declared, except what the provider itself reported. */
  async keep(entity: AmpWorkspaceEntity, rows: Row[]): Promise<Row[]> {
    const left = new Map<BillingDetail, number>();
    const kept = rows.filter(row => {
      const reason = this.staysBehind(entity, row);
      if (reason && reason !== 'reported') left.set(reason, (left.get(reason) ?? 0) + 1);
      return !reason;
    });
    this.carried.set(entity, new Set(kept.map(row => String(row[WORKSPACE_MAPPING[entity].key]))));
    if (entity === 'marketplace_supplier_offers') for (const row of rows) if (row.connection_id) this.offers.set(row.supplier_offer_id, row);
    if (entity === 'marketplace_pricing_assignments' || entity === 'marketplace_quantity_links') await this.nameProviderObjects(entity, kept);
    for (const [detail, count] of left) {
      this.exclude('deferred', `${entity}: ${count} record(s) were left out: ${UNCARRIED_DETAIL_LABELS[detail]}.`,
        { code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity, count, fields: detail });
    }
    return kept;
  }

  /** The provider's objects one rule names, as its fields. */
  linksOf(entity: AmpWorkspaceEntity, row: Row): Record<string, string> {
    return this.links.get(`${entity}:${row[WORKSPACE_MAPPING[entity].key]}`) ?? {};
  }

  private has(entity: AmpWorkspaceEntity, id: unknown): boolean {
    return id == null || Boolean(this.carried.get(entity)?.has(String(id)));
  }

  private staysBehind(entity: AmpWorkspaceEntity, row: Row): BillingDetail | 'reported' | undefined {
    switch (entity) {
      case 'marketplace_supplier_offers': return row.connection_id ? 'reported' : undefined;
      case 'marketplace_offer_costs': return row.connection_id ? 'reported' : this.has('marketplace_supplier_offers', row.supplier_offer_id) ? undefined : 'provider_offer_costs';
      case 'marketplace_pricing_decisions': return this.has('marketplace_supplier_offers', row.supplier_offer_id) && this.has('marketplace_offer_costs', row.cost_entry_id) ? undefined : 'provider_cost_calculations';
      case 'marketplace_pricing_publications': return this.has('marketplace_pricing_decisions', row.decision_id) ? undefined : 'provider_cost_calculations';
      // The quantity comes from the subscription, so the link cannot even be written without it.
      case 'marketplace_quantity_links': return ['procured', 'assigned'].includes(row.quantity_authority) ? 'subscription_quantity_links' : undefined;
      case 'marketplace_pricing_review_issues': return row.status === 'open' ? 'open_marketplace_issues' : undefined;
      case 'marketplace_reconciliation_issues': return !this.has('marketplace_quantity_links', row.binding_id) ? 'subscription_quantity_links' : row.status === 'resolved' ? undefined : 'open_marketplace_issues';
      case 'marketplace_reconciliation_issue_events': return this.has('marketplace_reconciliation_issues', row.issue_id) ? undefined : 'reported';
      case 'marketplace_invoice_evidence': return row.snapshot_status === 'finalized' ? undefined : 'draft_invoice_evidence';
      case 'marketplace_invoice_evidence_segments': return this.has('marketplace_invoice_evidence', row.snapshot_id) ? undefined : 'reported';
      case 'marketplace_renewal_rules': return ['tenant', 'service', 'supplier_offer'].includes(row.scope_kind) && this.has('marketplace_supplier_offers', row.supplier_offer_id) ? undefined : 'provider_renewal_rules';
      default: return undefined;
    }
  }

  private async nameProviderObjects(entity: AmpWorkspaceEntity, rows: Row[]): Promise<void> {
    const wanted = [...new Set(rows.map(row => row.subject_mapping_id).filter(Boolean))];
    const mappings: Row[] = wanted.length ? await this.own.table('marketplace_subject_mappings').whereRaw('subject_mapping_id = any(?::uuid[])', [wanted])
      .select('subject_mapping_id', 'connection_id', 'external_identity_id') : [];
    const subscriptions = new Map(mappings.map(row => [row.subject_mapping_id, row]));
    const offers = rows.flatMap(row => this.offers.get(row.supplier_offer_id) ?? []);
    if (!offers.length && !mappings.length) return;
    // The key of the provider and nothing else: a connection also holds its settings and where its secrets are.
    const providers = new Map((await this.own.table('marketplace_connections').select('connection_id', 'provider_key')).map((row: Row) => [row.connection_id, row.provider_key]));
    const identities = new Map((await this.own.table('marketplace_external_identities')
      .whereRaw('identity_id = any(?::uuid[])', [[...new Set([...offers, ...mappings].map(row => row.external_identity_id).filter(Boolean))]])
      .select('identity_id', 'account_scope', 'provider_namespace', 'entity_family', 'external_id', 'display_name')).map((row: Row) => [row.identity_id, row]));
    const named = (object: Row): ProviderObject => {
      const identity = identities.get(object.external_identity_id);
      return {
        provider_key: providers.get(object.connection_id), account_scope: identity?.account_scope ?? object.account_scope ?? null,
        namespace: identity?.provider_namespace ?? object.provider_namespace ?? null, family: identity?.entity_family ?? null,
        external_id: identity?.external_id ?? null, display_name: identity?.display_name ?? object.offer_name ?? null,
        ...(object.offer_name ? { vendor_sku: object.vendor_sku ?? null } : {}),
      };
    };
    for (const row of rows) {
      const offer = this.offers.get(row.supplier_offer_id), subscription = subscriptions.get(row.subject_mapping_id);
      if (!offer && !subscription) continue;
      this.links.set(`${entity}:${row[WORKSPACE_MAPPING[entity].key]}`, {
        ...(offer ? { [PROVIDER_LINKS.offer]: JSON.stringify(named(offer)) } : {}),
        ...(subscription ? { [PROVIDER_LINKS.subscription]: JSON.stringify(named(subscription)) } : {}),
      });
    }
  }
}
