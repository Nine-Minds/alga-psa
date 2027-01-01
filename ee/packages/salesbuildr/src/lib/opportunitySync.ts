/**
 * The worker's half of two-way opportunities.
 *
 * AlgaPSA owns the name, company, contact and close date and writes them like
 * any other record. Progress and value can change on either side:
 * `opportunityReconcile` compares both with what was last agreed, and this
 * class writes AlgaPSA's changes. Salesbuildr's changes are only staged here;
 * the web app applies them, because winning a deal runs AlgaPSA's own rules.
 *
 * After every write the record is read back and what it then says is stored as
 * agreed, which is why our own writes never come back as changes.
 */
import type { Knex } from 'knex';
import { getEffectiveTenantDefaultCurrency } from '@alga-psa/billing/lib/catalog/tenantDefaultCurrency';
import type { SalesbuildrClient, SalesbuildrOpportunityDto } from './client';
import {
  SALESBUILDR_EXTERNAL_ID_PREFIX,
  SALESBUILDR_OPPORTUNITY_ITEMS,
  SalesbuildrError,
  externalIdFor,
  type SalesbuildrLinkMetadata,
  type SalesbuildrOpportunityItem,
  type SalesbuildrOpenStage,
  type SalesbuildrPhaseResult,
  type SalesbuildrRecordStatus,
} from './contracts';
import { MAX_INBOUND_ATTEMPTS, getInbound, pageInbound, saveInboundSnapshot, updateInbound, type InboundRecord } from './inbound';
import {
  getAlgaIds,
  getLinks,
  getTakenExternalIds,
  insertLinks,
  isLinked,
  patchLink,
  type LinkScope,
  type NewLink,
  type SalesbuildrLink,
} from './links';
import { opportunityMatchKey } from './matching';
import { offeredOpportunityIds, pairsFor, type Namesake, type Newcomer } from './opportunityNamesakes';
import {
  comparePair,
  opportunityHash,
  reconcileOpportunity,
  reduceOpportunity,
  seenKey,
  type AlgaOpportunity,
  type OpportunityPair,
  type OpportunitySnapshot,
  type ReconcileOutcome,
} from './opportunityReconcile';
import { buildOpportunityPayload, majorUnits, payloadHash, toWire, type OpportunityRow, type Payload } from './payloads';
import { saveSalesbuildrCursors, type SalesbuildrIntegration } from './repository';
import { SOURCE_PAGE_SIZE, existingOpportunityIds, pageOpportunities } from './sources';

const REFUSED_RETRY_MS = 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 10;

export interface OpportunitySyncContext {
  knex: Knex;
  scope: LinkScope;
  integration: SalesbuildrIntegration;
  client: SalesbuildrClient;
  result: SalesbuildrPhaseResult;
  now: () => number;
  checkpoint: () => void;
  linksFor: (rows: readonly OpportunityRow[], idOf: (row: OpportunityRow) => string, propose: (missing: OpportunityRow[]) => Promise<NewLink[]>) => Promise<Map<string, SalesbuildrLink>>;
  /** Runs one record's requests; a refusal is kept on the link and swallowed. */
  attempt: (link: SalesbuildrLink, hash: string, work: () => Promise<void>) => Promise<void>;
  sweep: (inScope: (ids: string[]) => Promise<Set<string>>, retire: (link: SalesbuildrLink) => Promise<void>) => Promise<void>;
}

export const toAlgaOpportunity = (row: OpportunityRow): AlgaOpportunity => ({
  status: row.status, stage: row.stage, currency_code: row.currency_code, values_locked_by_quote: row.values_locked_by_quote,
  mrr_cents: Number(row.mrr_cents), nrr_cents: Number(row.nrr_cents), hardware_cents: Number(row.hardware_cents),
});

