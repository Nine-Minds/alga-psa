/**
 * Reading what happened in Salesbuildr: webhook hints first, then a catch-up
 * poll, so a delivery that never arrived costs a delay and not an order. Every
 * record is fetched from Salesbuildr; nothing from a webhook body is used.
 *
 * Cursors move only after a complete pass, so a run that stops in between
 * reads the same window again.
 */
import type { Knex } from 'knex';
import type { SalesbuildrClient, SalesbuildrOpportunityDto, SalesbuildrQuoteDto } from './client';
import {
  SalesbuildrError,
  type SalesbuildrCursors,
  type SalesbuildrPhaseResult,
} from './contracts';
import {
  MAX_INBOUND_ATTEMPTS,
  deleteInbound,
  getInbound,
  pageInbound,
  requeueFailedInbound,
  saveInboundHint,
  saveInboundSnapshot,
  updateInbound,
  type InboundRecord,
} from './inbound';
import type { LinkScope } from './links';
import { opportunityHash, reduceOpportunity } from './opportunityReconcile';
import { quoteHash, reduceQuote } from './orderMapping';
import { saveSalesbuildrCursors, type SalesbuildrIntegration } from './repository';

const DAY_MS = 24 * 60 * 60 * 1000;
/** An approved quote that has not been ordered is looked at again for this long. */
const APPROVED_LOOKBACK_MS = 30 * DAY_MS;
/** Clock differences and late index updates in the opportunity list. */
const OPPORTUNITY_OVERLAP_MS = 60 * 60 * 1000;
/** Statuses that can never mean "ordered", whatever event names the quote. */
const NOT_ORDERED = new Set(['draft', 'sent', 'viewed', 'pending', 'approved', 'declined', 'rejected', 'expired', 'cancelled', 'canceled']);

export interface IncomingContext {
  knex: Knex;
  scope: LinkScope;
  integration: SalesbuildrIntegration;
  client: SalesbuildrClient;
  result: SalesbuildrPhaseResult;
  now: () => number;
  /** Throws when the run must stop. */
  checkpoint: () => void;
  isRunLevel: (error: unknown) => boolean;
  /** False for an error that need not keep the other kind of record from being read. */
  endsRun: (error: unknown) => boolean;
}

export class SalesbuildrIncoming {
  private cursors: SalesbuildrCursors;
  /** The stored opportunities are what Salesbuildr has now, or are not used. */
  opportunitiesRead = false;

  constructor(private readonly context: IncomingContext) {
    this.cursors = context.integration.cursors;
  }

  async run(): Promise<boolean> {
    const { intake, opportunities } = this.context.integration.settings;
    this.opportunitiesRead = !opportunities.enabled;
    if (!intake.enabled && !opportunities.enabled) return false;
    await requeueFailedInbound(this.context.knex, this.context.scope);
    let failure: unknown = null;
    if (intake.enabled) {
      const quotes = () => this.hints<SalesbuildrQuoteDto>('quote', (id) => this.context.client.getQuote(id), (quote, hint) => this.hintedQuote(quote, hint));
      try {
        await quotes();
        if (await this.approvedQuotes(intake.since)) await quotes();
      } catch (error) {
        if (this.context.endsRun(error)) throw error;
        failure = error;
      }
    }
    if (opportunities.enabled) {
      await this.hints<SalesbuildrOpportunityDto>('opportunity', (id) => this.context.client.getOpportunity(id), (opportunity) => this.storeOpportunities([opportunity], 'webhook'));
      await this.changedOpportunities();
      this.opportunitiesRead = true;
    }
    if (failure) throw failure;
    return true;
  }

  private async saveCursors(patch: Omit<SalesbuildrCursors, 'resume'>): Promise<void> {
    this.cursors = { ...this.cursors, ...patch };
    this.context.integration.cursors = this.cursors;
    await saveSalesbuildrCursors(this.context.knex, this.context.scope.tenant, this.context.integration.integration_id, patch);
  }

