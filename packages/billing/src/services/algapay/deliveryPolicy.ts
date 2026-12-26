import type {
  AlgaPayGrant,
  CommunicationOwner,
  EnabledCapabilities,
} from '@alga-psa/shared/lib/algapay';
import type {
  AlgapayCommunicationKind,
  AlgapayConnectionStateJson,
  AlgapayDeliveryMode,
} from '@alga-psa/db';
import type { AlgaPayDeliveryMode } from './publishPolicy';

/**
 * Pure, CE-safe delivery routing, capability, consent, and single-owner policy
 * for AlgaPay invoice delivery (plan pl-9b55ce36, slice S8, feature F008).
 *
 * Zero DB, network, or EE imports so Essentials (CE) and Pro (EE) share one
 * exact deterministic decision engine across interactive sends, batch/scheduled
 * jobs, and automatic triggers.
 */

export const ALGAPAY_DELIVERY_REQUIRED_GRANTS: readonly AlgaPayGrant[] = [
  'deliveries:write',
  'deliveries:read',
] as const;

export type AlgaPayDeliveryOwner = 'psa' | 'algapay';

export type AlgaPayDeliveryIncompatibilityCode =
  | 'local_sender_unavailable'
  | 'connection_unusable'
  | 'missing_delivery_grants'
  | 'delegated_delivery_unsupported'
  | 'delegation_not_published'
  | 'delegation_not_found'
  | 'pdf_transfer_prohibited'
  | 'contact_sharing_prohibited'
  | 'communication_owner_conflict';

export interface AlgaPayDeliveryPolicyInput {
  /** Explicit per-send mode override (takes precedence over resolved preferences). */
  requestedMode?: AlgaPayDeliveryMode | null;
  /** Resolved 4-level preference delivery mode (defaults to `'automatic'`). */
  preferencesDeliveryMode?: AlgapayDeliveryMode | null;
  /**
   * True ONLY when the tenant has a configured local outbound email provider/sender
   * (distinct from an unconfigured local setup or silent system fallback).
   */
  hasConfiguredLocalSender: boolean;
  /** Whether this invoice has an AlgaPay delegation row. */
  hasDelegation: boolean;
  /** Whether the delegation has been published remotely (`remote_request_id` is non-empty). */
  delegationPublished: boolean;
  /** Whether the AlgaPay connection is ready, active, non-revoked, non-fenced, and not transferring. */
  connectionUsable: boolean;
  /** Grants held by the connection (`connection.grants.granted`). */
  grants?: readonly string[] | null;
  /** Enabled capabilities advertised by AlgaPay (`connection.capabilities.enabled`). */
  capabilities?: Partial<EnabledCapabilities> | Record<string, boolean> | null;
  /** Resolved data-sharing consent from the 4-level preference chain. */
  sharingConsent: {
    shareContact: boolean;
    shareDescription: boolean;
    sharePdf: boolean;
  };
  /**
   * Whether the invoice send requires PDF attachment/sharing (default `true`).
   * When delegated delivery is selected and PDF attachment is required, both
   * `sharingConsent.sharePdf` and `capabilities.pdf_transfer` must be true.
   */
  requirePdfAttachment?: boolean;
  /**
   * Whether delegated delivery requires recipient contact sharing consent (default `true`).
   */
  requireContactSharing?: boolean;
  /**
   * Existing pinned communication owner on `algapay_delivery_records` for this
   * `(delegation_id, communication_key)`, if any. Enforces one owner per communication
   * and rejects silent cross-owner switches.
   */
  existingCommunicationOwner?: AlgaPayDeliveryOwner | null;
}

export type AlgaPayDeliveryRouteDecision =
  | {
      ok: true;
      mode: AlgaPayDeliveryMode;
      owner: AlgaPayDeliveryOwner;
      suppressPaymentLink: boolean;
      reportToAlgaPay: boolean;
      sharePdfWithAlgaPay: boolean;
      shareContactWithAlgaPay: boolean;
    }
  | {
      ok: false;
      mode: AlgaPayDeliveryMode;
      code: AlgaPayDeliveryIncompatibilityCode;
      message: string;
      messageKey: string;
    };

const INCOMPATIBILITY_MESSAGES: Record<
  AlgaPayDeliveryIncompatibilityCode,
  { message: string; messageKey: string }
