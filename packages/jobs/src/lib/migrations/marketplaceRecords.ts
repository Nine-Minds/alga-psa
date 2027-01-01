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
  /** The rule names no offer. It takes its cost from the one its product is linked to, which is this. */
  implied?: true;
}
/** The fields a rule names a provider's object in. */
export const PROVIDER_LINKS = { offer: 'offer_link', subscription: 'subscription_link' } as const;

/** Native columns that are read to decide what travels and have no field of their own. */
export const MARKETPLACE_SOURCE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  marketplace_supplier_offers: ['connection_id', 'external_identity_id'],
  marketplace_offer_costs: ['connection_id'],
  marketplace_quantity_links: ['subject_mapping_id'],
};

/** What decides which offer a rule calculates from. */
const READ_AGAIN: readonly AmpWorkspaceEntity[] = ['marketplace_supplier_offers', 'marketplace_offer_costs', 'marketplace_pricing_policy_versions', 'marketplace_pricing_assignments'];
const time = (value: Date | string): number => new Date(value).getTime();

/**
 * Which marketplace pricing records can leave their workspace.
 *
 * What a provider reported (its offers, their costs, who has which subscription) comes back when the provider is
 * connected again, and names a connection that exists only here. A record that is nothing without it stays behind
 * and is counted; a rule that only needs it travels with its name. Entities are read in the order of the format,
 * so what a record needs was decided before it.
 */
export class MarketplaceRecords {
  private readonly carried = new Map<string, Set<string>>();
  private readonly read = new Map<AmpWorkspaceEntity, Row[]>();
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
    if (READ_AGAIN.includes(entity)) this.read.set(entity, rows);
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

  private rowsBy(entity: AmpWorkspaceEntity, column: string, kept: (row: Row) => boolean = () => true): (id: unknown) => Row[] {
    const groups = new Map<unknown, Row[]>();
    for (const row of this.read.get(entity) ?? []) {
      if (!kept(row)) continue;
      const group = groups.get(row[column]);
      if (group) group.push(row);
      else groups.set(row[column], [row]);
    }
    return id => groups.get(id) ?? [];
  }

  /**
   * Finds the provider's offer a rule needs: the one it names, or the one it calculates from without naming any.
   *
   * A rule may name none. The product then takes the offer of the product's own rule, or the only offer the product
   * is linked to (`resolveSelectedOfferForEvaluation`), and holds the charge back when there is none. So this
   * follows the same order at every moment something changes while the rule applies. A fixed or a catalog price needs no offer.
   */
  private providerOffers(entity: AmpWorkspaceEntity): (row: Row) => Row | undefined {
    const offerOf = this.rowsBy('marketplace_supplier_offers', 'supplier_offer_id'), linked = this.rowsBy('marketplace_supplier_offers', 'service_id', offer => offer.mapping_status === 'mapped');
    const reported = this.rowsBy('marketplace_offer_costs', 'supplier_offer_id', cost => cost.connection_id && cost.status === 'active' && cost.entry_kind === 'unit_cost');
    const rulesOf = this.rowsBy('marketplace_pricing_assignments', 'service_id', rule => rule.status === 'active'), versionsOf = this.rowsBy('marketplace_pricing_policy_versions', 'policy_id');
    const rank = (rule: Row) => Number(rule.pricing_override_mode === 'fixed_rate') * 2 + Number(rule.config_id != null);
    return row => {
      const named = offerOf(row.supplier_offer_id).find(offer => offer.connection_id);
      if (named) return named;
      const products = rulesOf(row.service_id).filter(rule => rule.scope_kind === 'product');
      const items = entity === 'marketplace_pricing_assignments' ? [row] : rulesOf(row.service_id).filter(rule => rule.scope_kind === 'contract_item'
        && rule.client_contract_id === row.client_contract_id && rule.contract_line_id === row.contract_line_id && (rule.config_id == null || rule.config_id === row.config_id))
        .sort((left, right) => rank(right) - rank(left));
      const versions = [...new Set([...items, ...products].map(rule => rule.policy_id))].flatMap(versionsOf)
        .sort((left, right) => time(right.effective_start) - time(left.effective_start) || right.version_number - left.version_number);
      const at = (moment: number) => (other: Row) => time(other.effective_start) <= moment && (other.effective_end == null || moment < time(other.effective_end));
      const moments = [row, ...items, ...products, ...versions].flatMap(other => [other.effective_start, other.effective_end]).filter(moment => moment != null).map(time);
      for (const moment of new Set(moments.filter(moment => at(moment)(row)))) {
        const product = products.find(at(moment)), rule = items.find(at(moment)) ?? product;
        if (!rule || rule.pricing_override_mode === 'fixed_rate') continue;
        const version = versions.find(other => other.policy_id === rule.policy_id && at(moment)(other));
        if (!version || !['markup', 'target_margin'].includes(version.pricing_mode)) continue;
        const chosen = row.supplier_offer_id ?? rule.supplier_offer_id ?? product?.supplier_offer_id;
        for (const offer of chosen ? offerOf(chosen) : linked(row.service_id)) {
          // An offer from a price list can have its costs from a provider, and they stay behind.
          const authority = row.cost_authority_policy ?? rule.cost_authority_policy ?? version.cost_authority_policy ?? offer.cost_authority_policy;
          const connection = offer.connection_id ?? reported(offer.supplier_offer_id).find(cost => authority == null || cost.source_kind === authority)?.connection_id;
          if (connection) return { ...offer, connection_id: connection, implied: true };
        }
      }
      return undefined;
    };
  }

  private async nameProviderObjects(entity: AmpWorkspaceEntity, rows: Row[]): Promise<void> {
    const wanted = [...new Set(rows.map(row => row.subject_mapping_id).filter(Boolean))];
    const mappings: Row[] = wanted.length ? await this.own.table('marketplace_subject_mappings').whereRaw('subject_mapping_id = any(?::uuid[])', [wanted])
      .select('subject_mapping_id', 'connection_id', 'external_identity_id') : [];
    const subscriptions = new Map(mappings.map(row => [row.subject_mapping_id, row]));
    const providerOffer = this.providerOffers(entity), needed = new Map<Row, Row>();
    for (const row of rows) { const offer = providerOffer(row); if (offer) needed.set(row, offer); }
    const offers = [...needed.values()];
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
        ...(object.offer_name ? { vendor_sku: object.vendor_sku ?? null } : {}), ...(object.implied ? { implied: true } : {}),
      };
    };
    for (const row of rows) {
      const offer = needed.get(row), subscription = subscriptions.get(row.subject_mapping_id);
      if (!offer && !subscription) continue;
      this.links.set(`${entity}:${row[WORKSPACE_MAPPING[entity].key]}`, {
        ...(offer ? { [PROVIDER_LINKS.offer]: JSON.stringify(named(offer)) } : {}),
        ...(subscription ? { [PROVIDER_LINKS.subscription]: JSON.stringify(named(subscription)) } : {}),
      });
    }
  }
}