/** What the link must say after an evaluation: conflicts, refusals, what is agreed, and the status they add up to. */
export function parkedState(
  pair: OpportunityPair, outcome: ReconcileOutcome, metadata: SalesbuildrLinkMetadata, at: string, remoteFetchedAt: string,
): { patch: Partial<SalesbuildrLinkMetadata>; status: SalesbuildrRecordStatus; issue: string | null } {
  const of = (action: string) => SALESBUILDR_OPPORTUNITY_ITEMS.filter((item) => outcome.items[item].action === action);
  const conflicting = of('conflict');
  const blockedItems = of('blocked');
  const parked = [...conflicting, ...blockedItems];
  const dropped = outcome.resolution === 'discarded' && conflicting.length > 0;

  const before = metadata.conflict;
  const conflict: SalesbuildrLinkMetadata['conflict'] = parked.length === 0 ? null : {
    items: parked, at: before?.at ?? at, alga: pair.alga, remote: pair.remote, remoteFetchedAt,
    ...(dropped || (before?.changedAgain && outcome.resolution !== 'used') ? { changedAgain: true } : {}),
  };
  const blocked = Object.fromEntries(blockedItems.map((item) => {
    const seen = seenKey(pair, item);
    const known = metadata.blocked?.[item];
    return [item, known?.seen === seen ? known : { code: outcome.items[item].code!, at, seen }];
  }));
  const settled = of('settle');
  return {
    patch: {
      conflict,
      blocked: blockedItems.length ? blocked : null,
      ...(settled.length ? { base: { ...metadata.base, ...Object.fromEntries(settled.map((item) => [item, pair.keys[item]])) } } : {}),
    },
    status: parked.length ? 'conflict' : 'synced',
    issue: SALESBUILDR_OPPORTUNITY_ITEMS.map((item) => (outcome.items[item].action === 'none' ? outcome.items[item].code : undefined)).find(Boolean) ?? null,
  };
}

export class SalesbuildrOpportunitySync {
  constructor(private readonly context: OpportunitySyncContext) {}

  private get settings() { return this.context.integration.settings.opportunities; }
  private stamp(): string { return new Date(this.context.now()).toISOString(); }

  async run(): Promise<boolean> {
    if (!this.settings.enabled) return false;
    const { knex, scope, result } = this.context;
    let matches: Promise<Map<string, InboundRecord<OpportunitySnapshot>[]>> | null = null;
    for (let cursor: string | null = null; ;) {
      this.context.checkpoint();
      const rows: OpportunityRow[] = await pageOpportunities(knex, scope.tenant, cursor);
      if (rows.length === 0) break;
      const companies = await this.linkedIds('client', rows.map((row) => row.client_id));
      const contacts = await this.linkedIds('contact', rows.flatMap((row) => row.contact_id ?? []));
      const reachable = rows.filter((row) => companies.has(row.client_id));
      const links = await this.context.linksFor(reachable, (row) => row.opportunity_id, async (missing) => {
        // One that was closed before it was linked is not sent; `adopt` asks about it when Salesbuildr has it open.
        const wanted = missing.filter((row) => row.status === 'open');
        if (wanted.length === 0) return [];
        const index = await (matches ??= this.matchIndex());
        return wanted.map((row) => this.proposal(row, companies.get(row.client_id)!, index));
      });
      const snapshots = await getInbound<OpportunitySnapshot>(knex, scope, 'opportunity', [...links.values()].filter(isLinked).map((link) => link.externalId));
      for (const row of reachable) {
        const link = links.get(row.opportunity_id);
        if (!link || link.status === 'excluded' || link.status === 'proposed') continue;
        result.checked += 1;
        const owned = buildOpportunityPayload(row, companies.get(row.client_id)!, row.contact_id ? contacts.get(row.contact_id) ?? null : null);
        if (isLinked(link)) await this.update(row, link, owned, snapshots.get(link.externalId) ?? null);
        else if (row.status === 'open') await this.create(row, link, owned);
      }
      cursor = rows[rows.length - 1].opportunity_id;
      if (rows.length < SOURCE_PAGE_SIZE) break;
    }
    await this.context.sweep((ids) => existingOpportunityIds(knex, scope.tenant, ids), async (link) => {
      // Deleted in AlgaPSA: Salesbuildr keeps its record, and nothing is written to it again.
      if (link.status !== 'excluded') await patchLink(knex, scope, link, { delisted: true, conflict: null, blocked: null, resolution: null }, { status: 'inactive' });
    });
    if (this.settings.createInAlgaPsa) await this.adopt();
    return true;
  }

