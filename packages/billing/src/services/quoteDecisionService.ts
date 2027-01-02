import { captureQuoteDecisionSnapshot } from './quoteDecisionSnapshots';
/**
 * Quote decision service: the one place a sent quote is accepted or rejected.
 *
 * The caller names an explicit actor (portal user, validated email-link holder, MSP
 * user) and the service owns, in one transaction: authorisation for that actor kind,
 * optional-item selection persistence, the state transition, the `quote_decisions`
 * audit row, the QuoteActivity entry and the `onQuoteAccepted` hook.
 *
 * The quote row is locked (`FOR UPDATE`) before anything is read, so concurrent
 * deciders serialise: the first one transitions `sent -> accepted|rejected`, every
 * later one re-reads a decided quote and gets `not_pending` (or `already_decided` if
 * the guarded transition finds it moved) with nothing written - which is what makes
 * `onQuoteAccepted` and the QUOTE_ACCEPTED/QUOTE_REJECTED lifecycle event fire exactly
 * once per decision.
 */
import type { Knex } from 'knex';
import type { IQuote, IQuoteDecisionSummary, IQuoteItem, IUserWithRoles } from '@alga-psa/types';
import type { QuoteActor, QuoteLifecycleOptions } from '@alga-psa/shared/lib/quotes/quoteLifecycleEvents';
import { getConnection, registerAfterCommit, tenantDb, withTransaction } from '@alga-psa/db';
import { onQuoteAccepted } from '@alga-psa/opportunities/lib/quoteLifecycleHooks';
import Quote, { isExpiredOnAccess } from '../models/quote';
import QuoteActivity from '../models/quoteActivity';
import { recalculateQuoteFinancials } from './quoteCalculationService';
import { enqueueQuoteDecisionMspNotification } from './quoteDecisionNotificationJob';
import { resolvePortalBillingAccess } from '../lib/clientPortalAccess';
import { buildPortalQuoteDetail } from './clientQuoteProjection';

export type QuoteDecisionAction = 'accept' | 'reject';
export type QuoteDecisionMethod = 'portal' | 'email_link' | 'msp_marked' | 'external';

export type QuoteDecisionActor =
  | { kind: 'portal_user'; userId: string }
  /** The caller has already validated the link; the service does not re-check the token. */
  | { kind: 'access_link'; linkId: string; contactId?: string | null; email: string }
  /** The caller has already done the MSP permission checks. */
  | { kind: 'msp_user'; userId: string | null }
  /**
   * The client ordered this quote in an outside quoting tool and it is being imported (accept only,
   * from `draft`). `userId` is who the import runs as, never the person who accepted: that is `signer`.
   * The caller has already done the permission checks.
   */
  | { kind: 'external'; userId: string; sourceSystem: string; externalQuoteId: string };

export interface QuoteDecisionSigner {
  name?: string | null;
  email?: string | null;
  title?: string | null;
}

export interface QuoteDecisionContext {
  ip?: string | null;
  userAgent?: string | null;
  agreementTextHash?: string | null;
  agreementText?: string | null;
  /** Version of the agreement wording the hash was computed from. */
  agreementVersion?: string | null;
  /** sha256 of the public quote content the signer was shown. */
  contentFingerprint?: string | null;
}

export interface QuoteDecisionSelections {
  /** Optional line items the client chose to keep. Every other optional item is deselected. */
  selectedOptionalQuoteItemIds: string[];
}

export interface DecideQuoteInput {
  tenantId: string;
  quoteId: string;
  action: QuoteDecisionAction;
  actor: QuoteDecisionActor;
  selections?: QuoteDecisionSelections;
  /** Rejection reason for `reject`; free-form note for an MSP-marked `accept`. */
  comment?: string | null;
  signer?: QuoteDecisionSigner;
  context?: QuoteDecisionContext;
  /** When the client accepted. Honoured only for an `external` actor; every other decision is made now. */
  decidedAt?: string;
  /** Total the client was shown, in minor units. When set, an accept at any other total is refused. */
  expectedTotalAmount?: number;
}