  private async hints<T>(kind: 'quote' | 'opportunity', fetch: (id: string) => Promise<T>, store: (record: T, hint: InboundRecord) => Promise<void>): Promise<void> {
    const { knex, scope, result } = this.context;
    for (let cursor: string | null = null; ;) {
      const waiting: InboundRecord[] = await pageInbound(knex, scope, kind, ['pending_fetch'], cursor);
      if (waiting.length === 0) return;
      for (const hint of waiting) {
        this.context.checkpoint();
        result.checked += 1;
        try {
          await store(await fetch(hint.externalId), hint);
        } catch (error) {
          if (this.context.isRunLevel(error)) throw error;
          const failure = error as SalesbuildrError;
          if (failure.code === 'not_found') {
            // Deleted since, or an id that never existed.
            await deleteInbound(knex, scope, kind, hint.externalId);
            continue;
          }
          result.failed += 1;
          const attempts = hint.attempts + 1;
          await updateInbound(knex, scope, kind, hint.externalId, {
            attempts,
            ...(attempts >= MAX_INBOUND_ATTEMPTS ? { status: 'failed' as const, processed: true } : {}),
            error: { code: 'fetch_failed', detail: failure.vendorDetail ?? null, at: new Date(this.context.now()).toISOString() },
          });
        }
      }
      cursor = waiting[waiting.length - 1].externalId;
    }
  }

  // ── Quotes ──────────────────────────────────────────────────────────────

  private isOrdered(status: string | null | undefined): boolean {
    const value = status?.trim().toLowerCase();
    return Boolean(value) && (value === 'ordered' || (this.cursors.orderedStatuses ?? []).includes(value!));
  }

  private async hintedQuote(quote: SalesbuildrQuoteDto, hint: InboundRecord): Promise<void> {
    const { knex, scope } = this.context;
    const status = quote.status?.trim().toLowerCase() ?? '';
    // The order may be off again by now, so a status that says otherwise beats the event.
    const saidOrdered = hint.lastEvent === 'quote.ordered' && !NOT_ORDERED.has(status);
    if (!this.isOrdered(status) && saidOrdered && status) {
      // The document names no quote statuses; this is what "ordered" is called here.
      await this.saveCursors({ orderedStatuses: [...this.cursors.orderedStatuses ?? [], status].slice(-10) });
    }
    // The record says ordered, or the event did and the approval is really there.
    if (!quote.deletedAt && (this.isOrdered(status) || (saidOrdered && Boolean(quote.approvedAt)))) {
      const snapshot = reduceQuote(quote);
      await saveInboundSnapshot(knex, scope, {
        kind: 'quote', externalId: quote.id, source: hint.source, status: 'pending_apply',
        externalNumber: snapshot.number, title: snapshot.title, snapshot, hash: quoteHash(snapshot), attempts: hint.attempts,
      });
      this.context.result.created += 1;
    } else if (hint.snapshot) {
      await updateInbound(knex, scope, 'quote', quote.id, { status: 'ignored', error: null });
    } else {
      await deleteInbound(knex, scope, 'quote', quote.id);
    }
  }

