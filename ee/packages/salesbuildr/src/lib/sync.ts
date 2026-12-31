/**
 * One Salesbuildr sync run: what happened in Salesbuildr is read first, then
 * clients, contacts, opportunities, products and stock are sent, and imported
 * orders are reported back.
 *
 * Every run compares everything in scope: it builds each payload from a page of
 * rows, hashes it, and touches neither Salesbuildr nor the database when the
 * hash equals the one stored on the link. A price that takes effect by date, an
 * address or an average cost never moves the parent row's `updated_at`, so a
 * full compare is what catches them. The cursor exists only to resume a run
 * that ran out of time or rate limit.
 *
 * A record Salesbuildr refuses keeps its error and does not stop the others.
 * Authentication, rate-limit and connectivity failures stop the run. A phase
 * that reads or reports orders and opportunities fails alone: the catalog sync
 * goes on, and the run still ends as failed.
 */
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { getEffectiveTenantDefaultCurrency } from '@alga-psa/billing/lib/catalog/tenantDefaultCurrency';
import { todayCalendarDate } from '@alga-psa/billing/lib/catalog/serviceCatalogPricing';
import { availableQuantity } from '@alga-psa/shared/lib/inventory/stockMovements';
import type { SalesbuildrClient, SalesbuildrContact, SalesbuildrInventory } from './client';
import {
  SALESBUILDR_EVERY_RUN_PHASES,
  SALESBUILDR_PHASES,
  SalesbuildrError,
  SalesbuildrSyncInterruptedError,
  externalIdFor,
  type SalesbuildrEntity,
  type SalesbuildrErrorCode,
  type SalesbuildrLastResults,
  type SalesbuildrLinkMetadata,
  type SalesbuildrPhase,
  type SalesbuildrPhaseResult,
  type SalesbuildrRecordStatus,
  type SalesbuildrResumeCursor,
} from './contracts';
import { SalesbuildrIncoming } from './incoming';
import {
  deleteUnlinkedRows,
  getLinks,
  getTakenExternalIds,
  insertLinks,
  isLinked,
  markBatchAttempted,
  pageLinks,
  patchLink,
  updateLink,
  type LinkScope,
  type NewLink,
  type SalesbuildrLink,
} from './links';
import {
  indexCompanies,
  indexContacts,
  indexProducts,
  matchCompany,
  matchContact,
  matchProduct,
  type Candidate,
} from './matching';
import {
  buildCompanyPayload,
  buildContactPayload,
  buildInventories,
  buildProductPayload,
  mergeDeliveryAddresses,
  payloadHash,
  stockCost,
  toWire,
  type CatalogRow,
  type Payload,
} from './payloads';
import { SalesbuildrOpportunitySync } from './opportunitySync';
import { reportOrders } from './orderReport';
import type { SalesbuildrIntegration } from './repository';
import {
  SOURCE_PAGE_SIZE,
  activeClientIds,
  catalogIdsInScope,
  effectiveRates,
  existingContactIds,
  inventorySettings,
  locationsByClient,
  ownStockLocations,
  pageCatalog,
  pageClients,
  pageContacts,
  phonesByContact,
  publishedPriceBookIds,
  sourceIdsByClient,
  stockLevelsByService,
} from './sources';

const BATCH_LIMIT = 100;
/** Below this many new products a batch saves nothing over the idempotent upsert. */
const BATCH_MINIMUM = 5;
/** A refused record is sent again after this long even if nothing changed. */
const REFUSED_RETRY_MS = 24 * 60 * 60 * 1000;
const MAX_CONSECUTIVE_OUTAGES = 5;
const DELISTED_HASH = 'delisted';

export interface SyncRunInput {
  knex: Knex;
  integration: SalesbuildrIntegration;
  client: SalesbuildrClient;
  /** Epoch ms after which the run stops and leaves a cursor. */
  deadline: number;
  signal?: AbortSignal;
  now?: () => number;
  /** Only what Salesbuildr sent and opportunities: a webhook does not compare the whole catalog. */
  inboundOnly?: boolean;
}

export interface SyncRunOutcome {
  status: 'completed' | 'partial' | 'failed';
  errorCode: SalesbuildrErrorCode | null;
  resume: SalesbuildrResumeCursor | null;
  results: SalesbuildrLastResults;
}

class BudgetExhausted extends Error {}

/** Errors that say nothing about one record and so end the run. */
export function isRunLevel(error: unknown): boolean {
  if (!(error instanceof SalesbuildrError)) return true;
  return ['unauthorized', 'forbidden', 'rate_limited', 'address_refused', 'cancelled', 'invalid_host', 'missing_api_key'].includes(error.code);
}

