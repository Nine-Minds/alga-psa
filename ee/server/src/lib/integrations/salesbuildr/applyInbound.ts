/**
 * `salesbuildr-apply`: the web app's half of reading from Salesbuildr. The
 * worker fetched and stored the records; this writes them to AlgaPSA through
 * the same code the screens use, which cannot be loaded in the worker.
 *
 * A row is claimed, applied and given an outcome, so a repeated or a second job
 * finds nothing to do. What the admin has to settle is `attention`; what may
 * work next time is `failed`, and the next sync offers it again.
 */
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { toMinorUnits } from '@alga-psa/core/formatters';
import { getJobRunner } from '@alga-psa/core/jobRunnerAccessor';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createOrderedQuoteImportAuthorizer, importOrderedQuote, OrderedQuoteImportError, type ImportStepCode, type OrderedQuoteImportResult } from '@alga-psa/billing/services';
import { getEffectiveTenantDefaultCurrency } from '@alga-psa/billing/lib/catalog/tenantDefaultCurrency';
import { resolveEmailLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { createTenantKnex, getUserWithRoles, runWithTenant, tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import {
  SALESBUILDR_APPLY_JOB,
  SALESBUILDR_OPPORTUNITY_ITEMS,
  type SalesbuildrLinkMetadata,
  type SalesbuildrOpportunityItem,
  type SalesbuildrOrderCode,
  type SalesbuildrStepCode,
} from '@alga-psa/ee-salesbuildr/lib/contracts';
import { claimInbound, hasInbound, hasWaitingOrder, pageInbound, updateInbound, type InboundRecord, type InboundResult } from '@alga-psa/ee-salesbuildr/lib/inbound';
import { salesbuildrSkipReason } from '@alga-psa/ee-salesbuildr/lib/job';
import { deleteUnlinkedRows, getAlgaIds, insertLinks, lockLink, patchLink, type LinkScope, type SalesbuildrLink } from '@alga-psa/ee-salesbuildr/lib/links';
import { OrderMappingError, mapOrder, type MappedOrder, type OrderLineSource, type QuoteSnapshot } from '@alga-psa/ee-salesbuildr/lib/orderMapping';
import { mayExistAlready } from '@alga-psa/ee-salesbuildr/lib/opportunityNamesakes';
import { algaStageFor, comparePair, reconcileOpportunity, seenKey, type OpportunityPair, type OpportunitySnapshot } from '@alga-psa/ee-salesbuildr/lib/opportunityReconcile';
import { parkedState } from '@alga-psa/ee-salesbuildr/lib/opportunitySync';
import { getSalesbuildrIntegration, type SalesbuildrIntegration } from '@alga-psa/ee-salesbuildr/lib/repository';
import { OpportunityCloseRefusedError } from '@alga-psa/opportunities/lib/closeGates';
import { createOpportunityInTransaction } from '@alga-psa/opportunities/lib/opportunityCreateCore';
import { closeOpportunity, winOpportunityInTransaction } from '@alga-psa/opportunities/lib/opportunityWinCore';
import { declareStage } from '@alga-psa/opportunities/lib/stageEngine';
import { OpportunityModel } from '@alga-psa/opportunities/models/opportunityModel';
import { createOpportunitySchema } from '@alga-psa/opportunities/schemas';
import type { IOpportunity, IUserWithRoles, OpportunityLossReason } from '@alga-psa/types';

/** The worker waits nine minutes for this job; what is left over gets a job of its own. */
const APPLY_BUDGET_MS = 7 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface ApplyContext {
  knex: Knex;
  scope: LinkScope;
  integration: SalesbuildrIntegration;
  deadline: number;
}

export async function applySalesbuildrInbound(
  { tenantId, integrationId }: { tenantId: string; integrationId: string }, options: { budgetMs?: number } = {},
): Promise<void> {
  if (!tenantId || !integrationId) throw new Error('tenantId and integrationId are required in the Salesbuildr apply payload');
  await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex(tenantId);
    const integration = await getSalesbuildrIntegration(knex, tenantId);
    const reason = await salesbuildrSkipReason(knex, tenantId, integration, integrationId);
    if (reason || !integration?.setup_completed_at) {
      logger.info('[salesbuildr-apply] skipped', { tenantId, integrationId, reason: reason ?? 'setup_open' });
      return;
    }
    const context: ApplyContext = {
      knex, integration, scope: { tenant: tenantId, realm: integration.host }, deadline: Date.now() + (options.budgetMs ?? APPLY_BUDGET_MS),
    };
    const { intake, opportunities } = integration.settings;
    // Opportunities first: an order can then name one that was created a moment ago.
    let finished = !opportunities.enabled || await applyOpportunities(context);
    if (finished && intake.enabled) finished = await applyOrders(context);
    // Then the wins that waited for their order.
    if (finished && intake.enabled && opportunities.enabled) finished = await applyOpportunities(context);
    if (!finished && await hasInbound(knex, context.scope, [...(opportunities.enabled ? ['opportunity' as const] : []), ...(intake.enabled ? ['quote' as const] : [])], 'pending_apply')) {
      await (await getJobRunner()).scheduleJob(SALESBUILDR_APPLY_JOB, { tenantId, integrationId });
    }
  });
}