export interface QuoteDecisionTotals {
  subtotal: number;
  discount_total: number;
  tax: number;
  total_amount: number;
}

export type QuoteDecisionResult =
  | { status: 'decided'; quote: IQuote; decisionId: string }
  /** The guarded transition found the quote no longer `sent`. Nothing was written. */
  | { status: 'already_decided' }
  /** The quote is not in `sent` (including a concurrent decider that lost the row lock). Nothing was written. */
  | { status: 'not_pending'; currentStatus: string | null }
  /** Missing, other tenant/client, draft, or a template. */
  | { status: 'not_found' }
  | { status: 'changed' }
  | { status: 'forbidden'; reason: QuoteDecisionForbiddenReason }
  /** The total differs from `expectedTotalAmount`. The quote is still `sent`; `totals` are for the submitted selection. */
  | { status: 'total_changed'; totals: QuoteDecisionTotals };

export type QuoteDecisionForbiddenReason = 'no_client' | 'no_billing_permission' | 'unsupported_action';

export type PortalQuoteAccessResult =
  | { ok: true; quote: IQuote }
  | { ok: false; reason: 'no_client' | 'no_billing_permission' | 'not_found' }
  | { ok: false; reason: 'invalid_state'; currentStatus: string | null };

/**
 * The client-portal quote access rule: the user belongs to a client, can read billing,
 * and the quote is that client's non-draft, non-template quote (optionally in one of
 * `allowedStatuses`). Shared by the portal read paths and by `decideQuote`.
 */
export async function authorizePortalUserForQuote(
  trx: Knex | Knex.Transaction,
  user: Pick<IUserWithRoles, 'user_id' | 'contact_id' | 'user_type'>,
  tenant: string,
  quoteId: string,
  allowedStatuses?: string[],
  lock = false,
): Promise<PortalQuoteAccessResult> {
  const access = await resolvePortalBillingAccess(trx, user, tenant);
  if ('reason' in access) return { ok: false, reason: access.reason };

  const deciding = allowedStatuses?.includes('sent') === true;
  const quote = await Quote.getPublishedByClient(trx, tenant, access.clientId, quoteId, {
    lock,
    expireOnAccess: !deciding,
  });
  if (!quote) {
    return { ok: false, reason: 'not_found' };
  }

  const currentStatus = isExpiredOnAccess(quote) ? 'expired' : quote.status ?? null;
  if (allowedStatuses?.length && (!currentStatus || !allowedStatuses.includes(currentStatus))) {
    return { ok: false, reason: 'invalid_state', currentStatus };
  }

  return { ok: true, quote };
}

async function persistOptionalQuoteSelections(
  trx: Knex.Transaction,
  tenant: string,
  quoteItems: IQuoteItem[],
  selectedOptionalQuoteItemIds: string[],
): Promise<{ selectedIds: string[]; deselectedIds: string[] }> {
  const optionalItems = quoteItems.filter((item) => item.is_optional);
  const optionalItemIds = new Set(optionalItems.map((item) => item.quote_item_id));
  const selectedIds = selectedOptionalQuoteItemIds.filter((itemId) => optionalItemIds.has(itemId));
  const selectedSet = new Set(selectedIds);

  for (const item of optionalItems) {
    await tenantDb(trx, tenant).table('quote_items')
      .where({ quote_item_id: item.quote_item_id })
      .update({
        is_selected: selectedSet.has(item.quote_item_id),
        updated_at: trx.fn.now(),
      });
  }

  return {
    selectedIds,
    deselectedIds: optionalItems
      .map((item) => item.quote_item_id)
      .filter((itemId) => !selectedSet.has(itemId)),
  };
}

type Authorized =
  | { ok: true; quote: IQuote; lifecycleActor: QuoteActor }
  | { ok: false; result: QuoteDecisionResult };

