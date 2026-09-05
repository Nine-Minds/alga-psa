/**
 * Tenant-scoped persistence for agreement acceptance (task 29.8.73).
 *
 * Every write appends a NEW row keyed to (user, agreement, version) — a repeat
 * submit of the same version is idempotent and returns the existing row, while
 * accepting a newer version inserts a second row. Rows are never updated or
 * deleted; the `agreement_acceptances_identity_unique` constraint makes that
 * structural. Each row records the version and the sha256 content hash of the
 * rendered terms the user accepted, so an acceptance is always pinned to exact
 * text that was shown.
 *
 * All functions take a tenant-scoped facade (`tenantDb`) so the tenant
 * predicate is applied structurally; callers open the connection/transaction
 * and bind it (see @alga-psa/db).
 */
import { randomUUID } from 'node:crypto';
import { type TenantDb } from '@alga-psa/db';
import {
  AGREEMENT_ACCEPTANCE_TABLE,
  CURRENT_MASTER_TERMS,
  isAcceptableTypedConfirmation,
  isScrollEvidenceAcceptable,
  isCurrentTermsScrollEvidence,
  type ScrollEvidence,
} from './agreement-terms';

export interface AgreementAcceptanceRecord {
  acceptanceId: string;
  tenant: string;
  userId: string;
  clientId: string | null;
  agreementId: string;
  version: string;
  contentHash: string;
  typedConfirmation: string;
  readToEnd: boolean;
  scrollEvidence: ScrollEvidence | null;
  ipAddress: string | null;
  userAgent: string | null;
  acceptedAt: Date;
  createdAt: Date;
  /** True when the row matches the currently published version AND hash. */
  isCurrent: boolean;
}

interface AcceptanceRow {
  tenant: string;
  acceptance_id: string;
  user_id: string;
  client_id: string | null;
  agreement_id: string;
  version: string;
  content_hash: string;
  typed_confirmation: string;
  read_to_end: boolean;
  scroll_evidence: unknown;
  ip_address: string | null;
  user_agent: string | null;
  accepted_at: Date;
  created_at: Date;
}

export class AgreementAcceptanceValidationError extends Error {
  readonly code: 'typed-confirmation-invalid' | 'scroll-evidence-invalid';

  constructor(code: 'typed-confirmation-invalid' | 'scroll-evidence-invalid', message: string) {
    super(message);
    this.name = 'AgreementAcceptanceValidationError';
    this.code = code;
  }
}

function mapRow(row: AcceptanceRow): AgreementAcceptanceRecord {
  const isCurrent =
    row.agreement_id === CURRENT_MASTER_TERMS.agreementId &&
    row.version === CURRENT_MASTER_TERMS.version &&
    row.content_hash === CURRENT_MASTER_TERMS.contentHash;

  return {
    acceptanceId: row.acceptance_id,
    tenant: row.tenant,
    userId: row.user_id,
    clientId: row.client_id ?? null,
    agreementId: row.agreement_id,
    version: row.version,
    contentHash: row.content_hash,
    typedConfirmation: row.typed_confirmation,
    readToEnd: row.read_to_end,
    scrollEvidence: isScrollEvidenceAcceptable(row.scroll_evidence)
      ? (row.scroll_evidence as ScrollEvidence)
      : null,
    ipAddress: row.ip_address ?? null,
    userAgent: row.user_agent ?? null,
    acceptedAt: row.accepted_at,
    createdAt: row.created_at,
    isCurrent,
  };
}