/** Claims every waiting record of one kind in turn, except those to `hold`. False when time ran out first. */
async function eachWaiting<S>(
  { knex, scope, deadline }: ApplyContext, kind: 'quote' | 'opportunity', apply: (record: InboundRecord<S>) => Promise<void>,
  hold: (record: InboundRecord<S>) => Promise<boolean> = async () => false,
): Promise<boolean> {
  for (let cursor: string | null = null; ;) {
    const page: InboundRecord<S>[] = await pageInbound<S>(knex, scope, kind, ['pending_apply'], cursor);
    if (page.length === 0) return true;
    for (const waiting of page) {
      const { externalId } = waiting;
      if (Date.now() >= deadline) return false;
      if (await hold(waiting)) continue;
      const record = await claimInbound<S>(knex, scope, kind, externalId);
      if (!record) continue;
      try {
        await apply(record);
      } catch (error) {
        logger.error('[salesbuildr-apply] record failed', { tenant: scope.tenant, kind, externalId, error: error instanceof Error ? error.message : String(error) });
        await updateInbound(knex, scope, kind, externalId, {
          status: 'failed', processed: true, error: { code: 'internal', detail: null, at: new Date().toISOString() },
        });
      }
    }
    cursor = page[page.length - 1].externalId;
  }
}

/** The user AlgaPSA records are written as, or null when that person can no longer do it. */
async function loadActor(tenant: string, userId: string | null): Promise<IUserWithRoles | null> {
  const user = userId ? await getUserWithRoles(userId, tenant) : null;
  return user && !user.is_inactive && user.user_type === 'internal' ? { ...user, tenant } as unknown as IUserWithRoles : null;
}

// ── Orders ────────────────────────────────────────────────────────────────

async function applyOrders(context: ApplyContext): Promise<boolean> {
  const { knex, scope, integration } = context;
  const user = await loadActor(scope.tenant, integration.settings.intake.userId);
  return eachWaiting<QuoteSnapshot>(context, 'quote', async (record) => {
    const refuse = (code: SalesbuildrOrderCode, detail: string | null = null) => updateInbound(knex, scope, 'quote', record.externalId, {
      status: 'attention', processed: true, error: { code, detail, at: new Date().toISOString() },
    });
    if (!user) return refuse('no_acting_user');
    if (!record.snapshot) return refuse('fetch_failed');
    let mapped: ReturnType<typeof mapOrder> | null = null;
    try {
      const references = await orderReferences(knex, scope, record.snapshot);
      mapped = mapOrder(record.snapshot, references, integration.settings.intake, new Date(), await setupLabel(scope.tenant, references.clientId));
      const { order, sources, warnings } = mapped;
      const result = await importOrderedQuote({
        tenant: scope.tenant,
        actingUserId: user.user_id,
        knex,
        authorizer: createOrderedQuoteImportAuthorizer({ tenant: scope.tenant, user, canReadQuote: () => hasPermission(user, 'billing', 'read') }),
      }, order);
      await linkCreatedProducts(knex, scope, result.products_created, sources);
      await updateInbound(knex, scope, 'quote', record.externalId, {
        status: result.complete ? 'imported' : 'failed', processed: true, result: summarize(result, warnings),
        error: result.complete ? null : { code: 'internal', detail: null, at: new Date().toISOString() },
      });
    } catch (error) {
      if (error instanceof OrderMappingError) return refuse(error.code, error.detail);
      if (error instanceof OrderedQuoteImportError && mapped) {
        // Written for the callers of the REST endpoint, so it goes to the log and not to the screen.
        logger.info('[salesbuildr-apply] order refused', { tenant: scope.tenant, externalId: record.externalId, reason: error.message });
        return refuse(...explainRefusal(error, mapped.order, mapped.sources));
      }
      throw error;
    }
  });
}

