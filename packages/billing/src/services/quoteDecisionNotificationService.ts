import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { formatCurrencyFromMinorUnits, isValidEmail } from '@alga-psa/core';
import { getConnection, tenantDb } from '@alga-psa/db';
import { createNotificationFromTemplateInternal } from '@alga-psa/notifications/actions';
import { getEmailNotificationService } from '@alga-psa/notifications';
import { getTenantDefaultLocale } from '@alga-psa/notifications/notifications/emailLocaleResolver';
import { resolveTenantAppBase } from '@alga-psa/tenancy/server';
import {
  claimDelivery,
  finishDelivery,
  type DeliveryLedger,
} from '@alga-psa/shared/lib/deliveryLedger';

export interface QuoteDecisionNotificationInput {
  tenant: string;
  quoteId: string;
  decisionId: string;
}

type QuoteDecisionType = 'accepted' | 'rejected';

interface DecisionRow {
  decision: QuoteDecisionType;
  method: string;
  actor_user_id: string | null;
  comment: string | null;
  signer_name: string | null;
  signer_title: string | null;
}

interface QuoteRow {
  quote_id: string;
  quote_number: string | null;
  version: number | null;
  client_id: string | null;
  total_amount: number | string | null;
  currency_code: string | null;
  created_by: string | null;
  opportunity_id: string | null;
}

interface Recipient {
  user_id: string;
  email: string | null;
}

interface QuoteDecisionFacts {
  decision: DecisionRow;
  quote: QuoteRow;
  clientName: string;
  displayNumber: string;
  quoteTotal: string;
  signerSummary: string;
  rejectionReason: string;
}

/**
 * Durable per-(decision, recipient, channel) delivery ledger. The shared claim
 * protocol (INSERT ... ON CONFLICT DO NOTHING, failed rows reclaimable) makes the
 * decision seam's after-commit hook and the email-link finalization path
 * idempotent even when both run for the same decision.
 */
export const QUOTE_DECISION_NOTIFICATION_LEDGER: DeliveryLedger = {
  table: 'quote_decision_notification_deliveries',
  keyColumns: ['decision_id', 'user_id', 'channel'],
};

const CHANNEL_IN_APP = 'in_app';
const CHANNEL_EMAIL = 'email';

const EMAIL_SUBTYPE_BY_DECISION: Record<QuoteDecisionType, string> = {
  accepted: 'Quote Accepted',
  rejected: 'Quote Rejected',
};

const EMAIL_TEMPLATE_BY_DECISION: Record<QuoteDecisionType, string> = {
  accepted: 'quote-accepted-msp-email',
  rejected: 'quote-rejected-msp-email',
};

const IN_APP_TEMPLATE_BY_DECISION: Record<QuoteDecisionType, string> = {
  accepted: 'quote-accepted',
  rejected: 'quote-rejected',
};

const IN_APP_TYPE_BY_DECISION: Record<QuoteDecisionType, 'success' | 'warning'> = {
  accepted: 'success',
  rejected: 'warning',
};

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function displayQuoteNumber(quote: QuoteRow): string {
  const base = quote.quote_number ?? `Draft ${quote.quote_id}`;
  return quote.version && quote.version > 1 ? `${base} v${quote.version}` : base;
}

function signerSummaryFor(decision: DecisionRow): string {
  const name = decision.signer_name?.trim();
  const title = decision.signer_title?.trim();
  if (name && title) return `${name}, ${title}`;
  return name || title || '';
}

function rejectionReasonFor(decision: DecisionRow): string {
  if (decision.decision !== 'rejected') return '';
  const comment = decision.comment?.trim();
  return comment && comment.length > 0 ? comment : '—';
}

async function loadFacts(
  db: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
  decisionId: string,
): Promise<QuoteDecisionFacts | null> {
  const decision = await tenantDb(db, tenant)
    .table('quote_decisions')
    .where({ quote_id: quoteId, decision_id: decisionId })
    .first<DecisionRow | undefined>(
      'decision', 'method', 'actor_user_id', 'comment', 'signer_name', 'signer_title',
    );
  if (!decision) return null;

  const quote = await tenantDb(db, tenant)
    .table('quotes')
    .where({ quote_id: quoteId })
    .first<QuoteRow | undefined>(
      'quote_id', 'quote_number', 'version', 'client_id', 'total_amount', 'currency_code', 'created_by',
      'opportunity_id',
    );
  if (!quote) return null;

  const client = quote.client_id
    ? await tenantDb(db, tenant)
        .table('clients')
        .where({ client_id: quote.client_id })
        .first<{ client_name: string | null } | undefined>('client_name')
    : undefined;

  const locale = await getTenantDefaultLocale(tenant, 'internal', db);

  return {
    decision,
    quote,
    clientName: client?.client_name?.trim() || 'the client',
    displayNumber: displayQuoteNumber(quote),
    quoteTotal: formatCurrencyFromMinorUnits(
      Number(quote.total_amount ?? 0),
      locale,
      quote.currency_code || 'USD',
    ),
    signerSummary: signerSummaryFor(decision),
    rejectionReason: rejectionReasonFor(decision),
  };
}

