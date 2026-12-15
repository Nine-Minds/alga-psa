/**
 * Server side of the public checkout acceptance page (plan 2026-11-09-asset-checkout-parity, S33 / F034).
 *
 * The page and the decision route both start from the raw token. The page view is an allow-list
 * projection: the items (asset name and tag), the agreement text and version from the REQUEST SNAPSHOT
 * (never the tenant's current settings), and the holder's display name. No IDs, client or commercial data.
 */
import { getConnection, resolveToken, tenantDb, type AcceptanceResolveFailure, AcceptanceError } from '@alga-psa/db';
import { recordCheckoutAcceptanceDecision } from '@alga-psa/shared/models/assetCheckoutModel';
import logger from '@alga-psa/core/logger';

export interface PublicAcceptanceView {
  holderName: string;
  items: Array<{ name: string; tag: string }>;
  agreementText: string;
  agreementVersion: string;
  /** Hash of the agreement text as displayed; echoed back by the form so the engine can verify it. */
  agreementHash: string;
  tenantName: string;
}

export type PublicAcceptanceLoad =
  | { status: 'ok'; view: PublicAcceptanceView }
  | { status: AcceptanceResolveFailure };

/** Read-only projection for a request already resolved by resolveToken. */
export async function buildPublicAcceptanceView(
  tenant: string,
  request: { request_id: string; contact_id: string | null; user_id: string | null; agreement_text: string; agreement_version: string; agreement_hash: string },
): Promise<PublicAcceptanceView | null> {
  const knex = await getConnection();
  const db = tenantDb(knex, tenant);
  const checkout = await db.table('checkouts').where({ acceptance_request_id: request.request_id }).first('item_kind', 'item_id');
  if (!checkout || checkout.item_kind !== 'asset') return null;
  const asset = await db.table('assets').where({ asset_id: checkout.item_id }).first('name', 'asset_tag');
  if (!asset) return null;

  let holderName = '';
  if (request.contact_id) {
    holderName = (await db.table('contacts').where({ contact_name_id: request.contact_id }).first('full_name'))?.full_name ?? '';
  } else if (request.user_id) {
    const user = await db.table('users').where({ user_id: request.user_id }).first('first_name', 'last_name');
    holderName = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
  }
  const tenantRow = await knex('tenants').where({ tenant }).first('client_name');
  return {
    holderName,
    items: [{ name: asset.name ?? '', tag: asset.asset_tag ?? '' }],
    agreementText: request.agreement_text,
    agreementVersion: request.agreement_version,
    agreementHash: request.agreement_hash,
    tenantName: tenantRow?.client_name ?? '',
  };
}

export async function loadPublicAcceptance(token: string, ip: string | null): Promise<PublicAcceptanceLoad> {
  const resolved = await resolveToken(token, { ip }, await getConnection());
  if (resolved.status !== 'ok') return { status: resolved.status };
  const view = await buildPublicAcceptanceView(resolved.tenant, resolved.request);
  return view ? { status: 'ok', view } : { status: 'invalid' };
}

export type PublicAcceptanceDecisionBody = {
  action?: unknown;
  signerName?: unknown;
  comment?: unknown;
  agreementHash?: unknown;
};

export type PublicAcceptanceDecisionOutcome =
  | { status: 'accepted' | 'declined'; created: boolean }
  | { status: AcceptanceResolveFailure }
  | { status: 'invalid_input'; field: 'signerName' | 'comment' | 'action' | 'agreementHash' }
  | { status: 'changed' };

const MAX_NAME = 200;
const MAX_COMMENT = 2000;

export interface SubmitDeps {
  /**
   * Called once after an accepted decision commits (queues the durable receipt job). A failure here is
   * logged and never changes the response.
   */
  afterCommit?: (committed: { tenant: string; decisionId: string }) => Promise<unknown> | void;
}

export async function submitPublicAcceptanceDecision(
  token: string,
  body: PublicAcceptanceDecisionBody,
  meta: { ip: string | null; userAgent: string | null },
  deps: SubmitDeps = {},
): Promise<PublicAcceptanceDecisionOutcome> {
  const action = body?.action;
  if (action !== 'accept' && action !== 'decline') return { status: 'invalid_input', field: 'action' };
  const signerName = typeof body.signerName === 'string' ? body.signerName.trim() : '';
  const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
  const agreementHash = typeof body.agreementHash === 'string' ? body.agreementHash : '';
  if (!agreementHash) return { status: 'invalid_input', field: 'agreementHash' };
  if (action === 'accept' && (!signerName || signerName.length > MAX_NAME)) return { status: 'invalid_input', field: 'signerName' };
  if (action === 'decline' && (!comment || comment.length > MAX_COMMENT)) return { status: 'invalid_input', field: 'comment' };
  if (comment.length > MAX_COMMENT) return { status: 'invalid_input', field: 'comment' };

  const knex = await getConnection();
  // Resolve first: it applies the rate limit and yields the request's recipient email for the signer record.
  const resolved = await resolveToken(token, { ip: meta.ip }, knex);
  if (resolved.status !== 'ok') return { status: resolved.status };

  try {
    const result = await recordCheckoutAcceptanceDecision(knex, undefined, {
      token,
      decision: action === 'accept' ? 'accepted' : 'declined',
      method: 'email_link',
      signer: { name: signerName || null, email: resolved.request.recipient_email },
      comment: comment || null,
      ip: meta.ip,
      userAgent: meta.userAgent,
      agreementHash,
    });
    if (result.created && result.decision.decision === 'accepted' && deps.afterCommit) {
      try {
        await deps.afterCommit({ tenant: result.decision.tenant, decisionId: result.decision.decision_id });
      } catch (error) {
        logger.error('[PublicAcceptance] Receipt enqueue failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { status: result.decision.decision, created: result.created };
  } catch (error) {
    if (error instanceof AcceptanceError) {
      switch (error.code) {
        case 'agreement_mismatch':
          return { status: 'changed' };
        case 'not_pending':
          return { status: 'decided' };
        case 'invalid':
        case 'expired':
        case 'revoked':
        case 'used':
        case 'decided':
        case 'rate_limited':
          return { status: error.code };
        default:
          break;
      }
    }
    // Never log the token.
    logger.error('[PublicAcceptance] Decision failed', { error: error instanceof Error ? error.message : 'unknown' });
    throw error;
  }
}