  /**
   * Quotes approved in the window. One that is approved but not ordered holds
   * the window open, because the order comes later and carries no date. Returns
   * whether it found orders to read.
   */
  private async approvedQuotes(since: string | null): Promise<boolean> {
    const { client, knex, scope, now, result } = this.context;
    this.context.checkpoint();
    const startedAt = now();
    const start = Date.parse(this.cursors.incoming?.approvedFrom ?? '') - DAY_MS;
    const from = Math.max(Number.isFinite(start) ? start : 0, Date.parse(since ?? '') || startedAt);
    const quotes = await client.listApprovedQuotes(new Date(Math.min(from, startedAt)), new Date(startedAt));
    result.checked += quotes.length;
    const ordered = quotes.filter((quote) => this.isOrdered(quote.status) && !quote.deletedAt);
    const known = await getInbound(knex, scope, 'quote', ordered.map((quote) => quote.id));
    const missed = ordered.filter((quote) => !known.has(quote.id));
    for (const { id } of missed) await saveInboundHint(knex, scope, { kind: 'quote', externalId: id, source: 'poll', event: null });
    const openApprovals = quotes.filter((quote) => !this.isOrdered(quote.status) && !quote.deletedAt)
      .map((quote) => Date.parse(quote.approvedAt ?? '')).filter(Number.isFinite);
    const next = Math.max(Math.min(startedAt, ...openApprovals), startedAt - APPROVED_LOOKBACK_MS);
    await this.saveCursors({ incoming: { ...this.cursors.incoming, approvedFrom: new Date(next).toISOString() } });
    return missed.length > 0;
  }

  // ── Opportunities ───────────────────────────────────────────────────────

  private async storeOpportunities(opportunities: readonly SalesbuildrOpportunityDto[], source: 'webhook' | 'poll'): Promise<void> {
    const { knex, scope, result } = this.context;
    const known = await getInbound(knex, scope, 'opportunity', opportunities.map((opportunity) => opportunity.id));
    for (const opportunity of opportunities) {
      const snapshot = reduceOpportunity(opportunity);
      const hash = opportunityHash(snapshot);
      const existing = known.get(opportunity.id);
      if (existing?.snapshotHash === hash) {
        if (existing.status === 'pending_fetch') await updateInbound(knex, scope, 'opportunity', opportunity.id, { status: 'ignored', error: null, attempts: 0 });
        continue;
      }
      // `ignored` until the opportunity phase finds something to do with it.
      await saveInboundSnapshot(knex, scope, { kind: 'opportunity', externalId: opportunity.id, source, status: 'ignored', title: snapshot.name, snapshot, hash });
      result.created += 1;
    }
  }

  /**
   * Newest first until the last complete read is reached. The order is checked
   * on every page: a list that is not sorted, or has no dates, is read whole.
   */
  private async changedOpportunities(): Promise<void> {
    const { client, result } = this.context;
    const last = Date.parse(this.cursors.incoming?.opportunitiesFrom ?? '');
    let newest = Number.isFinite(last) ? last : 0;
    const changedAt = (opportunity: SalesbuildrOpportunityDto) => Date.parse(opportunity.updatedAt ?? '');
    let whole = !Number.isFinite(last);
    if (!whole) {
      const until = last - OPPORTUNITY_OVERLAP_MS;
      let previous = Infinity;
      const seen = new Set<string>();
      for (let from = 0; ;) {
        this.context.checkpoint();
        const page = await client.listOpportunityPage(from);
        const fresh = page.filter((opportunity) => !seen.has(opportunity.id));
        if (fresh.length === 0) break;
        fresh.forEach((opportunity) => seen.add(opportunity.id));
        const times = page.map(changedAt);
        if (times.some((time, index) => !Number.isFinite(time) || time > (index ? times[index - 1] : previous))) { whole = true; break; }
        previous = times[times.length - 1];
        result.checked += fresh.length;
        newest = Math.max(newest, ...times);
        await this.storeOpportunities(fresh.filter((opportunity) => changedAt(opportunity) >= until), 'poll');
        if (previous < until) break;
        from += page.length;
      }
    }
    if (whole) {
      this.context.checkpoint();
      const all = await client.listOpportunities({ sort: '-updatedDate' });
      result.checked += all.length;
      for (let offset = 0; offset < all.length; offset += 200) await this.storeOpportunities(all.slice(offset, offset + 200), 'poll');
      newest = Math.max(newest, ...all.map(changedAt).filter(Number.isFinite));
    }
    if (newest > 0 && newest !== last) {
      await this.saveCursors({ incoming: { ...this.cursors.incoming, opportunitiesFrom: new Date(newest).toISOString() } });
    }
  }
}