  private async linkedIds(entity: 'client' | 'contact', algaIds: readonly string[]): Promise<Map<string, string>> {
    const links = await getLinks(this.context.knex, this.context.scope, entity, [...new Set(algaIds)]);
    return new Map([...links.values()].filter((link) => isLinked(link) && link.status !== 'excluded' && link.status !== 'proposed')
      .map((link) => [link.algaId, link.externalId]));
  }

  // ── First link ──────────────────────────────────────────────────────────

  /** Unlinked Salesbuildr opportunities, closed ones too, by company and name, or by our own identifier. */
  private async matchIndex(): Promise<Map<string, InboundRecord<OpportunitySnapshot>[]>> {
    const { knex, scope } = this.context;
    const taken = await getTakenExternalIds(knex, scope, 'opportunity');
    const index = new Map<string, InboundRecord<OpportunitySnapshot>[]>();
    for (let cursor: string | null = null; ;) {
      const page: InboundRecord<OpportunitySnapshot>[] = await pageInbound(knex, scope, 'opportunity', null, cursor);
      for (const record of page) {
        const remote = record.snapshot;
        if (!remote || remote.deleted || taken.has(record.externalId)) continue;
        const key = remote.externalIdentifier?.startsWith(SALESBUILDR_EXTERNAL_ID_PREFIX)
          ? remote.externalIdentifier : opportunityMatchKey(remote.companyId, remote.name);
        index.set(key, [...index.get(key) ?? [], record]);
      }
      if (page.length === 0) return index;
      cursor = page[page.length - 1].externalId;
    }
  }

  private proposal(row: OpportunityRow, companyId: string, index: ReadonlyMap<string, InboundRecord<OpportunitySnapshot>[]>): NewLink {
    const [own] = index.get(externalIdFor(row.opportunity_id)) ?? [];
    // It carries our identifier: linked before the rows here were lost.
    if (own) return { algaId: row.opportunity_id, externalId: own.externalId, status: 'confirmed', metadata: { name: row.title, matchSource: 'source_id' } };
    const found = index.get(opportunityMatchKey(companyId, row.title)) ?? [];
    return {
      algaId: row.opportunity_id,
      status: found.length ? 'proposed' : 'create',
      metadata: {
        name: row.title,
        ...(found.length ? { candidates: this.candidates(found), matchSource: 'name' as const } : {}),
      },
    };
  }

  /** Open ones first: a closed deal is the less likely match, but it may be the same one, finished on one side only. */
  private candidates(records: ReadonlyArray<InboundRecord<OpportunitySnapshot>>): NonNullable<SalesbuildrLinkMetadata['candidates']> {
    const isOpen = ({ snapshot }: InboundRecord<OpportunitySnapshot>) => Number(snapshot!.status === 'open');
    return [...records].sort((a, b) => isOpen(b) - isOpen(a)).slice(0, MAX_CANDIDATES).map(({ externalId, title, snapshot }) => ({
      id: externalId, name: title ?? externalId, detail: null, source: 'name', ...(snapshot!.status !== 'open' ? { outcome: snapshot!.status } : {}),
    }));
  }