> = {
  local_sender_unavailable: {
    message:
      'No configured local email sender is available for this tenant. Configure outbound email settings or choose AlgaPay delegated delivery.',
    messageKey: 'msp/invoicing:sendEmail.deliveryErrors.localSenderUnavailable',
  },
  connection_unusable: {
    message:
      'AlgaPay delegated delivery is unavailable because the AlgaPay connection is not active and ready.',
    messageKey: 'msp/invoicing:sendEmail.deliveryErrors.connectionUnusable',
  },
  missing_delivery_grants: {
    message:
      'AlgaPay delegated delivery requires deliveries:write and deliveries:read grants on the AlgaPay connection.',
    messageKey: 'msp/invoicing:sendEmail.deliveryErrors.missingDeliveryGrants',
  },
  delegated_delivery_unsupported: {
    message:
      'AlgaPay delegated delivery is not enabled on this merchant connection.',
    messageKey: 'msp/invoicing:sendEmail.deliveryErrors.delegatedDeliveryUnsupported',
  },
  delegation_not_published: {
    message:
      'This invoice is still provisioning in AlgaPay. Wait for publication to finish, retry sync, or choose local/nonpayment delivery.',
    messageKey: 'msp/invoicing:sendEmail.deliveryErrors.delegationNotPublished',
  },
  delegation_not_found: {
    message:
      'AlgaPay delegated delivery requires an active AlgaPay delegation for this invoice.',
    messageKey: 'msp/invoicing:sendEmail.deliveryErrors.delegationNotFound',
  },
  pdf_transfer_prohibited: {
    message:
      'AlgaPay delegated delivery cannot attach the invoice PDF because PDF sharing consent or the pdf_transfer capability is disabled.',
    messageKey: 'msp/invoicing:sendEmail.deliveryErrors.pdfTransferProhibited',
  },
  contact_sharing_prohibited: {
    message:
      'AlgaPay delegated delivery requires recipient contact sharing consent before sending.',
    messageKey: 'msp/invoicing:sendEmail.deliveryErrors.contactSharingProhibited',
  },
  communication_owner_conflict: {
    message:
      'This invoice communication is already owned by another delivery channel and cannot switch owners.',
    messageKey: 'msp/invoicing:sendEmail.deliveryErrors.communicationOwnerConflict',
  },
};

function incompatibility(
  mode: AlgaPayDeliveryMode,
  code: AlgaPayDeliveryIncompatibilityCode,
): Extract<AlgaPayDeliveryRouteDecision, { ok: false }> {
  const details = INCOMPATIBILITY_MESSAGES[code];
  return {
    ok: false,
    mode,
    code,
    message: details.message,
    messageKey: details.messageKey,
  };
}

function hasAllDeliveryGrants(grants: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(grants)) return false;
  const set = new Set(grants);
  return ALGAPAY_DELIVERY_REQUIRED_GRANTS.every((grant) => set.has(grant));
}

function hasWriteDeliveryGrant(grants: readonly string[] | null | undefined): boolean {
  return Array.isArray(grants) && grants.includes('deliveries:write');
}

function evaluateDelegatedEligibility(
  input: AlgaPayDeliveryPolicyInput,
): AlgaPayDeliveryIncompatibilityCode | null {
  if (!input.hasDelegation) {
    return 'delegation_not_found';
  }
  if (!input.connectionUsable) {
    return 'connection_unusable';
  }
  if (!hasAllDeliveryGrants(input.grants)) {
    return 'missing_delivery_grants';
  }
  const caps = input.capabilities ?? {};
  if (caps.delegated_delivery !== true) {
    return 'delegated_delivery_unsupported';
  }
  if (!input.delegationPublished) {
    return 'delegation_not_published';
  }
  const requireContact = input.requireContactSharing !== false;
  if (requireContact && !input.sharingConsent.shareContact) {
    return 'contact_sharing_prohibited';
  }
  const requirePdf = input.requirePdfAttachment !== false;
  if (requirePdf && (!input.sharingConsent.sharePdf || caps.pdf_transfer !== true)) {
    return 'pdf_transfer_prohibited';
  }
  return null;
}