/** Errors after which no request of this run can succeed, or none should be made. */
function endsRun(error: unknown): boolean {
  if (error instanceof BudgetExhausted || error instanceof SalesbuildrSyncInterruptedError) return true;
  return error instanceof SalesbuildrError
    && ['unauthorized', 'rate_limited', 'address_refused', 'cancelled', 'invalid_host', 'missing_api_key'].includes(error.code);
}

/** The fields a contact update requires, as Salesbuildr currently holds them. */
function contactFields(contact: SalesbuildrContact): Payload {
  return {
    firstName: contact.firstName ?? '', middleName: contact.middleName ?? '', lastName: contact.lastName ?? '',
    email: contact.email ?? '', phone: contact.phone ?? '', mobilePhone: contact.mobilePhone ?? '',
    companyId: contact.companyId ?? '', companyExtId: contact.companyExtId ?? '',
  };
}

export class SalesbuildrSyncRun {
  private readonly knex: Knex;
  private readonly tenant: string;
  private readonly client: SalesbuildrClient;
  private readonly integration: SalesbuildrIntegration;
  private readonly scope: LinkScope;
  private readonly now: () => number;
  private readonly setupDone: boolean;
  private outages = 0;
  private result!: SalesbuildrPhaseResult;
  /** This run could not read opportunities, so what is stored of them may be out of date. */
  private opportunitiesUnread = false;
  /** Where the next run starts if this one stops now; read by the heartbeat. */
  resume: SalesbuildrResumeCursor | null;

  constructor(private readonly input: SyncRunInput) {
    this.knex = input.knex;
    this.integration = input.integration;
    this.tenant = input.integration.tenant;
    this.client = input.client;
    this.scope = { tenant: this.tenant, realm: input.integration.host };
    this.now = input.now ?? Date.now;
    this.setupDone = Boolean(input.integration.setup_completed_at);
    this.resume = input.integration.resume;
    this.client.deadline = input.deadline;
    this.client.signal = input.signal;
  }

  async run(): Promise<SyncRunOutcome> {
    const results: SalesbuildrLastResults = { ...this.integration.last_results };
    const resumable = SALESBUILDR_PHASES.filter((phase) => !SALESBUILDR_EVERY_RUN_PHASES.includes(phase));
    const start = this.integration.resume;
    const firstPhase = start ? Math.max(0, resumable.indexOf(start.phase)) : 0;
    const due = this.input.inboundOnly ? [] : resumable.slice(firstPhase);
    let failedAlone: SalesbuildrErrorCode | null = null;
    for (const phase of SALESBUILDR_PHASES.filter((candidate) => SALESBUILDR_EVERY_RUN_PHASES.includes(candidate) || due.includes(candidate))) {
      // An old copy would hide a change made in Salesbuildr, and the push would overwrite it.
      if (phase === 'opportunity' && this.opportunitiesUnread) continue;
      const afterId = start && start.phase === phase ? start.afterId : null;
      // Until a comparing phase starts, stopping leaves the cursor where the last run left it.
      if (due.includes(phase)) this.resume = { phase, afterId };
      const startedAt = this.now();
      this.result = { at: '', outcome: 'ok', checked: 0, pushed: 0, created: 0, unchanged: 0, failed: 0, issues: 0, conflicts: 0, durationMs: 0 };
      const close = (outcome: SalesbuildrPhaseResult['outcome'], errorCode?: SalesbuildrErrorCode) => {
        results[phase] = {
          ...this.result, outcome, at: new Date(this.now()).toISOString(), durationMs: this.now() - startedAt,
          ...(errorCode ? { errorCode } : {}),
        };
      };
      try {
        const ran = await this.runPhase(phase, afterId);
        close(ran ? 'ok' : 'skipped');
        if (due.includes(phase)) {
          const next = due[due.indexOf(phase) + 1];
          this.resume = next ? { phase: next, afterId: null } : null;
        }
      } catch (error) {
        if (error instanceof SalesbuildrSyncInterruptedError || this.input.signal?.aborted
          || (error instanceof SalesbuildrError && error.code === 'cancelled')) {
          throw error instanceof SalesbuildrSyncInterruptedError ? error : new SalesbuildrSyncInterruptedError();
        }
        if (error instanceof BudgetExhausted || (error instanceof SalesbuildrError && error.code === 'rate_limited')) {
          const code = error instanceof SalesbuildrError ? error.code : undefined;
          close('partial', code);
          return { status: failedAlone ? 'failed' : 'partial', errorCode: failedAlone ?? code ?? null, resume: this.resume, results };
        }
        if (SALESBUILDR_EVERY_RUN_PHASES.includes(phase) && !endsRun(error)) {
          const code = error instanceof SalesbuildrError ? error.code : 'internal';
          logger.warn('[salesbuildr-sync] phase failed; the others go on', { tenantId: this.tenant, phase, error: error instanceof Error ? error.message : String(error) });
          close('failed', code);
          failedAlone ??= code;
          continue;
        }
        if (!(error instanceof SalesbuildrError)) throw error;
        close('failed', error.code);
        return { status: 'failed', errorCode: error.code, resume: this.resume, results };
      }
    }
    return { status: failedAlone ? 'failed' : 'completed', errorCode: failedAlone, resume: this.resume, results };
  }