  /**
   * Opportunities that started in Salesbuildr, staged for the web app to
   * create. One that may be in AlgaPSA already waits for the admin instead.
   */
  private async adopt(): Promise<void> {
    const { knex, scope } = this.context;
    const taken = await getTakenExternalIds(knex, scope, 'opportunity');
    const offered = await offeredOpportunityIds(knex, scope);
    for (let cursor: string | null = null; ;) {
      this.context.checkpoint();
      const page: InboundRecord<OpportunitySnapshot>[] = await pageInbound(knex, scope, 'opportunity', ['ignored'], cursor);
      if (page.length === 0) return;
      const born = page.filter(({ externalId, snapshot }) => snapshot && snapshot.status === 'open' && !snapshot.deleted
        && !snapshot.externalIdentifier?.startsWith(SALESBUILDR_EXTERNAL_ID_PREFIX) && !taken.has(externalId) && !offered.has(externalId));
      const clients = await getAlgaIds(knex, scope, 'client', [...new Set(born.flatMap(({ snapshot }) => snapshot!.companyId ?? []))]);
      const newcomers = born.flatMap(({ externalId, snapshot }): Newcomer[] => {
        const clientId = snapshot!.companyId ? clients.get(snapshot!.companyId) : undefined;
        return clientId ? [{ externalId, clientId, name: snapshot!.name }] : [];
      });
      const pairs = await pairsFor(knex, scope, newcomers);
      const questions = new Map<string, { pair: Namesake; records: InboundRecord<OpportunitySnapshot>[] }>();
      for (const { externalId } of newcomers) {
        const possible = pairs.get(externalId)!;
        if (possible.length === 0) {
          await updateInbound(knex, scope, 'opportunity', externalId, { status: 'pending_apply', error: null, attempts: 0 });
          continue;
        }
        // The admin keeps the AlgaPSA opportunity out of the sync, and with it what may be the same deal.
        if (possible.some(({ link }) => link?.status === 'excluded')) continue;
        const pair = possible.find(({ link }) => link?.status === 'proposed') ?? possible[0];
        const question = questions.get(pair.opportunityId) ?? { pair, records: [] };
        question.records.push(born.find((record) => record.externalId === externalId)!);
        questions.set(pair.opportunityId, question);
      }
      for (const { pair, records } of questions.values()) await this.ask(pair, records);
      cursor = page[page.length - 1].externalId;
    }
  }

  /** Offer Salesbuildr opportunities as the match of an AlgaPSA one, next to any it was offered before. */
  private async ask({ opportunityId, title, link }: Namesake, records: ReadonlyArray<InboundRecord<OpportunitySnapshot>>): Promise<void> {
    const { knex, scope } = this.context;
    const before = link?.metadata.candidates ?? [];
    const candidates = [...before, ...this.candidates(records)].slice(0, MAX_CANDIDATES);
    if (!link) {
      await insertLinks(knex, scope, 'opportunity', [{ algaId: opportunityId, status: 'proposed', metadata: { name: title, candidates, matchSource: 'name' } }]);
    } else if (candidates.length > before.length) {
      await patchLink(knex, scope, link, { candidates, matchSource: 'name', error: null, issue: null }, { status: 'proposed' });
    }
  }

  // ── Writes ──────────────────────────────────────────────────────────────

  private money(row: OpportunityRow): Payload {
    return {
      monthlyRevenue: majorUnits(Number(row.mrr_cents), row.currency_code),
      onetimeRevenue: majorUnits(Number(row.nrr_cents) + Number(row.hardware_cents), row.currency_code),
    };
  }