/** A setup fee is a line of its own on the customer's quote, so it is named in the language that customer's documents use. */
async function setupLabel(tenant: string, clientId: string | null): Promise<(item: string) => string> {
  const locale = await resolveEmailLocale(tenant, { email: '', userType: 'client', ...(clientId ? { clientId } : {}) });
  const { t } = await getServerTranslation(locale, 'documents');
  return (item) => t('labels.orderImport.setupFee', { item, defaultValue: 'Setup: {{item}}' });
}

/** The import's refusal as a code the screen translates, and the line it is about. */
function explainRefusal({ code, path }: OrderedQuoteImportError, order: MappedOrder, sources: readonly OrderLineSource[]): [SalesbuildrOrderCode, string | null] {
  const [root, index, field] = path;
  const line = root === 'lines' && typeof index === 'number' ? sources[index]?.name ?? null : null;
  // Without a path, the quote of an earlier import may not be read, or is gone.
  if (code === 'forbidden' || (code === 'not_found' && !root)) return ['forbidden', null];
  if (code === 'conflict' && !root) return ['quote_deleted', null];
  if (field === 'product' || field === 'service_id') return [code === 'conflict' ? 'ambiguous_product' : 'unknown_product', line];
  if (root === 'currency_code') return [code === 'conflict' ? 'currency_conflict' : 'unsupported_currency', order.currency_code || null];
  // The board or the service type chosen in the settings.
  if (root === 'options') return ['settings_outdated', null];
  return ['refused', line];
}

/**
 * Links each product the import created to the Salesbuildr product its line
 * named, so the next order finds it. Runs again with a repeated import; the name
 * is compared because the quote may have changed in between.
 */
async function linkCreatedProducts(knex: Knex, scope: LinkScope, created: OrderedQuoteImportResult['products_created'], sources: readonly OrderLineSource[]): Promise<void> {
  const links = created.flatMap(({ line, service_id: algaId, name }) => {
    const source = sources[line];
    return source?.product && source.name.slice(0, 255).trim() === name
      ? [{ algaId, externalId: source.product.id, status: 'confirmed' as const, metadata: { name, externalName: source.product.name ?? name, matchSource: 'order' as const } }] : [];
  });
  // A sync may have listed the product since a first attempt that got no further.
  await deleteUnlinkedRows(knex, scope, 'service', links.map((link) => link.algaId));
  await insertLinks(knex, scope, 'service', links);
}

/** A contact or opportunity counts only when it belongs to the same client; the quote is worth more than the reference. */
async function orderReferences(knex: Knex, scope: LinkScope, quote: QuoteSnapshot) {
  const idOf = async (entity: 'client' | 'contact' | 'opportunity', id: string | undefined) => (id ? (await getAlgaIds(knex, scope, entity, [id])).get(id) ?? null : null);
  const clientId = await idOf('client', quote.company?.id);
  const ofClient = async (table: string, column: string, id: string | null) =>
    (id && clientId && await tenantDb(knex, scope.tenant).table(table).where({ [column]: id, client_id: clientId }).first(column) ? id : null);
  return {
    clientId,
    contactId: await ofClient('contacts', 'contact_name_id', await idOf('contact', quote.contact?.id)),
    opportunityId: await ofClient('opportunities', 'opportunity_id', await idOf('opportunity', quote.opportunity?.id)),
    // Excluding a product stops sending it; an order for it still means that product.
    serviceIds: await getAlgaIds(knex, scope, 'service', [...new Set(quote.items.flatMap((item) => item.product?.id ?? []))], { withExcluded: true }),
  };
}