async function authorizeActor(
  trx: Knex.Transaction,
  input: DecideQuoteInput,
): Promise<Authorized> {
  const { tenantId, quoteId, actor } = input;

  if (actor.kind === 'portal_user') {
    const userRow = await tenantDb(trx, tenantId).table('users')
      .where({ user_id: actor.userId })
      .first<Pick<IUserWithRoles, 'user_id' | 'contact_id' | 'user_type'> | undefined>('user_id', 'contact_id', 'user_type');
    if (!userRow) return { ok: false, result: { status: 'forbidden', reason: 'no_client' } };
    const access = await authorizePortalUserForQuote(
      trx,
      userRow,
      tenantId,
      quoteId,
      ['sent'],
      true,
    );
    if ('reason' in access) {
      switch (access.reason) {
        case 'no_client':
        case 'no_billing_permission':
          return { ok: false, result: { status: 'forbidden', reason: access.reason } };
        case 'invalid_state':
          return { ok: false, result: { status: 'not_pending', currentStatus: access.currentStatus } };
        default:
          return { ok: false, result: { status: 'not_found' } };
      }
    }
    return {
      ok: true,
      quote: access.quote,
      // The portal user acts as their contact (same as the pre-service portal actions).
      lifecycleActor: userRow?.contact_id
        ? { actorType: 'CONTACT', actorContactId: userRow.contact_id }
        : { actorType: 'USER', actorUserId: actor.userId },
    };
  }

  // access_link / msp_user: the caller has authorised the actor; the service still
  // enforces the facts about the quote itself.
  const quote = await Quote.getById(trx, tenantId, quoteId);
  if (!quote || quote.is_template) {
    return { ok: false, result: { status: 'not_found' } };
  }

  if (actor.kind === 'access_link' && actor.contactId) {
    const contact = await tenantDb(trx, tenantId).table('contacts')
      .where({ contact_name_id: actor.contactId })
      .select('client_id')
      .first<{ client_id: string | null } | undefined>();
    if (!contact || !quote.client_id || contact.client_id !== quote.client_id) {
      return { ok: false, result: { status: 'not_found' } };
    }
  }

  if (actor.kind === 'access_link' && quote.status === 'draft') {
    return { ok: false, result: { status: 'not_found' } };
  }

  if (quote.status !== expectedStatusFor(actor)) {
    return { ok: false, result: { status: 'not_pending', currentStatus: quote.status ?? null } };
  }

  return { ok: true, quote, lifecycleActor: lifecycleActorFor(actor) };
}

/** A client decides a quote that was sent; an external order arrives already accepted, from draft. */
function expectedStatusFor(actor: QuoteDecisionActor): 'sent' | 'draft' {
  return actor.kind === 'external' ? 'draft' : 'sent';
}

function lifecycleActorFor(actor: Exclude<QuoteDecisionActor, { kind: 'portal_user' }>): QuoteActor {
  if (actor.kind === 'access_link') {
    // A link without a contact (a recipient address only) has no actor id to carry.
    return actor.contactId
      ? { actorType: 'CONTACT', actorContactId: actor.contactId }
      : { actorType: 'SYSTEM' };
  }
  return actor.userId ? { actorType: 'USER', actorUserId: actor.userId } : { actorType: 'SYSTEM' };
}

function methodFor(actor: QuoteDecisionActor): QuoteDecisionMethod {
  switch (actor.kind) {
    case 'portal_user':
      return 'portal';
    case 'access_link':
      return 'email_link';
    case 'msp_user':
      return 'msp_marked';
    case 'external':
      return 'external';
  }
}

function actingUserId(actor: QuoteDecisionActor): string | null {
  return actor.kind === 'access_link' ? null : actor.userId;
}

function trimmedOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function buildAcceptedActivity(
  actor: QuoteDecisionActor,
  note: string | null,
  acceptedAt: string,
  selection: { selectedIds: string[]; deselectedIds: string[] } | null,
  actorUserId: string | null,
) {
  const selectionMetadata = selection
    ? {
        selected_optional_quote_item_ids: selection.selectedIds,
        deselected_optional_quote_item_ids: selection.deselectedIds,
      }
    : {};

  switch (actor.kind) {
    case 'portal_user':
      return {
        description: 'Quote accepted by client for MSP review',
        metadata: selectionMetadata,
      };
    case 'msp_user':
      return {
        description: note
          ? `Quote marked as accepted by MSP on behalf of the client: ${note}`
          : 'Quote marked as accepted by MSP on behalf of the client',
        metadata: {
          accepted_via: 'msp',
          accepted_by: actorUserId,
          accepted_at: acceptedAt,
          note,
        },
      };
    case 'external':
      return {
        description: `Quote ordered in ${actor.sourceSystem} and imported as accepted`,
        metadata: {
          accepted_via: 'external',
          accepted_at: acceptedAt,
          source_system: actor.sourceSystem,
          external_quote_id: actor.externalQuoteId,
        },
      };
    case 'access_link':
      return {
        description: 'Quote accepted by client via email link for MSP review',
        metadata: {
          ...selectionMetadata,
          accepted_via: 'email_link',
          link_id: actor.linkId,
          contact_id: actor.contactId ?? null,
          email: actor.email,
        },
      };
  }
}

function buildRejectedActivity(actor: QuoteDecisionActor, reason: string | null) {
  if (actor.kind === 'access_link') {
    return {
      description: 'Quote rejected by client via email link',
      metadata: {
        rejection_reason: reason,
        rejected_via: 'email_link',
        link_id: actor.linkId,
        contact_id: actor.contactId ?? null,
        email: actor.email,
      },
    };
  }
  return {
    description: 'Quote rejected by client',
    metadata: { rejection_reason: reason },
  };
}