  private async runPhase(phase: SalesbuildrPhase, afterId: string | null): Promise<boolean> {
    if (SALESBUILDR_EVERY_RUN_PHASES.includes(phase)) {
      // Nothing is imported or matched before the first review of clients and products.
      if (!this.setupDone) return false;
      const checkpoint = () => this.checkpoint();
      const context = { knex: this.knex, scope: this.scope, integration: this.integration, client: this.client, result: this.result, now: this.now, checkpoint, isRunLevel };
      if (phase === 'incoming') {
        const incoming = new SalesbuildrIncoming({ ...context, endsRun });
        try {
          return await incoming.run();
        } finally {
          this.opportunitiesUnread = !incoming.opportunitiesRead;
        }
      }
      if (phase === 'report') return reportOrders(context);
      return new SalesbuildrOpportunitySync({
        ...context,
        linksFor: (rows, idOf, propose) => this.linksFor('opportunity', rows, idOf, propose),
        attempt: (link, hash, work) => this.attempt(link, hash, work, 'opportunity'),
        sweep: (inScope, retire) => this.sweep('opportunity', inScope, retire),
      }).run();
    }
    if (phase === 'client') return this.clients(afterId);
    if (phase === 'contact') return this.contacts(afterId);
    if (phase === 'service') return this.catalog(afterId);
    return this.stock(afterId);
  }

  /** Between records: stop when cancelled or out of time. */
  private checkpoint(): void {
    if (this.input.signal?.aborted) throw new SalesbuildrSyncInterruptedError();
    if (this.now() > this.input.deadline) throw new BudgetExhausted();
  }

  // ── Record outcomes ─────────────────────────────────────────────────────

  private async saveSuccess(link: SalesbuildrLink, patch: {
    externalId?: string; hash: string; sent: string[]; status: SalesbuildrRecordStatus; extra?: Partial<SalesbuildrLinkMetadata>;
  }): Promise<void> {
    const metadata: SalesbuildrLinkMetadata = {
      ...link.metadata, hash: patch.hash, sent: patch.sent, error: null, issue: null, batchAttempted: undefined, candidates: undefined, ...patch.extra,
    };
    await updateLink(this.knex, this.scope, link.id, {
      externalId: patch.externalId, status: patch.status, metadata, syncedAt: new Date(this.now()),
    });
    Object.assign(link, { externalId: patch.externalId ?? link.externalId, status: patch.status, metadata });
  }

  /**
   * Run one record's request. A refusal is written to the link and swallowed;
   * a run-level error, or the fifth outage in a row, is thrown.
   */
  private async attempt(link: SalesbuildrLink, hash: string, work: () => Promise<void>, entity?: SalesbuildrEntity): Promise<void> {
    try {
      if (entity && link.metadata.releaseId) await this.releaseIdentifier(entity, link, link.metadata.releaseId);
      await work();
      this.outages = 0;
    } catch (error) {
      if (isRunLevel(error)) throw error;
      const failure = error as SalesbuildrError;
      const outage = failure.code === 'unavailable';
      this.outages = outage ? this.outages + 1 : 0;
      if (this.outages >= MAX_CONSECUTIVE_OUTAGES) throw failure;
      const reason: SalesbuildrLinkMetadata['error'] = {
        code: failure.code, status: failure.status, message: failure.message.slice(0, 240),
        ...(failure.vendorDetail ? { detail: failure.vendorDetail.slice(0, 240) } : {}),
        at: new Date(this.now()).toISOString(), hash, permanent: !failure.retryable,
      };
      await patchLink(this.knex, this.scope, link, { error: reason }, { status: 'error' });
      Object.assign(link, { status: 'error', metadata: { ...link.metadata, error: reason } });
      this.result.failed += 1;
    }
  }

  /**
   * The admin moved this record to another Salesbuildr record. Our identifier
   * is still on the old one, where the upsert route would find it, so it is
   * replaced there by a retired value before the new link is written.
   */
  private async releaseIdentifier(entity: SalesbuildrEntity, link: SalesbuildrLink, oldId: string): Promise<void> {
    const externalIdentifier = `released-${oldId}`;
    try {
      if (entity === 'service') {
        await this.client.updateProduct(oldId, { externalIdentifier });
      } else if (entity === 'opportunity') {
        await this.client.updateOpportunity(oldId, { externalIdentifier });
      } else if (entity === 'contact') {
        const old = await this.client.getContact(oldId);
        await this.client.updateContact(oldId, { ...contactFields(old), isActive: !old.deleted, externalIdentifier });
      } else {
        const old = await this.client.getCompany(oldId);
        await this.client.updateCompany(oldId, {
          name: old.name ?? '', type: typeof old.type === 'string' && old.type ? old.type : 'customer',
          number: `RELEASED-${oldId}`.slice(0, 40), externalIdentifier,
        });
      }
    } catch (error) {
      if (!(error instanceof SalesbuildrError && error.code === 'not_found')) throw error;
    }
    const metadata = { ...link.metadata, releaseId: undefined };
    await updateLink(this.knex, this.scope, link.id, { metadata });
    link.metadata = metadata;
  }

