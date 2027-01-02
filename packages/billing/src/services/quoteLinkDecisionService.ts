/**
 * Authoritative accept/reject for the public (email-link) quote page.
 *
 * The rendered page is never trusted: every submit re-resolves the token inside
 * the same transaction as the decision, validates the input server-side, and then
 * delegates to `decideQuote` with the `access_link` actor. Any problem with the
 * link itself (missing, expired, revoked, superseded, rate limited, quote no
 * longer `sent`) collapses into ONE generic `invalid_link` outcome so the caller
 * learns nothing about why a token does not work.
 *
 * Nothing here logs or returns the raw token.
 */
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { getConnection, tenantDb, withTransaction } from '@alga-psa/db';
import {
  QUOTE_ACCEPTANCE_AGREEMENT_TEXT,
  QUOTE_ACCEPTANCE_AGREEMENT_VERSION,
} from '../lib/quoteAgreement';
import { decideQuote } from './quoteDecisionService';
import { computePublicQuoteFingerprint, loadPublicQuoteItemReferenceMap } from './publicQuoteView';
import { reconcileQuoteTotalsWithEngine } from './quoteCalculationService';
import { QuoteAccessLinks, isWellFormedQuoteAccessToken } from './quoteAccessLinks';

export const QUOTE_LINK_DECISION_LIMITS = {
  name: 200,
  title: 200,
  comment: 4000,
  selections: 500,
} as const;

export interface QuoteAgreementDescriptor {
  version: string;
  text: string;
  hash: string;
}

export function hashQuoteAgreementText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The current agreement wording, version and server-computed hash. */
export function getCurrentQuoteAgreement(): QuoteAgreementDescriptor {
  return {
    version: QUOTE_ACCEPTANCE_AGREEMENT_VERSION,
    text: QUOTE_ACCEPTANCE_AGREEMENT_TEXT,
    hash: hashQuoteAgreementText(QUOTE_ACCEPTANCE_AGREEMENT_TEXT),
  };
}

export interface QuoteLinkDecisionInput {
  action: 'accept' | 'reject';
  signer?: { name?: string | null; title?: string | null };
  agreed?: boolean;
  agreementVersion?: string | null;
  agreementTextHash?: string | null;
  /** Fingerprint of the public quote content the signer was shown (computePublicQuoteFingerprint). */
  quoteFingerprint?: string | null;
  selectedOptionalQuoteItemRefs?: string[];
  comment?: string | null;
}

export interface QuoteLinkRequestContext {
  ip?: string | null;
  userAgent?: string | null;
}

/** A decision this module committed: what post-commit work needs, never sent to the browser. */
export interface CommittedQuoteLinkDecision {
  tenant: string;
  quoteId: string;
  decisionId: string;
  decision: 'accepted' | 'rejected';
}

export interface QuoteLinkDecisionHooks {
  /**
   * Runs once the decision's transaction has committed, never inside it. A throw is
   * logged and swallowed: the decision stands whatever post-commit work does.
   */
  afterCommit?: (committed: CommittedQuoteLinkDecision) => void | Promise<void>;
}

export type QuoteLinkInputProblem =
  | 'name_required'
  | 'agreement_required'
  | 'agreement_outdated'
  | 'comment_required'
  | 'invalid_selection'
  | 'too_long'
  | 'invalid_action'
  | 'fingerprint_required';

/** The quote as persisted by the decision transaction (minor units, as on the quotes row). */
export interface QuoteLinkCommittedSnapshot {
  subtotal: number;
  discount_total: number;
  tax: number;
  total_amount: number;
  /** Optional items that are selected after the decision. */
  selectedOptionalQuoteItemRefs: string[];
}