  private async create(row: OpportunityRow, link: SalesbuildrLink, owned: Payload): Promise<void> {
    const { knex, scope, client, result } = this.context;
    const stageId = this.settings.stageMap[row.stage as SalesbuildrOpenStage];
    const sameCurrency = row.currency_code === await getEffectiveTenantDefaultCurrency(knex, scope.tenant);
    const { externalIdentifier, ...fields } = owned;
    const { body, sent } = toWire({ ...fields, ...(stageId ? { pipelineStageId: stageId } : {}), ...(sameCurrency ? this.money(row) : {}) });
    const hash = payloadHash([owned, body]);
    if (this.recentlyRefused(link, hash)) { result.unchanged += 1; return; }
    this.context.checkpoint();
    await this.context.attempt(link, hash, async () => {
      const written = await client.upsertOpportunityByExt(String(externalIdentifier), body);
      const remote = await this.remember(written?.id ? written : await client.getOpportunityByExt(String(externalIdentifier)));
      if (!remote.id) throw new SalesbuildrError('bad_response', 'Salesbuildr did not return an id for the opportunity.');
      const pair = comparePair(toAlgaOpportunity(row), remote, this.settings.stageMap);
      // What was just written is agreed, whatever Salesbuildr made of it.
      const base = { progress: pair.keys.progress, ...(sameCurrency ? { value: pair.keys.value } : {}) };
      await this.save(link, pair, reconcileOpportunity(pair, { base }), {
        base, hash: payloadHash(owned), sent, matchSource: 'created', batchAttempted: null, candidates: null,
      }, { externalId: remote.id });
      result.created += 1;
      result.pushed += 1;
    });
  }

  private async update(row: OpportunityRow, link: SalesbuildrLink, owned: Payload, record: InboundRecord<OpportunitySnapshot> | null): Promise<void> {
    const { knex, scope, client, result } = this.context;
    let remote = record?.snapshot ?? null;
    if (!remote) {
      this.context.checkpoint();
      await this.context.attempt(link, 'read', async () => { remote = await this.remember(await client.getOpportunity(link.externalId)); });
      if (!remote) return;
    }
    const alga = toAlgaOpportunity(row);
    const pair = comparePair(alga, remote, this.settings.stageMap);
    const outcome = reconcileOpportunity(pair, link.metadata);
    if (remote.deleted) {
      result.issues += 1;
      if (link.metadata.issue !== 'remote_deleted') {
        await patchLink(knex, scope, link, { issue: 'remote_deleted', conflict: null, blocked: null, resolution: null, error: null }, { status: 'error' });
      }
      return;
    }

    const pushes = SALESBUILDR_OPPORTUNITY_ITEMS.filter((item) => outcome.items[item].action === 'push');
    const ownedHash = payloadHash(owned);
    const pushHash = payloadHash([ownedHash, pushes.map((item) => pair.keys[item])]);
    const toPush = link.metadata.hash !== ownedHash || pushes.length > 0;
    // Salesbuildr refused exactly this a short while ago. Its own changes are taken over all the same.
    const refused = toPush && this.recentlyRefused(link, pushHash);
    if (toPush && !refused) {
      this.context.checkpoint();
      await this.context.attempt(link, pushHash, () => this.push(row, link, owned, ownedHash, remote!, pair, pushes));
      return;
    }

    if (SALESBUILDR_OPPORTUNITY_ITEMS.some((item) => outcome.items[item].action === 'pull')) await this.stagePull(link.externalId, record);
    const saved = await this.save(link, pair, outcome, {}, { fetchedAt: record?.updatedAt, refused });
    if (!saved) result.unchanged += 1;
  }