  /** Already accepted, or refused recently with exactly this content. */
  private isSettled(link: SalesbuildrLink, hash: string): boolean {
    if (link.status === 'synced' || link.status === 'inactive') return link.metadata.hash === hash;
    const error = link.metadata.error;
    return link.status === 'error' && Boolean(error?.permanent) && error?.hash === hash
      && this.now() - Date.parse(error.at) < REFUSED_RETRY_MS;
  }

  /** Record why a record cannot be sent, writing only when the reason is new. */
  private async saveIssue(link: SalesbuildrLink, issue: string): Promise<void> {
    this.result.issues += 1;
    if (link.status === 'error' && link.metadata.issue === issue) return;
    const metadata = { ...link.metadata, issue, error: null };
    await updateLink(this.knex, this.scope, link.id, { status: 'error', metadata });
    Object.assign(link, { status: 'error', metadata });
  }

  /** True when the admin, or the unfinished first review, holds this record back. */
  private isHeld(link: SalesbuildrLink): boolean {
    return !this.setupDone || link.status === 'excluded' || link.status === 'proposed';
  }

  private proposal(algaId: string, name: string, candidates: Candidate[]): NewLink {
    return {
      algaId,
      status: candidates.length > 0 ? 'proposed' : 'create',
      metadata: { name, ...(candidates.length > 0 ? { candidates, matchSource: candidates[0].source } : {}) },
    };
  }

  /** Links for one page, after adding a row for every record that had none. */
  private async linksFor<T>(
    entity: SalesbuildrEntity,
    rows: readonly T[],
    idOf: (row: T) => string,
    propose: (missing: T[]) => Promise<NewLink[]>,
  ): Promise<Map<string, SalesbuildrLink>> {
    const ids = rows.map(idOf);
    const links = await getLinks(this.knex, this.scope, entity, ids);
    const missing = rows.filter((row) => !links.has(idOf(row)));
    if (missing.length === 0) return links;
    const proposals = await propose(missing);
    if (proposals.length === 0) return links;
    await insertLinks(this.knex, this.scope, entity, proposals);
    const added = await getLinks(this.knex, this.scope, entity, proposals.map((proposal) => proposal.algaId));
    return new Map([...links, ...added]);
  }

  private moveCursor(phase: SalesbuildrPhase, afterId: string): void {
    this.resume = { phase, afterId };
  }

  // ── Clients ─────────────────────────────────────────────────────────────

  private async clients(afterId: string | null): Promise<boolean> {
    let index: ReturnType<typeof indexCompanies> | null = null;
    let taken: Set<string> | null = null;
    for (let cursor = afterId; ;) {
      this.checkpoint();
      const rows = await pageClients(this.knex, this.tenant, cursor);
      if (rows.length === 0) break;
      const ids = rows.map((row) => row.client_id);
      const links = await this.linksFor('client', rows, (row) => row.client_id, async (missing) => {
        index ??= indexCompanies(await this.client.listCompanies({ sort: '+name' }));
        taken ??= await getTakenExternalIds(this.knex, this.scope, 'client');
        const sources = await sourceIdsByClient(this.knex, this.tenant, missing.map((row) => row.client_id));
        return missing.map((row) => this.proposal(row.client_id, row.client_name,
          matchCompany({ name: row.client_name, sourceIds: sources.get(row.client_id) ?? [] }, index!, taken!)));
      });
      const locations = await locationsByClient(this.knex, this.tenant, ids);
      for (const row of rows) {
        this.result.checked += 1;
        const link = links.get(row.client_id);
        if (!link || this.isHeld(link)) continue;
        const payload = buildCompanyPayload(row, locations.get(row.client_id) ?? []);
        const hash = payloadHash(payload);
        if (this.isSettled(link, hash)) { this.result.unchanged += 1; continue; }
        this.checkpoint();
        await this.attempt(link, hash, () => this.pushCompany(link, payload, hash), 'client');
      }
      cursor = ids[ids.length - 1];
      this.moveCursor('client', cursor);
      if (rows.length < SOURCE_PAGE_SIZE) break;
    }
    await this.sweep('client', (ids) => activeClientIds(this.knex, this.tenant, ids));
    return true;
  }