function summarize(result: OrderedQuoteImportResult, warnings: SalesbuildrOrderCode[]): InboundResult {
  return {
    quote_id: result.quote.quote_id,
    quote_number: result.quote.quote_number,
    contract_id: result.contract?.contract_id ?? null,
    so_id: result.sales_order?.so_id ?? null,
    so_number: result.sales_order?.so_number ?? null,
    ticket_id: result.ticket?.ticket_id ?? null,
    ticket_number: result.ticket?.ticket_number ?? null,
    materials: result.materials.length,
    opportunity_id: result.opportunity?.opportunity_id ?? null,
    products_created: result.products_created.length,
    open_lines: result.not_converted.length,
    not_done: Object.entries(result.steps).filter(([, step]) => step.status === 'not_done')
      .map(([step, { code, refusal }]) => ({ step, code: stepCode(code), refusal: refusal ?? null })),
    warnings: [...warnings, ...(result.content_differs ? ['content_changed' as const] : [])],
  };
}

/** `already_won` belongs to a step that is done. A code the screen has no text for does not compile. */
const stepCode = (code: ImportStepCode | undefined): SalesbuildrStepCode => (code && code !== 'already_won' ? code : 'failed');

// ── Opportunities ─────────────────────────────────────────────────────────

async function applyOpportunities(context: ApplyContext): Promise<boolean> {
  const { scope, integration } = context;
  const { userId, createInAlgaPsa } = integration.settings.opportunities;
  // An order that wins its deal brings the amounts and the contract to win it with. Otherwise the win
  // goes first: the accepted quote moves the deal's stage, which would then look like a second opinion.
  const orderWins = integration.settings.intake.enabled && integration.settings.intake.winOpportunity;
  const user = await loadActor(scope.tenant, userId);
  if (!user || !await hasPermission(user, 'opportunities', 'update') || (createInAlgaPsa && !await hasPermission(user, 'opportunities', 'create'))) {
    // Left waiting: the settings page asks for another user, and nothing is lost meanwhile.
    logger.warn('[salesbuildr-apply] the user of two-way opportunities cannot change them', { tenant: scope.tenant });
    return true;
  }
  return eachWaiting<OpportunitySnapshot>(context, 'opportunity', async (record) => {
    const { snapshot: remote, externalId } = record;
    // An admin's choice is carried out under that admin's name, if they still may.
    const link = remote ? await withTransaction(context.knex, (trx) => lockLink(trx, scope, 'opportunity', { externalId })) : null;
    const chooser = await loadActor(scope.tenant, link?.metadata.resolution?.by ?? null);
    const chooserMay = chooser !== null && await hasPermission(chooser, 'opportunities', 'update');
    await withTransaction(context.knex, async (trx) => {
      const status = remote && !remote.deleted
        ? await applyOpportunity(trx, context, externalId, remote, user.user_id, chooserMay ? chooser.user_id : null, record.updatedAt)
        : 'ignored';
      await updateInbound(trx, scope, 'opportunity', externalId, { status, error: null, attempts: 0, processed: true });
    });
  }, async (record) => orderWins && record.snapshot?.status === 'won' && hasWaitingOrder(context.knex, scope, record.externalId));
}