  /** Send what AlgaPSA changed, read the record back, and record what it now says. */
  private async push(
    row: OpportunityRow, link: SalesbuildrLink, owned: Payload, ownedHash: string, before: OpportunitySnapshot, pair: OpportunityPair, pushes: readonly SalesbuildrOpportunityItem[],
  ): Promise<void> {
    const { knex, scope, client, integration, result } = this.context;
    const stageId = this.settings.stageMap[row.stage as SalesbuildrOpenStage];
    const pushesStage = pushes.includes('progress') && row.status === 'open' && Boolean(stageId);
    const changed: Payload = { ...(pushesStage ? { pipelineStageId: stageId } : {}), ...(pushes.includes('value') ? this.money(row) : {}) };
    // Salesbuildr's own current values, for an account that clears what a write leaves out.
    const held: Payload = {
      ...(before.stageId ? { pipelineStageId: before.stageId } : {}),
      ...(before.useQuoteTotals ? {} : { monthlyRevenue: before.monthlyRevenue, onetimeRevenue: before.onetimeRevenue }),
      ...changed,
    };
    const { body, sent } = toWire({ ...owned, ...(integration.cursors.fullPayloads ? held : changed) }, link.metadata.sent);
    await client.updateOpportunity(link.externalId, body);
    if (pushes.includes('progress') && row.status !== 'open') await this.close(link, row.status, before);

    let remote = reduceOpportunity(await client.getOpportunity(link.externalId));
    const cleared = !integration.cursors.fullPayloads && (
      (!pushesStage && before.stageId !== null && remote.stageId === null)
      || (!pushes.includes('value') && before.monthlyRevenue + before.onetimeRevenue !== 0 && remote.monthlyRevenue + remote.onetimeRevenue === 0)
    );
    if (cleared) {
      integration.cursors = { ...integration.cursors, fullPayloads: true };
      await saveSalesbuildrCursors(knex, scope.tenant, integration.integration_id, { fullPayloads: true });
      await client.updateOpportunity(link.externalId, toWire({ ...owned, ...held }, link.metadata.sent).body);
      remote = reduceOpportunity(await client.getOpportunity(link.externalId));
    }
    await this.remember(remote);

    const now = comparePair(toAlgaOpportunity(row), remote, this.settings.stageMap);
    const refused = pushes.filter((item) => now.keys[item].alga !== now.keys[item].remote);
    const base = { ...link.metadata.base, ...Object.fromEntries(pushes.filter((item) => !refused.includes(item)).map((item) => [item, now.keys[item]])) };
    const blocked = {
      ...link.metadata.blocked,
      ...Object.fromEntries(refused.map((item) => [item, { code: item === 'progress' && now.remote.status !== 'open' ? 'remote_closed' : 'remote_refused', at: this.stamp(), seen: seenKey(now, item) }])),
    } as NonNullable<SalesbuildrLinkMetadata['blocked']>;
    // Evaluated again with the choice spent: only what is still open remains.
    const spent = link.metadata.resolution && pushes.some((item) => link.metadata.resolution!.choices[item] === 'alga');
    const metadata = { ...link.metadata, base, blocked, ...(spent ? { resolution: this.without(link.metadata.resolution!, pushes) } : {}) };
    const outcome = reconcileOpportunity(now, metadata);
    link.metadata = metadata;
    if (SALESBUILDR_OPPORTUNITY_ITEMS.some((item) => outcome.items[item].action === 'pull')) await this.stagePull(link.externalId, null);
    await this.save(link, now, outcome, { base, blocked, resolution: metadata.resolution ?? null, hash: ownedHash, sent, error: null });
    result.pushed += 1;
  }

  /** Win or lose. A refusal of a record that is closed already is settled by the read-back that follows. */
  private async close(link: SalesbuildrLink, status: 'won' | 'lost', before: OpportunitySnapshot): Promise<void> {
    try {
      await this.context.client.closeOpportunityByExt(externalIdFor(link.algaId), status);
    } catch (error) {
      const refused = error instanceof SalesbuildrError && ['rejected', 'conflict'].includes(error.code);
      if (!refused || before.status === 'open') throw error;
    }
  }

  private without(resolution: NonNullable<SalesbuildrLinkMetadata['resolution']>, items: readonly SalesbuildrOpportunityItem[]): SalesbuildrLinkMetadata['resolution'] {
    const choices = Object.fromEntries(Object.entries(resolution.choices).filter(([item]) => !items.includes(item as SalesbuildrOpportunityItem)));
    return Object.keys(choices).length ? { ...resolution, choices } : null;
  }