async function resolveRecipients(
  db: Knex | Knex.Transaction,
  tenant: string,
  facts: QuoteDecisionFacts,
  quoteId: string,
): Promise<Recipient[]> {
  const lastSender = await tenantDb(db, tenant)
    .table('quote_activities')
    .where({ quote_id: quoteId })
    .whereIn('activity_type', ['sent', 'resent'])
    .orderBy('created_at', 'desc')
    .orderBy('activity_id', 'desc')
    .first<{ performed_by: string | null } | undefined>('performed_by');

  const candidateIds = [facts.quote.created_by, lastSender?.performed_by]
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  // Accepted quotes linked to an opportunity also notify the opportunity owner.
  // The lookup is non-fatal: it must never suppress the creator/sender notifications.
  if (facts.decision.decision === 'accepted' && facts.quote.opportunity_id) {
    try {
      const opportunity = await tenantDb(db, tenant)
        .table('opportunities')
        .where({ opportunity_id: facts.quote.opportunity_id })
        .first<{ owner_id: string | null } | undefined>('owner_id');
      const ownerId = opportunity?.owner_id;
      if (typeof ownerId === 'string' && ownerId.length > 0) {
        candidateIds.push(ownerId);
      }
    } catch (error) {
      logger.warn('[quoteDecisionNotification] Could not resolve the opportunity owner', {
        tenant,
        quoteId,
        opportunityId: facts.quote.opportunity_id,
        error: errorMessage(error),
      });
    }
  }

  let uniqueIds = [...new Set(candidateIds)];
  if (facts.decision.method === 'msp_marked' && facts.decision.actor_user_id) {
    uniqueIds = uniqueIds.filter((id) => id !== facts.decision.actor_user_id);
  }
  if (uniqueIds.length === 0) return [];

  return await tenantDb(db, tenant)
    .table('users')
    .whereIn('user_id', uniqueIds)
    .where({ user_type: 'internal', is_inactive: false })
    .select('user_id', 'email') as Recipient[];
}

function inAppLink(quoteId: string): string {
  return `/msp/billing?tab=quotes&quoteId=${encodeURIComponent(quoteId)}&mode=detail`;
}

async function absoluteQuoteLink(
  db: Knex | Knex.Transaction,
  tenant: string,
  quoteId: string,
): Promise<string> {
  const link = inAppLink(quoteId);
  try {
    const canonicalBaseUrl = String(process.env.APP_URL ?? process.env.NEXTAUTH_URL ?? '').replace(/\/$/, '');
    const mspBase = await resolveTenantAppBase(tenant, 'msp', { knex: db });
    const baseUrl = mspBase.source === 'vanity' ? mspBase.baseUrl : canonicalBaseUrl;
    return `${baseUrl}${link}`;
  } catch (error) {
    logger.warn('[quoteDecisionNotification] Could not resolve the MSP app base URL', {
      tenant,
      quoteId,
      error: errorMessage(error),
    });
    return link;
  }
}

function templateData(facts: QuoteDecisionFacts): Record<string, string> {
  return {
    quoteNumber: facts.displayNumber,
    version: String(facts.quote.version ?? 1),
    clientName: facts.clientName,
    quoteTotal: facts.quoteTotal,
    signerName: facts.decision.signer_name?.trim() ?? '',
    signerTitle: facts.decision.signer_title?.trim() ?? '',
    signerSummary: facts.signerSummary,
    rejectionReason: facts.rejectionReason,
    decision: facts.decision.decision,
  };
}

async function deliverInApp(
  db: Knex | Knex.Transaction,
  tenant: string,
  facts: QuoteDecisionFacts,
  recipient: Recipient,
  quoteId: string,
  decisionId: string,
): Promise<void> {
  try {
    await createNotificationFromTemplateInternal(
      db,
      {
        tenant,
        user_id: recipient.user_id,
        template_name: IN_APP_TEMPLATE_BY_DECISION[facts.decision.decision],
        type: IN_APP_TYPE_BY_DECISION[facts.decision.decision],
        category: 'quotes',
        link: inAppLink(quoteId),
        data: templateData(facts),
        metadata: {
          quote_id: quoteId,
          decision_id: decisionId,
          decision: facts.decision.decision,
          method: facts.decision.method,
        },
      },
      {
        delivery: {
          ledger: QUOTE_DECISION_NOTIFICATION_LEDGER,
          key: { decision_id: decisionId, user_id: recipient.user_id, channel: CHANNEL_IN_APP },
        },
      },
    );
  } catch (error) {
    logger.error('[quoteDecisionNotification] In-app notification failed', {
      tenant,
      quoteId,
      decisionId,
      userId: recipient.user_id,
      error: errorMessage(error),
    });
  }
}