export type QuoteLinkDecisionOutcome =
  | { status: 'decided'; decision: 'accepted' | 'rejected'; decidedAt: string; committed: QuoteLinkCommittedSnapshot }
  | { status: 'already_decided'; decision: 'accepted' | 'rejected'; decidedAt: string }
  /** The MSP changed the quote after the page was rendered. */
  | { status: 'changed' }
  | { status: 'invalid_input'; problem: QuoteLinkInputProblem }
  /** Deliberately reason-free. */
  | { status: 'invalid_link' };

const INVALID_LINK: QuoteLinkDecisionOutcome = { status: 'invalid_link' };

type DecisionRow = { decision: 'accepted' | 'rejected'; decided_at: Date | string };

async function latestDecision(trx: Knex.Transaction, tenant: string, quoteId: string) {
  const row = await tenantDb(trx, tenant)
    .table('quote_decisions')
    .where({ quote_id: quoteId })
    .orderBy('decided_at', 'desc')
    .first<DecisionRow | undefined>('decision', 'decided_at');
  return row ?? null;
}

/**
 * The quote is no longer `sent`. If it was decided (by this link or another path) report
 * that decision's date; otherwise the MSP changed it. A caller holding a valid link may
 * be told this much: it reveals nothing about the token.
 */
async function settledOutcome(
  trx: Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<QuoteLinkDecisionOutcome> {
  const current = await tenantDb(trx, tenant)
    .table('quotes')
    .where({ quote_id: quoteId })
    .first<{ status: string } | undefined>('status');
  const existing = await latestDecision(trx, tenant, quoteId);
  if (existing && (current?.status === 'accepted' || current?.status === 'rejected')) {
    return { status: 'already_decided', decision: existing.decision, decidedAt: iso(existing.decided_at) };
  }
  return { status: 'changed' };
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

/** Input shape only; needs no quote data. Optional-item membership is checked separately, after the fingerprint. */
function validateShape(input: QuoteLinkDecisionInput): QuoteLinkInputProblem | null {
  const L = QUOTE_LINK_DECISION_LIMITS;
  if (input.action === 'reject') {
    const comment = typeof input.comment === 'string' ? input.comment.trim() : '';
    if (!comment) return 'comment_required';
    if (comment.length > L.comment) return 'too_long';
    return typeof input.quoteFingerprint === 'string' ? null : 'fingerprint_required';
  }
  if (input.action !== 'accept') return 'invalid_action';

  const name = typeof input.signer?.name === 'string' ? input.signer.name.trim() : '';
  if (!name) return 'name_required';
  const title = typeof input.signer?.title === 'string' ? input.signer.title.trim() : '';
  if (name.length > L.name || title.length > L.title) return 'too_long';
  if (input.agreed !== true) return 'agreement_required';

  const current = getCurrentQuoteAgreement();
  if (input.agreementVersion !== current.version || input.agreementTextHash !== current.hash) {
    return 'agreement_outdated';
  }

  const selected = input.selectedOptionalQuoteItemRefs ?? [];
  if (!Array.isArray(selected) || selected.length > L.selections) return 'invalid_selection';
  return typeof input.quoteFingerprint === 'string' ? null : 'fingerprint_required';
}

function resolveSelectedItemIds(
  input: QuoteLinkDecisionInput,
  itemIdByPublicRef: Map<string, string>,
  optionalItemIds: Set<string>,
): { problem: QuoteLinkInputProblem | null; ids: string[] } {
  if (input.action !== 'accept') return { problem: null, ids: [] };
  const ids: string[] = [];
  for (const ref of input.selectedOptionalQuoteItemRefs ?? []) {
    const id = typeof ref === 'string' ? itemIdByPublicRef.get(ref) : undefined;
    if (!id || !optionalItemIds.has(id)) return { problem: 'invalid_selection', ids: [] };
    ids.push(id);
  }
  return { problem: null, ids };
}

/** Re-read the quote as persisted (same transaction) so the caller renders what was committed, not what it sent. */
async function readCommittedSnapshot(
  trx: Knex.Transaction,
  tenant: string,
  quoteId: string,
  publicRefByItemId: Map<string, string>,
): Promise<QuoteLinkCommittedSnapshot> {
  const row = await tenantDb(trx, tenant)
    .table('quotes')
    .where({ quote_id: quoteId })
    .first<{ subtotal: unknown; discount_total: unknown; tax: unknown; total_amount: unknown }>(
      'subtotal', 'discount_total', 'tax', 'total_amount',
    );
  const selected = await tenantDb(trx, tenant)
    .table('quote_items')
    .where({ quote_id: quoteId, is_optional: true, is_selected: true })
    .orderBy('display_order')
    .select<Array<{ quote_item_id: string }>>('quote_item_id');
  return {
    subtotal: Number(row?.subtotal ?? 0),
    discount_total: Number(row?.discount_total ?? 0),
    tax: Number(row?.tax ?? 0),
    total_amount: Number(row?.total_amount ?? 0),
    selectedOptionalQuoteItemRefs: selected.flatMap((r) => {
      const ref = publicRefByItemId.get(r.quote_item_id);
      return ref ? [ref] : [];
    }),
  };
}

type TransactionResult = { outcome: QuoteLinkDecisionOutcome; committed?: CommittedQuoteLinkDecision };

async function submitInTransaction(
  trx: Knex.Transaction,
  token: string,
  input: QuoteLinkDecisionInput,
  ctx: QuoteLinkRequestContext,
): Promise<TransactionResult> {
  const committed: { value?: CommittedQuoteLinkDecision } = {};
  const outcome = await decideInTransaction(trx, token, input, ctx, committed);
  return { outcome, committed: committed.value };
}

async function decideInTransaction(
  trx: Knex.Transaction,
  token: string,
  input: QuoteLinkDecisionInput,
  ctx: QuoteLinkRequestContext,
  committed: { value?: CommittedQuoteLinkDecision },
): Promise<QuoteLinkDecisionOutcome> {
  // Re-resolve in this transaction: the submit, not the rendered page, is the authority.
  const resolved = await QuoteAccessLinks.resolve(token, { ip: ctx.ip, lockQuoteForDecision: true }, trx);
  if (resolved.status !== 'ok') return INVALID_LINK;

  const { tenant, quote, link, recipient } = resolved;

  if (resolved.readOnly || quote.status !== 'sent') {
    return settledOutcome(trx, tenant, quote.quote_id);
  }

  // The resolver took the parent lock before claiming the link. Content writers
  // use the same lock, and repeatable read keeps address and tax lookups stable
  // from fingerprint validation through snapshot capture.
  const locked = await tenantDb(trx, tenant)
    .table('quotes')
    .where({ quote_id: quote.quote_id })
    .forUpdate()
    .first<{ status: string } | undefined>('status');
  await tenantDb(trx, tenant)
    .table('quote_items')
    .where({ quote_id: quote.quote_id })
    .forUpdate()
    .select('quote_item_id');
  // A competing decision/edit may have committed while we waited for the lock.
  if (!locked || locked.status !== 'sent') {
    return settledOutcome(trx, tenant, quote.quote_id);
  }
  const shapeProblem = validateShape(input);
  if (shapeProblem) return { status: 'invalid_input', problem: shapeProblem };
  // Tax check, before the fingerprint: the fingerprint binds the signer to what the page showed,
  // but the stored totals may predate the current tax engine. Recompute them through it; if they
  // disagree, persist the corrected figures and report `changed` -- once. The reloaded page then
  // shows the corrected total under a fresh fingerprint, and submitting that succeeds. The write
  // commits with this transaction (a non-throwing return).
  if (await reconcileQuoteTotalsWithEngine(trx, tenant, quote.quote_id)) {
    return { status: 'changed' };
  }
  const fingerprint = await computePublicQuoteFingerprint(trx, tenant, quote.quote_id);
  if (!fingerprint || input.quoteFingerprint !== fingerprint) {
    return { status: 'changed' };
  }

  const optionalRows = await tenantDb(trx, tenant)
    .table('quote_items')
    .where({ quote_id: quote.quote_id, is_optional: true })
    .select<Array<{ quote_item_id: string }>>('quote_item_id');
  const itemIdByPublicRef = await loadPublicQuoteItemReferenceMap(trx, tenant, quote.quote_id);
  const resolvedSelection = resolveSelectedItemIds(
    input,
    itemIdByPublicRef,
    new Set(optionalRows.map((r) => r.quote_item_id)),
  );
  if (resolvedSelection.problem) return { status: 'invalid_input', problem: resolvedSelection.problem };
  const publicRefByItemId = new Map([...itemIdByPublicRef].map(([ref, id]) => [id, ref]));

  const accepting = input.action === 'accept';
  const agreement = getCurrentQuoteAgreement();
  const result = await decideQuote(
    {
      tenantId: tenant,
      quoteId: quote.quote_id,
      action: input.action,
      actor: {
        kind: 'access_link',
        linkId: link.link_id,
        contactId: recipient.contactId,
        email: recipient.email,
      },
      // The signer's email comes from the link, never from the form.
      signer: accepting
        ? { name: input.signer!.name!.trim(), email: recipient.email, title: input.signer?.title?.trim() || null }
        : { email: recipient.email },
      context: {
        ip: ctx.ip ?? null,
        userAgent: ctx.userAgent ?? null,
        agreementTextHash: accepting ? agreement.hash : null,
        agreementText: accepting ? agreement.text : null,
        agreementVersion: accepting ? agreement.version : null,
        contentFingerprint: fingerprint,
      },
      selections: accepting ? { selectedOptionalQuoteItemIds: resolvedSelection.ids } : undefined,
      comment: accepting ? null : input.comment!.trim(),
    },
    trx,
  );

  switch (result.status) {
    case 'decided': {
      committed.value = {
        tenant,
        quoteId: quote.quote_id,
        decisionId: result.decisionId,
        decision: accepting ? 'accepted' : 'rejected',
      };
      const row = await latestDecision(trx, tenant, quote.quote_id);
      return {
        status: 'decided',
        decision: accepting ? 'accepted' : 'rejected',
        decidedAt: row ? iso(row.decided_at) : new Date().toISOString(),
        committed: await readCommittedSnapshot(trx, tenant, quote.quote_id, publicRefByItemId),
      };
    }
    // Not reachable: the link sends no expected total (the fingerprint check covers it).
    case 'total_changed':
      return { status: 'changed' };
    case 'already_decided':
    case 'not_pending': {
      // Lost a race or repeated a submit, or the MSP moved the quote underneath the page.
      return settledOutcome(trx, tenant, quote.quote_id);
    }
    case 'changed':
      return { status: 'changed' };
    case 'not_found':
    case 'forbidden':
      return INVALID_LINK;
  }
}

/**
 * Accept or reject a quote through an email-link token. Safe to call from an
 * unauthenticated route; never throws for link problems.
 */
export async function submitQuoteLinkDecision(
  token: string,
  input: QuoteLinkDecisionInput,
  ctx: QuoteLinkRequestContext = {},
  hooks: QuoteLinkDecisionHooks = {},
): Promise<QuoteLinkDecisionOutcome> {
  if (!isWellFormedQuoteAccessToken(token) || !input || typeof input !== 'object') return INVALID_LINK;
  const knex = await getConnection();
  const submit = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await withTransaction(knex, async (trx) => {
          await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
          return submitInTransaction(trx, token, input, ctx);
        });
      } catch (error) {
        if ((error as { code?: string }).code !== '40001' || attempt >= 2) throw error;
      }
    }
  };
  const { outcome, committed } = await submit();
  if (committed && hooks.afterCommit) {
    try {
      await hooks.afterCommit(committed);
    } catch (error) {
      console.error(
        `Post-commit work failed for quote ${committed.quoteId} decision ${committed.decisionId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return outcome;
}