/**
 * Evaluates the canonical S8 invoice delivery decision BEFORE PDF dispatch or email transport.
 *
 * Rules:
 *  - `nonpayment`: local delivery (`owner: 'psa'`) with `suppressPaymentLink: true`; rejects if
 *    the communication is already pinned to `'algapay'` or no configured local sender exists.
 *  - `local`: local delivery (`owner: 'psa'`); requires a configured local sender and rejects
 *    cross-owner switches if already pinned to `'algapay'`.
 *  - `delegated`: AlgaPay delivery (`owner: 'algapay'`); requires published delegation, usable
 *    connection, `deliveries:write` + `deliveries:read` grants, `delegated_delivery` capability,
 *    contact sharing consent, and PDF sharing consent + `pdf_transfer` capability (when PDF is required).
 *  - `automatic` (default): honors any existing pinned owner first; otherwise prefers a configured
 *    local sender (`owner: 'psa'`), falling back to authorized AlgaPay delegated delivery only when
 *    all delegated preconditions, capabilities, and sharing consents are satisfied.
 */
export function evaluateAlgaPayDeliveryPolicy(
  input: AlgaPayDeliveryPolicyInput,
): AlgaPayDeliveryRouteDecision {
  const mode: AlgaPayDeliveryMode =
    input.requestedMode ?? input.preferencesDeliveryMode ?? 'automatic';
  const existingOwner = input.existingCommunicationOwner ?? null;
  const canReportToAlgaPay =
    input.hasDelegation &&
    input.connectionUsable &&
    hasWriteDeliveryGrant(input.grants);
  const caps = input.capabilities ?? {};

  if (mode === 'nonpayment') {
    if (existingOwner === 'algapay') {
      return incompatibility(mode, 'communication_owner_conflict');
    }
    if (!input.hasConfiguredLocalSender) {
      return incompatibility(mode, 'local_sender_unavailable');
    }
    return {
      ok: true,
      mode,
      owner: 'psa',
      suppressPaymentLink: true,
      reportToAlgaPay: canReportToAlgaPay && input.delegationPublished,
      sharePdfWithAlgaPay: false,
      shareContactWithAlgaPay: false,
    };
  }

  if (mode === 'local') {
    if (existingOwner === 'algapay') {
      return incompatibility(mode, 'communication_owner_conflict');
    }
    if (!input.hasConfiguredLocalSender) {
      return incompatibility(mode, 'local_sender_unavailable');
    }
    return {
      ok: true,
      mode,
      owner: 'psa',
      suppressPaymentLink: false,
      reportToAlgaPay: canReportToAlgaPay,
      sharePdfWithAlgaPay: false,
      shareContactWithAlgaPay: false,
    };
  }

  if (mode === 'delegated') {
    if (existingOwner === 'psa') {
      return incompatibility(mode, 'communication_owner_conflict');
    }
    const blocker = evaluateDelegatedEligibility(input);
    if (blocker) {
      return incompatibility(mode, blocker);
    }
    return {
      ok: true,
      mode,
      owner: 'algapay',
      suppressPaymentLink: false,
      reportToAlgaPay: true,
      sharePdfWithAlgaPay: Boolean(input.sharingConsent.sharePdf && caps.pdf_transfer === true),
      shareContactWithAlgaPay: Boolean(input.sharingConsent.shareContact),
    };
  }

  // mode === 'automatic'
  if (existingOwner === 'psa') {
    if (!input.hasConfiguredLocalSender) {
      return incompatibility(mode, 'local_sender_unavailable');
    }
    return {
      ok: true,
      mode,
      owner: 'psa',
      suppressPaymentLink: false,
      reportToAlgaPay: canReportToAlgaPay,
      sharePdfWithAlgaPay: false,
      shareContactWithAlgaPay: false,
    };
  }

  if (existingOwner === 'algapay') {
    const blocker = evaluateDelegatedEligibility(input);
    if (blocker) {
      return incompatibility(mode, blocker);
    }
    return {
      ok: true,
      mode,
      owner: 'algapay',
      suppressPaymentLink: false,
      reportToAlgaPay: true,
      sharePdfWithAlgaPay: Boolean(input.sharingConsent.sharePdf && caps.pdf_transfer === true),
      shareContactWithAlgaPay: Boolean(input.sharingConsent.shareContact),
    };
  }

  // No existing pinned owner: prefer configured local sender first.
  if (input.hasConfiguredLocalSender) {
    return {
      ok: true,
      mode,
      owner: 'psa',
      suppressPaymentLink: false,
      reportToAlgaPay: canReportToAlgaPay,
      sharePdfWithAlgaPay: false,
      shareContactWithAlgaPay: false,
    };
  }

  // Local sender absent: fall back to authorized AlgaPay delegated delivery if eligible,
  // surfacing the exact capability/consent/provisioning incompatibility when blocked.
  if (input.hasDelegation) {
    const blocker = evaluateDelegatedEligibility(input);
    if (blocker) {
      return incompatibility(mode, blocker);
    }
    return {
      ok: true,
      mode,
      owner: 'algapay',
      suppressPaymentLink: false,
      reportToAlgaPay: true,
      sharePdfWithAlgaPay: Boolean(input.sharingConsent.sharePdf && caps.pdf_transfer === true),
      shareContactWithAlgaPay: Boolean(input.sharingConsent.shareContact),
    };
  }

  return incompatibility(mode, 'local_sender_unavailable');
}