  private async pushCompany(link: SalesbuildrLink, payload: Payload, hash: string): Promise<void> {
    const { body, sent } = toWire(payload, link.metadata.sent);
    if (isLinked(link)) {
      // Addresses someone typed in Salesbuildr are read first and kept.
      const current = await this.client.getCompany(link.externalId);
      await this.client.updateCompany(link.externalId, {
        ...body,
        deliveryAddresses: mergeDeliveryAddresses(payload.deliveryAddresses as Array<Record<string, unknown>>, current?.deliveryAddresses),
      });
      await this.saveSuccess(link, { hash, sent, status: 'synced' });
    } else {
      const company = await this.client.upsertCompanyByExt(externalIdFor(link.algaId), body);
      if (!company?.id) throw new SalesbuildrError('bad_response', 'Salesbuildr did not return an id for the company.');
      await this.saveSuccess(link, { externalId: company.id, hash, sent, status: 'synced', extra: { matchSource: 'created' } });
      this.result.created += 1;
    }
    this.result.pushed += 1;
  }

  // ── Contacts ────────────────────────────────────────────────────────────

  private async contacts(afterId: string | null): Promise<boolean> {
    // Contacts hang off linked companies, and none is final before the review.
    if (!this.setupDone) return false;
    let index: ReturnType<typeof indexContacts> | null = null;
    let taken: Set<string> | null = null;
    for (let cursor = afterId; ;) {
      this.checkpoint();
      const rows = await pageContacts(this.knex, this.tenant, cursor);
      if (rows.length === 0) break;
      const ids = rows.map((row) => row.contact_name_id);
      const clientIds = [...new Set(rows.map((row) => row.client_id!))];
      const [active, clientLinks] = [
        await activeClientIds(this.knex, this.tenant, clientIds),
        await getLinks(this.knex, this.scope, 'client', clientIds),
      ];
      const companyOf = (clientId: string): string | null => {
        const link = clientLinks.get(clientId);
        return active.has(clientId) && link && isLinked(link) && link.status !== 'excluded' ? link.externalId : null;
      };
      const reachable = rows.filter((row) => companyOf(row.client_id!) !== null);
      const links = await this.linksFor('contact', reachable, (row) => row.contact_name_id, async (missing) => {
        // A contact that is already inactive is not worth creating.
        const wanted = missing.filter((row) => row.is_inactive !== true);
        if (wanted.length === 0) return [];
        index ??= indexContacts(await this.client.listContacts({ sort: '+name' }));
        taken ??= await getTakenExternalIds(this.knex, this.scope, 'contact');
        return wanted.map((row) => this.proposal(row.contact_name_id, row.full_name ?? row.email ?? '',
          matchContact({ email: row.email, companyId: companyOf(row.client_id!)! }, index!, taken!)));
      });
      const phones = await phonesByContact(this.knex, this.tenant, reachable.map((row) => row.contact_name_id));
      const retired: string[] = [];
      for (const row of reachable) {
        this.result.checked += 1;
        const link = links.get(row.contact_name_id);
        if (link && row.is_inactive && !isLinked(link) && link.status !== 'excluded') { retired.push(row.contact_name_id); continue; }
        if (!link || this.isHeld(link)) continue;
        const payload = buildContactPayload(row, phones.get(row.contact_name_id) ?? [], companyOf(row.client_id!)!);
        const hash = payloadHash(payload);
        if (this.isSettled(link, hash)) { this.result.unchanged += 1; continue; }
        this.checkpoint();
        await this.attempt(link, hash, () => this.pushContact(link, payload, hash), 'contact');
      }
      await deleteUnlinkedRows(this.knex, this.scope, 'contact', retired);
      cursor = ids[ids.length - 1];
      this.moveCursor('contact', cursor);
      if (rows.length < SOURCE_PAGE_SIZE) break;
    }
    await this.sweep('contact', (ids) => existingContactIds(this.knex, this.tenant, ids), (link) => this.deactivateDeletedContact(link));
    return true;
  }

  private async pushContact(link: SalesbuildrLink, payload: Payload, hash: string): Promise<void> {
    const active = payload.isActive === true;
    const status = active ? 'synced' : 'inactive';
    const extra = { delisted: active ? undefined : true };
    if (isLinked(link)) {
      await this.client.updateContact(link.externalId, payload);
      await this.saveSuccess(link, { hash, sent: [], status, extra });
    } else {
      const ext = externalIdFor(link.algaId);
      // The upsert route takes the identifier from its path, not its body.
      const { externalIdentifier: _identifier, ...body } = payload;
      const written = await this.client.upsertContactByExt(ext, body);
      // The spec documents no response body for contact writes; read it back.
      const id = written?.id ?? (await this.client.getContactByExt(ext))?.id;
      if (!id) throw new SalesbuildrError('bad_response', 'Salesbuildr did not return an id for the contact.');
      await this.saveSuccess(link, { externalId: id, hash, sent: [], status, extra: { ...extra, matchSource: 'created' } });
      this.result.created += 1;
    }
    this.result.pushed += 1;
  }