  private recentlyRefused(link: SalesbuildrLink, hash: string): boolean {
    const error = link.metadata.error;
    return ['error', 'conflict'].includes(link.status) && Boolean(error?.permanent) && error?.hash === hash && this.context.now() - Date.parse(error.at) < REFUSED_RETRY_MS;
  }

  // ── Bookkeeping ─────────────────────────────────────────────────────────

  private async remember(source: SalesbuildrOpportunityDto | OpportunitySnapshot): Promise<OpportunitySnapshot> {
    const snapshot = 'lossNotes' in source ? source as OpportunitySnapshot : reduceOpportunity(source as SalesbuildrOpportunityDto);
    await saveInboundSnapshot(this.context.knex, this.context.scope, {
      kind: 'opportunity', externalId: snapshot.id, source: 'poll', status: 'ignored', title: snapshot.name, snapshot, hash: opportunityHash(snapshot),
    });
    return snapshot;
  }

  private async stagePull(externalId: string, record: InboundRecord<OpportunitySnapshot> | null): Promise<void> {
    if (record?.status === 'pending_apply') return;
    // A record the web app keeps failing on is not staged again until it changes.
    if (record?.status === 'failed' && record.attempts >= MAX_INBOUND_ATTEMPTS) return;
    await updateInbound(this.context.knex, this.context.scope, 'opportunity', externalId, { status: 'pending_apply', error: null });
  }

  /** Write the evaluation's result, and nothing when the link already says it. */
  private async save(
    link: SalesbuildrLink, pair: OpportunityPair, outcome: ReconcileOutcome, extra: Partial<Record<keyof SalesbuildrLinkMetadata, unknown>>,
    /** `refused`: AlgaPSA's side is still not accepted, so the link keeps saying so. */
    options: { externalId?: string; fetchedAt?: Date; refused?: boolean } = {},
  ): Promise<boolean> {
    const { knex, scope, result } = this.context;
    const { externalId } = options;
    const merged = { ...link.metadata, ...extra } as SalesbuildrLinkMetadata;
    const state = parkedState(pair, outcome, merged, this.stamp(), new Date(options.fetchedAt ?? this.context.now()).toISOString());
    if (state.status === 'conflict') result.conflicts = (result.conflicts ?? 0) + 1;
    if (state.issue) result.issues += 1;
    const status = options.refused && state.status === 'synced' ? 'error' : state.status;
    const pulls = SALESBUILDR_OPPORTUNITY_ITEMS.some((item) => outcome.items[item].action === 'pull');
    const patch: Partial<Record<keyof SalesbuildrLinkMetadata, unknown>> = {
      ...extra, ...state.patch, issue: state.issue, ...(options.refused ? {} : { error: null }),
      // A choice waits until the web app has applied it; otherwise it has served.
      ...(pulls || !merged.resolution ? {} : { resolution: null }),
    };
    if (state.patch.conflict && merged.conflict && this.sameConflict(state.patch.conflict, merged.conflict)) delete patch.conflict;
    const same = Object.entries(patch).every(([key, value]) => payloadHash(value ?? null) === payloadHash(link.metadata[key as keyof SalesbuildrLinkMetadata] ?? null));
    if (same && link.status === status && !externalId) return false;
    await patchLink(knex, scope, link, patch, { status, externalId, syncedAt: new Date(this.context.now()) });
    Object.assign(link, { status, metadata: { ...link.metadata, ...patch }, externalId: externalId ?? link.externalId });
    return true;
  }

  /** The time of reading alone is no reason to write. */
  private sameConflict(a: NonNullable<SalesbuildrLinkMetadata['conflict']>, b: NonNullable<SalesbuildrLinkMetadata['conflict']>): boolean {
    const { remoteFetchedAt: _a, ...left } = a;
    const { remoteFetchedAt: _b, ...right } = b;
    return payloadHash(left) === payloadHash(right);
  }
}