async function readQuoteTotals(
  trx: Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<QuoteDecisionTotals> {
  const row = await tenantDb(trx, tenant).table('quotes')
    .where({ quote_id: quoteId })
    .first('subtotal', 'discount_total', 'tax', 'total_amount') as
      Record<keyof QuoteDecisionTotals, number | string> | undefined;
  if (!row) throw new Error('Quote not found after recalculation');
  // bigint columns: a string unless the int8 type parser is installed.
  return {
    subtotal: Number(row.subtotal),
    discount_total: Number(row.discount_total),
    tax: Number(row.tax),
    total_amount: Number(row.total_amount),
  };
}

async function decideInTransaction(
  trx: Knex.Transaction,
  input: DecideQuoteInput,
): Promise<QuoteDecisionResult> {
  const { tenantId, quoteId, action, actor } = input;

  if (action === 'reject' && (actor.kind === 'msp_user' || actor.kind === 'external')) {
    return { status: 'forbidden', reason: 'unsupported_action' };
  }

  // Serialise every decider on the quote row before reading its state.
  if (actor.kind !== 'portal_user') {
    await tenantDb(trx, tenantId).table('quotes')
      .where({ quote_id: quoteId })
      .forUpdate()
      .first('quote_id');
  }

  const authorized = await authorizeActor(trx, input);
  if ('result' in authorized) {
    return authorized.result;
  }

  if (actor.kind === 'portal_user') {
    const submitted = input.context?.contentFingerprint;
    if (!submitted) return { status: 'changed' };
    // Portal authorization locked the client-owned quote and its item rows before loading either.
    const { detail: reviewed } = await buildPortalQuoteDetail(trx, tenantId, authorized.quote);
    if (reviewed.contentFingerprint !== submitted) return { status: 'changed' };
  }

  const userId = actingUserId(actor);
  const comment = trimmedOrNull(input.comment);
  const isExternal = actor.kind === 'external';
  const decidedAt = isExternal && input.decidedAt
    ? new Date(input.decidedAt).toISOString()
    : new Date().toISOString();

  // 1. Selections, under the row lock and before the transition: the QUOTE_ACCEPTED
  // event recorded by the transition reports the selected optional items.
  const selection = action === 'accept' && input.selections
    ? await persistOptionalQuoteSelections(
        trx,
        tenantId,
        authorized.quote.quote_items || [],
        input.selections.selectedOptionalQuoteItemIds,
      )
    : null;
  // Persist the final amounts before the decision freezes the quote.
  await recalculateQuoteFinancials(trx, tenantId, quoteId);

  // Compare the amounts that would be frozen, not an earlier read: tax inputs can change at any time.
  if (action === 'accept' && input.expectedTotalAmount !== undefined) {
    const totals = await readQuoteTotals(trx, tenantId, quoteId);
    if (totals.total_amount !== input.expectedTotalAmount) {
      // Only an accept keeps the client's choices. Put the stored selection back and return
      // (not throw), so the corrected figures for it commit.
      if (selection) {
        const quoteItems = authorized.quote.quote_items || [];
        await persistOptionalQuoteSelections(
          trx,
          tenantId,
          quoteItems,
          quoteItems.filter((item) => item.is_selected).map((item) => item.quote_item_id),
        );
        await recalculateQuoteFinancials(trx, tenantId, quoteId);
      }
      return { status: 'total_changed', totals };
    }
  }

  // 2. The transition (with its lifecycle event). Null means the quote left its pending status:
  // throw so the selection writes above roll back with it.
  const lifecycle: QuoteLifecycleOptions = {
    actor: authorized.lifecycleActor,
    acceptedOnBehalf: actor.kind === 'msp_user',
    ...(isExternal
      ? {
          system: true,
          externalOrder: true,
          acceptedByName: trimmedOrNull(input.signer?.name) ?? trimmedOrNull(input.signer?.email),
        }
      : {}),
  };
  const transitioned = action === 'accept'
    ? await Quote.updateIfStatus(trx, tenantId, quoteId, expectedStatusFor(actor), {
        status: 'accepted',
        accepted_at: decidedAt,
        // The importing user did not accept anything; the buyer is the decision's signer.
        accepted_by: isExternal ? null : userId,
        updated_by: userId,
      }, lifecycle)
    : await Quote.updateIfStatus(trx, tenantId, quoteId, 'sent', {
        status: 'rejected',
        rejected_at: decidedAt,
        rejection_reason: comment,
        updated_by: userId,
      }, lifecycle);
  if (!transitioned) {
    if (selection) {
      throw new QuoteAlreadyDecidedError();
    }
    return { status: 'already_decided' };
  }

  const decidedQuote = await Quote.getById(trx, tenantId, quoteId);
  if (!decidedQuote) throw new Error('Quote not found after decision');
  const snapshot = await captureQuoteDecisionSnapshot(trx, tenantId, decidedQuote, action === 'accept' ? {
    acceptedAt: decidedAt,
    method: methodFor(actor),
    signerName: trimmedOrNull(input.signer?.name),
    signerEmail: trimmedOrNull(input.signer?.email),
    signerTitle: trimmedOrNull(input.signer?.title),
    signerContactId: actor.kind === 'access_link' ? actor.contactId ?? null : null,
    ipAddress: input.context?.ip ?? null,
  } : null, {
    version: input.context?.agreementVersion ?? null,
    text: input.context?.agreementText ?? null,
    hash: input.context?.agreementTextHash ?? null,
  });
  // 3. Audit row.
  const [decision] = await tenantDb(trx, tenantId).table('quote_decisions')
    .insert({
      tenant: tenantId,
      quote_id: quoteId,
      decision: action === 'accept' ? 'accepted' : 'rejected',
      method: methodFor(actor),
      actor_user_id: userId,
      contact_id: actor.kind === 'access_link' ? actor.contactId ?? null : null,
      link_id: actor.kind === 'access_link' ? actor.linkId : null,
      signer_name: trimmedOrNull(input.signer?.name),
      signer_email: trimmedOrNull(input.signer?.email),
      signer_title: trimmedOrNull(input.signer?.title),
      comment,
      selections: JSON.stringify(selection
        ? {
            selected_optional_quote_item_ids: selection.selectedIds,
            deselected_optional_quote_item_ids: selection.deselectedIds,
          }
        : {}),
      agreement_text_hash: input.context?.agreementTextHash ?? null,
      agreement_version: input.context?.agreementVersion ?? null,
      content_fingerprint: input.context?.contentFingerprint ?? null,
      ip: input.context?.ip ?? null,
      user_agent: input.context?.userAgent ?? null,
      decided_at: decidedAt,
      ...snapshot,
    })
    .returning('decision_id') as Array<{ decision_id: string }>;

  // 4. Activity.
  const activity = action === 'accept'
    ? buildAcceptedActivity(actor, comment, decidedAt, selection, userId)
    : buildRejectedActivity(actor, comment);
  await QuoteActivity.create(trx, tenantId, {
    quote_id: quoteId,
    activity_type: action === 'accept' ? 'accepted' : 'rejected',
    description: activity.description,
    performed_by: userId,
    // decision_id ties the activity to its quote_decisions row so readers never have to guess.
    metadata: { ...activity.metadata, decision_id: decision.decision_id },
  });

  // 5. Hook on the decided state within the transaction.
  if (action === 'accept') {
    await onQuoteAccepted(trx, decidedQuote);
  }

  // Notify the MSP only if this decision commits, for every actor kind (portal,
  // email link, MSP-marked) and both actions. Registered here so a rolled-back
  // decision notifies no one and a retried request that sees a decided quote
  // never registers again. The hook only enqueues a durable job: the request
  // returns after enqueue and never waits on SMTP.
  registerAfterCommit(
    trx,
    () => enqueueQuoteDecisionMspNotification({ tenant: tenantId, quoteId, decisionId: decision.decision_id }),
    `quote-decision-notification:${decision.decision_id}`,
  );

  return { status: 'decided', quote: decidedQuote, decisionId: decision.decision_id };
}

/**
 * Accept or reject a quote on behalf of `actor`.
 *
 * Pass `trx` to join the caller's transaction (the portal actions and
 * `markQuoteAccepted` do); omit it and the service opens its own for `tenantId`.
 */
export async function decideQuote(
  input: DecideQuoteInput,
  trx?: Knex.Transaction,
): Promise<QuoteDecisionResult> {
  if (trx) {
    return decideInTransaction(trx, input);
  }
  const knex = await getConnection(input.tenantId);
  try {
    return await withTransaction(knex, (ownTrx: Knex.Transaction) => decideInTransaction(ownTrx, input));
  } catch (error) {
    if (error instanceof QuoteAlreadyDecidedError) {
      return { status: 'already_decided' };
    }
    throw error;
  }
}

/**
 * The guarded transition found the quote already decided after selections were written.
 * Unreachable while the row lock is held; thrown (not returned) so those writes roll back.
 */
export class QuoteAlreadyDecidedError extends Error {
  constructor() {
    super('Quote is not in a valid state for this action');
    this.name = 'QuoteAlreadyDecidedError';
  }
}

/**
 * The decision audit rows for a quote, newest first. This - not `quotes.accepted_by` -
 * is the source for "who signed": a contact who accepted through an email link has no
 * `users` row, so `accepted_by` is null for them.
 */
export async function listQuoteDecisions(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<IQuoteDecisionSummary[]> {
  const rows = await tenantDb(knexOrTrx, tenant).table('quote_decisions')
    .where({ quote_id: quoteId })
    .orderBy('decided_at', 'desc')
    .select(
      'decision_id', 'decision', 'method', 'signer_name', 'signer_email', 'signer_title', 'comment', 'decided_at',
    ) as Array<Omit<IQuoteDecisionSummary, 'decided_at'> & { decided_at: Date | string }>;
  return rows.map((row) => ({ ...row, decided_at: new Date(row.decided_at).toISOString() }));
}