async function deliverEmail(
  db: Knex | Knex.Transaction,
  tenant: string,
  facts: QuoteDecisionFacts,
  recipient: Recipient,
  emailSubtypeId: number,
  quoteUrl: string,
  decisionId: string,
): Promise<void> {
  const key = { decision_id: decisionId, user_id: recipient.user_id, channel: CHANNEL_EMAIL };
  let claimed = false;
  try {
    claimed = await claimDelivery(db, QUOTE_DECISION_NOTIFICATION_LEDGER, tenant, key);
    if (!claimed) return;

    await getEmailNotificationService().sendNotification({
      mailClass: 'sales',
      tenant,
      userId: recipient.user_id,
      subtypeId: emailSubtypeId,
      emailAddress: recipient.email as string,
      templateName: EMAIL_TEMPLATE_BY_DECISION[facts.decision.decision],
      data: {
        ...templateData(facts),
        quoteUrl,
      },
    });

    await finishDelivery(db, QUOTE_DECISION_NOTIFICATION_LEDGER, tenant, key, 'sent');
  } catch (error) {
    logger.error('[quoteDecisionNotification] MSP quote decision email failed', {
      tenant,
      decisionId,
      userId: recipient.user_id,
      error: errorMessage(error),
    });
    if (claimed) {
      try {
        await finishDelivery(db, QUOTE_DECISION_NOTIFICATION_LEDGER, tenant, key, 'failed', {
          error: errorMessage(error),
          errorCode: 'send_failed',
        });
      } catch (finishError) {
        logger.error('[quoteDecisionNotification] Could not record the failed email delivery', {
          tenant,
          decisionId,
          userId: recipient.user_id,
          error: errorMessage(finishError),
        });
      }
    }
  }
}

/**
 * Notify the quote's MSP owner/sender that a client accepted or rejected it:
 * one in-app notification and one sales-class email per eligible recipient,
 * exactly once per (decision, recipient, channel).
 *
 * Safe to call from an after-commit hook and from the email-link finalization
 * path. Never throws to the caller: every channel and recipient is isolated so
 * a missing template, disabled setting or SMTP failure cannot fail the decision
 * or suppress the other channel.
 */
export async function notifyMspOfQuoteDecision(
  input: QuoteDecisionNotificationInput,
  knex?: Knex | Knex.Transaction,
): Promise<void> {
  const { tenant, quoteId, decisionId } = input;
  try {
    const db = knex ?? (await getConnection(tenant));
    const facts = await loadFacts(db, tenant, quoteId, decisionId);
    if (!facts) {
      logger.warn('[quoteDecisionNotification] Decision or quote not found; nothing to notify', {
        tenant,
        quoteId,
        decisionId,
      });
      return;
    }

    const recipients = await resolveRecipients(db, tenant, facts, quoteId);
    if (recipients.length === 0) return;

    for (const recipient of recipients) {
      await deliverInApp(db, tenant, facts, recipient, quoteId, decisionId);
    }

    const emailable = recipients.filter((recipient) => isValidEmail(recipient.email));
    if (emailable.length === 0) return;

    let emailSubtypeId: number | null = null;
    try {
      const subtype = await tenantDb(db, tenant)
        .table('notification_subtypes')
        .where({ name: EMAIL_SUBTYPE_BY_DECISION[facts.decision.decision] })
        .first<{ id: number } | undefined>('id');
      emailSubtypeId = subtype ? Number(subtype.id) : null;
    } catch (error) {
      logger.error('[quoteDecisionNotification] Could not resolve the email subtype', {
        tenant,
        decisionId,
        error: errorMessage(error),
      });
    }
    if (emailSubtypeId === null) {
      logger.warn('[quoteDecisionNotification] Email subtype missing; skipping the MSP email', {
        tenant,
        decisionId,
        subtype: EMAIL_SUBTYPE_BY_DECISION[facts.decision.decision],
      });
      return;
    }

    const quoteUrl = await absoluteQuoteLink(db, tenant, quoteId);
    for (const recipient of emailable) {
      await deliverEmail(db, tenant, facts, recipient, emailSubtypeId, quoteUrl, decisionId);
    }
  } catch (error) {
    logger.error('[quoteDecisionNotification] Failed to notify the MSP of a quote decision', {
      tenant,
      quoteId,
      decisionId,
      error: errorMessage(error),
    });
  }
}