async function applyOpportunity(
  trx: Knex.Transaction, { scope, integration }: ApplyContext, externalId: string, remote: OpportunitySnapshot,
  userId: string, chooserId: string | null, fetchedAt: Date,
): Promise<'imported' | 'ignored'> {
  const { stageMap, createInAlgaPsa } = integration.settings.opportunities;
  const link = await lockLink(trx, scope, 'opportunity', { externalId });
  if (!link) return createInAlgaPsa && remote.status === 'open' ? adoptOpportunity(trx, scope, stageMap, externalId, remote, userId) : 'ignored';
  if (['proposed', 'excluded', 'inactive'].includes(link.status)) return 'ignored';
  const current = await tenantDb(trx, scope.tenant).table('opportunities').where({ opportunity_id: link.algaId }).forUpdate().first('opportunity_id');
  if (!current) return 'ignored';

  const at = new Date().toISOString();
  const load = async () => (await OpportunityModel.getById(trx, scope.tenant, link.algaId)) as IOpportunity;
  const opportunity = await load();
  // Compared again under the lock: AlgaPSA may have moved since the worker looked.
  const before = comparePair(opportunity, remote, stageMap);
  const resolution = link.metadata.resolution ?? null;
  if (resolution && !chooserId) {
    // Chosen by somebody who may no longer change opportunities: it is asked again.
    await patchLink(trx, scope, link, { resolution: null });
    return 'ignored';
  }
  const outcome = reconcileOpportunity(before, { ...link.metadata, resolution });
  const itemsOf = (action: string) => SALESBUILDR_OPPORTUNITY_ITEMS.filter((item) => outcome.items[item].action === action);
  const pulls = itemsOf('pull');
  if (pulls.length === 0) return 'ignored';

  const actorFor = (item: SalesbuildrOpportunityItem) => (outcome.resolution === 'used' && resolution?.choices[item] === 'salesbuildr' ? chooserId! : userId);
  let refused: OpportunityCloseRefusedError | null = null;
  // Amounts first, so a deal is won with the amounts it was won for.
  if (pulls.includes('value')) await OpportunityModel.update(trx, scope.tenant, link.algaId, amounts(before, Number(opportunity.hardware_cents)));
  if (pulls.includes('progress')) refused = await pullProgress(trx, scope.tenant, link, remote, stageMap, resolution, actorFor('progress'), at);

  const after = comparePair(await load(), remote, stageMap);
  const done = [...pulls.filter((item) => item !== 'progress' || refused === null), ...itemsOf('settle')];
  const metadata: SalesbuildrLinkMetadata = {
    ...link.metadata,
    base: { ...link.metadata.base, ...Object.fromEntries(done.map((item) => [item, after.keys[item]])) },
    blocked: refused === null ? link.metadata.blocked : {
      ...link.metadata.blocked, progress: { code: 'close_gate', ...(refused.refusal ? { refusal: refused.refusal } : {}), at, seen: seenKey(after, 'progress') },
    },
    // Choices to keep AlgaPSA's value are the worker's to carry out.
    resolution: remainingChoices(resolution, [...pulls, ...itemsOf('settle')]),
  };
  const settled = reconcileOpportunity(after, metadata);
  const state = parkedState(after, settled, metadata, at, new Date(fetchedAt).toISOString());
  await patchLink(trx, scope, link, { base: metadata.base, resolution: metadata.resolution, ...state.patch, issue: state.issue }, {
    // What Salesbuildr refused is still refused, also when a conflict hid it meanwhile.
    status: state.status === 'synced' && (link.status === 'error' || link.metadata.error) ? 'error' : state.status, syncedAt: new Date(),
  });
  return 'ignored';
}

/** Returns a close gate's refusal of the win. */
async function pullProgress(
  trx: Knex.Transaction, tenant: string, link: SalesbuildrLink, remote: OpportunitySnapshot,
  stageMap: SalesbuildrIntegration['settings']['opportunities']['stageMap'], resolution: SalesbuildrLinkMetadata['resolution'], actorId: string, at: string,
): Promise<OpportunityCloseRefusedError | null> {
  if (remote.status === 'open') {
    await declareStage(trx, tenant, link.algaId, algaStageFor(stageMap, remote.stageId)!, actorId);
    return null;
  }
  if (remote.status === 'lost') {
    const loss = resolution?.loss;
    await closeOpportunity(trx, tenant, link.algaId, 'lost', {
      loss_reason: (loss?.loss_reason ?? 'other') as OpportunityLossReason, loss_notes: loss ? loss.loss_notes : remote.lossNotes, lost_at: at,
    }, actorId);
    return null;
  }
  // Its quote may have become a contract already, which the deal then has to know.
  const quote = await tenantDb(trx, tenant).table('quotes').where({ opportunity_id: link.algaId }).whereIn('status', ['accepted', 'converted'])
    .whereNotNull('converted_contract_id').orderBy('accepted_at', 'desc').first('converted_contract_id') as { converted_contract_id: string } | undefined;
  try {
    await withSavepoint(trx, (sp) => winOpportunityInTransaction(sp, tenant, link.algaId, actorId, { ...quote }));
    return null;
  } catch (error) {
    if (!(error instanceof OpportunityCloseRefusedError)) throw error;
    // The gate's text is English, so it goes to the log and not to the screen.
    logger.info('[salesbuildr-apply] win refused', { tenant, opportunityId: link.algaId, reason: error.message });
    return error;
  }
}