  /** AlgaPSA no longer holds the contact's fields, so Salesbuildr's own are written back. */
  private async deactivateDeletedContact(link: SalesbuildrLink): Promise<void> {
    if (link.status === 'excluded') return;
    const hash = DELISTED_HASH;
    if (this.isSettled(link, hash)) return;
    await this.attempt(link, hash, async () => {
      let current;
      try {
        current = await this.client.getContact(link.externalId);
      } catch (error) {
        if (!(error instanceof SalesbuildrError && error.code === 'not_found')) throw error;
      }
      if (current && !current.deleted) {
        await this.client.updateContact(link.externalId, {
          ...contactFields(current), isActive: false, externalIdentifier: externalIdFor(link.algaId),
        });
        this.result.pushed += 1;
      }
      await this.saveSuccess(link, { hash, sent: [], status: 'inactive', extra: { delisted: true } });
    });
  }

  // ── Products (and services, when enabled) ───────────────────────────────

  private async catalog(afterId: string | null): Promise<boolean> {
    const { settings } = this.integration;
    const currency = await getEffectiveTenantDefaultCurrency(this.knex, this.tenant);
    const today = todayCalendarDate();
    const publishedBooks = await publishedPriceBookIds(this.knex, this.tenant);
    let index: ReturnType<typeof indexProducts> | null = null;
    let taken: Set<string> | null = null;
    for (let cursor = afterId; ;) {
      this.checkpoint();
      const rows = await pageCatalog(this.knex, this.tenant, settings.includeServices, cursor);
      if (rows.length === 0) break;
      const ids = rows.map((row) => row.service_id);
      const links = await this.linksFor('service', rows, (row) => row.service_id, async (missing) => {
        const wanted = missing.filter((row) => row.is_active);
        if (wanted.length === 0) return [];
        index ??= indexProducts(await this.client.listProducts({ sort: '+name' }));
        taken ??= await getTakenExternalIds(this.knex, this.scope, 'service');
        return wanted.map((row) => this.proposal(row.service_id, row.service_name, matchProduct(row.sku, index!, taken!)));
      });
      const rates = await effectiveRates(this.knex, this.tenant, rows, { currency, today, publishedBooks });
      const inventory = await inventorySettings(this.knex, this.tenant, ids);
      const creations: Array<{ link: SalesbuildrLink; payload: Payload; hash: string }> = [];
      const retired: string[] = [];
      for (const row of rows) {
        this.result.checked += 1;
        const link = links.get(row.service_id);
        if (link && !row.is_active && !isLinked(link) && link.status !== 'excluded') { retired.push(row.service_id); continue; }
        if (!link || this.isHeld(link)) continue;
        if (!row.is_active) { await this.delist(link); continue; }
        const payload = this.productPayload(row, link, rates.get(row.service_id) ?? null, currency, inventory.get(row.service_id)?.is_serialized === true);
        if (payload.price === null) {
          // Never sent as 0: a linked product is unlisted until it has a price.
          await this.delist(link, 'no_price');
          continue;
        }
        if (!isLinked(link) && !payload.categoryId) { await this.saveIssue(link, 'no_category'); continue; }
        const hash = payloadHash(payload);
        if (this.isSettled(link, hash)) { this.result.unchanged += 1; continue; }
        if (!isLinked(link) && !link.metadata.batchAttempted && !link.metadata.releaseId && link.status === 'create') {
          creations.push({ link, payload, hash });
          continue;
        }
        this.checkpoint();
        await this.attempt(link, hash, () => this.pushProduct(link, payload, hash), 'service');
      }
      await deleteUnlinkedRows(this.knex, this.scope, 'service', retired);
      await this.createProducts(creations);
      cursor = ids[ids.length - 1];
      this.moveCursor('service', cursor);
      if (rows.length < SOURCE_PAGE_SIZE) break;
    }
    await this.sweep('service', (ids) => catalogIdsInScope(this.knex, this.tenant, settings.includeServices, ids), (link) => this.delist(link));
    return true;
  }

  private productPayload(row: CatalogRow, link: SalesbuildrLink, rate: number | null, currency: string, isSerialized: boolean): Payload {
    const { settings } = this.integration;
    const source = link.metadata.matchSource;
    return buildProductPayload(row, {
      currency,
      rate,
      isSerialized,
      categoryId: (row.category_id && settings.categoryMap[row.category_id]) || settings.defaultCategoryId,
      // A product matched on another field keeps its own manufacturer number.
      sendMpn: !isLinked(link) || source === 'mpn' || source === 'created',
    });
  }