export interface RecordAgreementAcceptanceInput {
  tenant: string;
  userId: string;
  clientId: string | null;
  /** The raw value the reader typed (case/whitespace preserved). */
  typedConfirmation: string;
  scrollEvidence: unknown;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface RecordAgreementAcceptanceResult {
  /** False when the same (user, agreement, version) had already been accepted. */
  created: boolean;
  record: AgreementAcceptanceRecord;
}

/**
 * Appends an acceptance for the CURRENT Master Terms version.
 *
 * Server-side validation: re-checks the typed confirmation and the scroll
 * evidence identity and completion semantics, and stamps the row with
 * the served version + content hash. Repeat submits for the same version return
 * the existing row without writing again.
 *
 * @throws AgreementAcceptanceValidationError when validation fails.
 */
export async function recordAgreementAcceptance(
  db: TenantDb,
  input: RecordAgreementAcceptanceInput
): Promise<RecordAgreementAcceptanceResult> {
  const { tenant, userId, clientId } = input;

  if (!isAcceptableTypedConfirmation(input.typedConfirmation)) {
    throw new AgreementAcceptanceValidationError(
      'typed-confirmation-invalid',
      'To accept, type "yes" exactly.'
    );
  }
  if (!isCurrentTermsScrollEvidence(input.scrollEvidence)) {
    throw new AgreementAcceptanceValidationError(
      'scroll-evidence-invalid',
      'The agreement must be read to the end before it can be accepted.'
    );
  }

  const { agreementId, version, contentHash } = CURRENT_MASTER_TERMS;

  // Idempotency: a prior acceptance of the same version wins.
  const existing = await db
    .table<AcceptanceRow>(AGREEMENT_ACCEPTANCE_TABLE)
    .where({ user_id: userId, agreement_id: agreementId, version })
    .first();
  if (existing) {
    return { created: false, record: mapRow(existing) };
  }

  const now = new Date();
  const row: AcceptanceRow = {
    tenant,
    acceptance_id: randomUUID(),
    user_id: userId,
    client_id: clientId,
    agreement_id: agreementId,
    version,
    content_hash: contentHash,
    typed_confirmation: input.typedConfirmation,
    read_to_end: true,
    scroll_evidence: input.scrollEvidence,
    ip_address: input.ipAddress ?? null,
    user_agent: input.userAgent ?? null,
    accepted_at: now,
    created_at: now,
  };

  try {
    // jsonb column: serialize only for the wire; the returned record keeps the
    // structured object so the create path agrees with every read path.
    await db
      .table(AGREEMENT_ACCEPTANCE_TABLE)
      .insert({ ...row, scroll_evidence: JSON.stringify(input.scrollEvidence) });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === '23505') {
      // Concurrent repeat submit lost the race — return the committed row.
      const winner = await db
        .table<AcceptanceRow>(AGREEMENT_ACCEPTANCE_TABLE)
        .where({ user_id: userId, agreement_id: agreementId, version })
        .first();
      if (winner) {
        return { created: false, record: mapRow(winner) };
      }
    }
    throw error;
  }

  return { created: true, record: mapRow(row) };
}

/**
 * Latest acceptance (any version) recorded by a given portal user for the
 * Master Terms. `null` when the user has never accepted.
 */
export async function getLatestAcceptanceForUser(
  db: TenantDb,
  input: { userId: string }
): Promise<AgreementAcceptanceRecord | null> {
  const row = await db
    .table<AcceptanceRow>(AGREEMENT_ACCEPTANCE_TABLE)
    .where({
      user_id: input.userId,
      agreement_id: CURRENT_MASTER_TERMS.agreementId,
    })
    .orderBy('accepted_at', 'desc')
    .first();

  return row ? mapRow(row) : null;
}

/**
 * Whether the given client (a portal "company") has accepted the CURRENT
 * Master Terms version and hash. This is the per-customer predicate behind the
 * appliance-install / appliance-license-order gate: any user of the client may
 * accept on the company's behalf; the row stores who did.
 */
export async function getCurrentAgreementAcceptanceForClient(
  db: TenantDb,
  input: { clientId: string }
): Promise<AgreementAcceptanceRecord | null> {
  const row = await db
    .table<AcceptanceRow>(AGREEMENT_ACCEPTANCE_TABLE)
    .where({
      client_id: input.clientId,
      agreement_id: CURRENT_MASTER_TERMS.agreementId,
      version: CURRENT_MASTER_TERMS.version,
      content_hash: CURRENT_MASTER_TERMS.contentHash,
    })
    .orderBy('accepted_at', 'desc')
    .first();

  return row ? mapRow(row) : null;
}