/** Salesbuildr has one one-time amount; AlgaPSA's hardware share of it is kept as far as it fits. */
function amounts(pair: OpportunityPair, hardware: number): Pick<IOpportunity, 'mrr_cents' | 'nrr_cents' | 'hardware_cents'> {
  const { monthly, onetime } = pair.remote;
  const kept = Math.min(hardware, onetime);
  return { mrr_cents: monthly, nrr_cents: onetime - kept, hardware_cents: kept };
}

function remainingChoices(resolution: SalesbuildrLinkMetadata['resolution'], served: readonly SalesbuildrOpportunityItem[]): SalesbuildrLinkMetadata['resolution'] {
  if (!resolution) return null;
  const choices = Object.fromEntries(Object.entries(resolution.choices).filter(([item]) => !served.includes(item as SalesbuildrOpportunityItem)));
  return Object.keys(choices).length ? { ...resolution, choices } : null;
}

/** An opportunity that started in Salesbuildr. The next sync writes our identifier onto it. */
async function adoptOpportunity(
  trx: Knex.Transaction, scope: LinkScope, stageMap: SalesbuildrIntegration['settings']['opportunities']['stageMap'],
  externalId: string, remote: OpportunitySnapshot, userId: string,
): Promise<'imported' | 'ignored'> {
  const { tenant } = scope;
  const clientId = remote.companyId ? (await getAlgaIds(trx, scope, 'client', [remote.companyId])).get(remote.companyId) : undefined;
  if (!clientId) return 'ignored';
  // Added to AlgaPSA by hand or excluded since the worker looked; its next run asks the admin.
  if (await mayExistAlready(trx, scope, { externalId, clientId, name: remote.name })) return 'ignored';
  const contactId = remote.contactId ? (await getAlgaIds(trx, scope, 'contact', [remote.contactId])).get(remote.contactId) : undefined;
  const contact = contactId ? await tenantDb(trx, tenant).table('contacts').where({ contact_name_id: contactId, client_id: clientId }).first('contact_name_id') : null;
  const currency = /^[A-Z]{3}$/.test(remote.currency ?? '') ? remote.currency! : await getEffectiveTenantDefaultCurrency(trx, tenant);
  const minor = (amount: number) => Math.max(0, toMinorUnits(amount, 'en-US', currency));
  // Read by the MSP, so in the language of the user the opportunity belongs to.
  const locale = await resolveEmailLocale(tenant, { email: '', userType: 'internal', userId }, trx);
  const { t } = await getServerTranslation(locale, 'msp/integrations');
  const created = await createOpportunityInTransaction(trx, tenant, createOpportunitySchema.parse({
    client_id: clientId,
    contact_id: contact ? contactId : null,
    title: remote.name ?? t('integrations.salesbuildr.adopted.title', { defaultValue: 'Salesbuildr opportunity' }),
    opportunity_type: 'project',
    mrr_cents: minor(remote.monthlyRevenue),
    nrr_cents: minor(remote.onetimeRevenue),
    currency_code: currency,
    expected_close_date: remote.expectedCloseDate,
    next_action: t('integrations.salesbuildr.adopted.nextAction', { defaultValue: 'Review the opportunity from Salesbuildr' }),
    next_action_due: new Date(Date.now() + DAY_MS).toISOString(),
  }), userId);
  const stage = algaStageFor(stageMap, remote.stageId);
  const opportunity = stage && stage !== 'identified' ? await declareStage(trx, tenant, created.opportunity_id, stage, userId) : created;
  const { keys } = comparePair(opportunity, remote, stageMap);
  await insertLinks(trx, scope, 'opportunity', [{
    algaId: created.opportunity_id, externalId, status: 'synced',
    metadata: { name: created.title, externalName: remote.name, matchSource: 'created', base: { progress: keys.progress, value: keys.value } },
  }]);
  if ((await lockLink(trx, scope, 'opportunity', { externalId }))?.algaId !== created.opportunity_id) {
    throw new Error('The Salesbuildr opportunity was linked to another AlgaPSA opportunity meanwhile');
  }
  return 'imported';
}