  private async pushProduct(link: SalesbuildrLink, payload: Payload, hash: string): Promise<void> {
    const { body, sent } = toWire(payload, link.metadata.sent);
    const extra = { delisted: undefined };
    if (isLinked(link)) {
      // `listed` is only ours to set back when we were the one who cleared it.
      await this.client.updateProduct(link.externalId, { ...body, ...(link.metadata.delisted ? { listed: true } : {}) });
      await this.saveSuccess(link, { hash, sent, status: 'synced', extra });
    } else {
      const product = await this.client.upsertProductByExt(externalIdFor(link.algaId), { ...body, listed: true });
      if (!product?.id) throw new SalesbuildrError('bad_response', 'Salesbuildr did not return an id for the product.');
      await this.saveSuccess(link, { externalId: product.id, hash, sent, status: 'synced', extra: { ...extra, matchSource: 'created' } });
      this.result.created += 1;
    }
    this.result.pushed += 1;
  }

  /**
   * First load: up to 100 products per request. The rows are marked before the
   * request leaves, so if its outcome is never learned the next run uses the
   * upsert route for them and cannot create a duplicate.
   */
  private async createProducts(creations: ReadonlyArray<{ link: SalesbuildrLink; payload: Payload; hash: string }>): Promise<void> {
    const one = async ({ link, payload, hash }: (typeof creations)[number]) => {
      this.checkpoint();
      await this.attempt(link, hash, () => this.pushProduct(link, payload, hash), 'service');
    };
    if (creations.length < BATCH_MINIMUM) {
      for (const creation of creations) await one(creation);
      return;
    }
    for (let offset = 0; offset < creations.length; offset += BATCH_LIMIT) {
      this.checkpoint();
      const chunk = creations.slice(offset, offset + BATCH_LIMIT);
      await markBatchAttempted(this.knex, this.scope, chunk.map(({ link }) => link.id));
      for (const { link } of chunk) link.metadata = { ...link.metadata, batchAttempted: true };
      const wires = chunk.map(({ payload }) => toWire(payload));
      let products: Array<{ id: string; externalIdentifier?: string | null }>;
      try {
        const response = await this.client.batchCreateProducts(wires.map(({ body }) => ({ ...body, listed: true })));
        products = response?.products ?? [];
        this.outages = 0;
      } catch (error) {
        if (isRunLevel(error)) throw error;
        // One bad product refuses the whole batch, and an unknown outcome must
        // not be repeated: the upsert route is safe for both.
        for (const creation of chunk) await one(creation);
        continue;
      }
      const idByExternal = new Map(products.map((product) => [product.externalIdentifier, product.id]));
      for (const [position, creation] of chunk.entries()) {
        const id = idByExternal.get(externalIdFor(creation.link.algaId));
        if (!id) { await one(creation); continue; }
        await this.saveSuccess(creation.link, {
          externalId: id, hash: creation.hash, sent: wires[position].sent, status: 'synced', extra: { matchSource: 'created', delisted: undefined },
        });
        this.result.created += 1;
        this.result.pushed += 1;
      }
    }
  }

  /**
   * `listed: false` once. A product that was never created is only reported, and
   * so is one AlgaPSA made from an order and has not sent yet: it is Salesbuildr's
   * own product, and that AlgaPSA has no price for it is no reason to take it off sale.
   */
  private async delist(link: SalesbuildrLink, issue?: string): Promise<void> {
    if (link.status === 'excluded') return;
    const fromOrder = isLinked(link) && link.metadata.matchSource === 'order' && !link.metadata.hash;
    if (!isLinked(link) || fromOrder) {
      if (issue) await this.saveIssue(link, fromOrder ? 'no_price_yet' : issue);
      return;
    }
    if (link.metadata.delisted) {
      if (issue) await this.saveIssue(link, issue);
      else if (link.status === 'error' && link.metadata.issue) {
        await updateLink(this.knex, this.scope, link.id, { status: 'inactive', metadata: { ...link.metadata, issue: null } });
      } else this.result.unchanged += 1;
      return;
    }
    if (this.isSettled(link, DELISTED_HASH)) return;
    this.checkpoint();
    await this.attempt(link, DELISTED_HASH, async () => {
      await this.client.updateProduct(link.externalId, { listed: false, externalIdentifier: externalIdFor(link.algaId) });
      await this.saveSuccess(link, { hash: DELISTED_HASH, sent: link.metadata.sent ?? [], status: 'inactive', extra: { delisted: true } });
      this.result.pushed += 1;
      if (issue) await this.saveIssue(link, issue);
    });
  }

  // ── Stock ───────────────────────────────────────────────────────────────