/**
 * Resolves the `delivery.original` owner declared on `POST /v1/payment-requests`
 * during invoice finalization (S7 publish alignment).
 *
 * Keeps `'psa'` as the default whenever local delivery is preferred or delegated
 * delivery preconditions are not met (preserving all S7 defaults and tests).
 */
export function resolvePublishOriginalDeliveryOwner(input: {
  deliveryMode: AlgapayDeliveryMode;
  hasConfiguredLocalSender: boolean;
  grants?: readonly string[] | null;
  connectionCapabilities?: AlgapayConnectionStateJson | null;
  sharingConsent: {
    shareContact: boolean;
    sharePdf: boolean;
  };
}): CommunicationOwner {
  if (input.deliveryMode === 'local' || input.deliveryMode === 'nonpayment') {
    return 'psa';
  }
  const caps = input.connectionCapabilities?.enabled ?? {};
  const delegatedCapable =
    caps.delegated_delivery === true &&
    hasAllDeliveryGrants(input.grants) &&
    input.sharingConsent.shareContact === true &&
    input.sharingConsent.sharePdf === true &&
    caps.pdf_transfer === true;

  if (input.deliveryMode === 'delegated') {
    return delegatedCapable ? 'algapay' : 'psa';
  }

  // automatic: prefer configured local sender; declare 'algapay' only when no local sender
  // is configured and delegated delivery is fully authorized & consented.
  if (!input.hasConfiguredLocalSender && delegatedCapable) {
    return 'algapay';
  }
  return 'psa';
}

/**
 * Formats the canonical `communication_key` stored in `algapay_delivery_records`.
 * Matches the DB schema comment: `'original' | 'revision:<n>' | 'reminder:<n>' | 'receipt:<transaction id>'`.
 */
export function buildAlgaPayCommunicationKey(
  kind: AlgapayCommunicationKind,
  qualifier?: string | number | null,
): string {
  if (kind === 'original') return 'original';
  const suffix =
    qualifier !== undefined && qualifier !== null && String(qualifier).trim() !== ''
      ? String(qualifier).trim()
      : '1';
  return `${kind}:${suffix}`;
}

/** Maps a `communication_key` back to its `communication_kind`. */
export function parseAlgaPayCommunicationKind(communicationKey: string): AlgapayCommunicationKind {
  const lower = communicationKey.trim().toLowerCase();
  if (lower === 'original') return 'original';
  if (lower.startsWith('revision:')) return 'revision';
  if (lower.startsWith('reminder:')) return 'reminder';
  if (lower.startsWith('receipt:')) return 'receipt';
  return 'original';
}

/** Builds a stable opaque `send_reference` scoped to delegation, communication, and resend count. */
export function buildAlgaPaySendReference(
  delegationId: string,
  communicationKey: string,
  resendCount: number,
  uniqueToken: string,
): string {
  const safeKey = communicationKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
  const safeDel = delegationId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
  const safeTok = uniqueToken.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  return `send_${safeDel}_${safeKey}_r${Math.max(0, Math.floor(resendCount))}_${safeTok}`.slice(0, 128);
}

/** Builds the deterministic `Idempotency-Key` for a delivery creation intent. */
export function buildAlgaPayDeliveryIdempotencyKey(sendReference: string): string {
  return `delivery:create:${sendReference}`;
}

/** Builds the deterministic `Idempotency-Key` for a delivery status-update intent. */
export function buildAlgaPayDeliveryStatusIdempotencyKey(
  sendReference: string,
  status: string,
  eventRef: string,
): string {
  return `delivery:status:${sendReference}:${status}:${eventRef}`.slice(0, 200);
}