  private async stock(afterId: string | null): Promise<boolean> {
    const { stock: settings } = this.integration.settings;
    if (!this.setupDone || !settings.enabled) return false;
    const currency = await getEffectiveTenantDefaultCurrency(this.knex, this.tenant);
    const own = await ownStockLocations(this.knex, this.tenant);
    const selected = settings.locationIds ? new Set(settings.locationIds) : null;
    const eligible = new Set(own.map((location) => location.location_id).filter((id) => !selected || settings.mode === 'per_location' || selected.has(id)));
    for (let cursor = afterId; ;) {
      this.checkpoint();
      const rows = await pageCatalog(this.knex, this.tenant, false, cursor);
      if (rows.length === 0) break;
      const ids = rows.map((row) => row.service_id);
      const links = await getLinks(this.knex, this.scope, 'service', ids);
      const inventory = await inventorySettings(this.knex, this.tenant, ids);
      const levels = await stockLevelsByService(this.knex, this.tenant, [...inventory.keys()]);
      for (const row of rows) {
        const link = links.get(row.service_id);
        const item = inventory.get(row.service_id);
        // Only a product Salesbuildr currently offers has stock worth sending.
        if (!link || !isLinked(link) || link.status === 'excluded' || link.status === 'confirmed' || link.metadata.delisted) continue;
        this.result.checked += 1;
        let desired: SalesbuildrInventory[] = [];
        if (item?.track_stock && !item.is_kit) {
          const cost = stockCost({
            averageCost: item.average_cost, averageCostCurrency: item.cost_currency,
            catalogCost: row.cost, catalogCostCurrency: row.cost_currency, currency,
          });
          if (cost === null) {
            // Salesbuildr requires a cost, and 0 would show a false margin.
            this.result.issues += 1;
            if (link.metadata.stockIssue !== 'no_cost') {
              await updateLink(this.knex, this.scope, link.id, { metadata: { ...link.metadata, stockIssue: 'no_cost' } });
            }
            continue;
          }
          desired = buildInventories(levels.get(row.service_id) ?? [], eligible, settings, cost, availableQuantity);
        }
        const stockHash = payloadHash(desired);
        const neverSent = !link.metadata.stockHash;
        if (stockHash === link.metadata.stockHash || (neverSent && desired.length === 0)) {
          this.result.unchanged += 1;
          if (link.metadata.stockIssue) {
            await updateLink(this.knex, this.scope, link.id, { metadata: { ...link.metadata, stockIssue: null } });
          }
          continue;
        }
        this.checkpoint();
        await this.pushStock(link, desired, stockHash);
      }
      cursor = ids[ids.length - 1];
      this.moveCursor('stock', cursor);
      if (rows.length < SOURCE_PAGE_SIZE) break;
    }
    return true;
  }

  /** A stock failure is kept apart from the product's own state, which is fine. */
  private async pushStock(link: SalesbuildrLink, inventories: SalesbuildrInventory[], stockHash: string): Promise<void> {
    try {
      await this.client.replaceInventory(link.externalId, inventories);
      this.outages = 0;
      await updateLink(this.knex, this.scope, link.id, { metadata: { ...link.metadata, stockHash, stockIssue: null } });
      this.result.pushed += 1;
    } catch (error) {
      if (isRunLevel(error)) throw error;
      const failure = error as SalesbuildrError;
      this.outages = failure.code === 'unavailable' ? this.outages + 1 : 0;
      if (this.outages >= MAX_CONSECUTIVE_OUTAGES) throw failure;
      this.result.failed += 1;
      if (link.metadata.stockIssue !== 'rejected') {
        await updateLink(this.knex, this.scope, link.id, { metadata: { ...link.metadata, stockIssue: 'rejected' } });
      }
    }
  }

  // ── Records that left AlgaPSA ───────────────────────────────────────────

  /**
   * Walk the links themselves to find records the source pages no longer
   * contain. Placeholder rows of such records are dropped; linked ones are
   * handed to `retire` (clients have none: an inactive client just stops
   * updating).
   */
  private async sweep(
    entity: SalesbuildrEntity,
    inScope: (ids: string[]) => Promise<Set<string>>,
    retire?: (link: SalesbuildrLink) => Promise<void>,
  ): Promise<void> {
    for (let cursor: string | null = null; ;) {
      this.checkpoint();
      const links: SalesbuildrLink[] = await pageLinks(this.knex, this.scope, entity, cursor);
      if (links.length === 0) return;
      const present = await inScope(links.map((link) => link.algaId));
      const gone = links.filter((link) => !present.has(link.algaId));
      await deleteUnlinkedRows(this.knex, this.scope, entity,
        gone.filter((link) => !isLinked(link) && link.status !== 'excluded').map((link) => link.algaId));
      if (retire && this.setupDone) {
        for (const link of gone) {
          if (!isLinked(link) || link.metadata.delisted) continue;
          this.checkpoint();
          await retire(link);
        }
      }
      cursor = links[links.length - 1].algaId;
    }
  }
}
