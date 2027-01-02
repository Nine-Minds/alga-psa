import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { requireOutboundEmailAdmin } from '@alga-psa/integrations/lib/mspOutboundEmailAccess';
import type { QuarantineReason } from '@alga-psa/shared/services/email/inboundQuarantineConstants';
import { EmailConversationError } from './errors';
import { HELD_SOURCES, heldSourceStorage } from './heldSources';

export interface HeldReply {
  quarantineId: string;
  reason: QuarantineReason;
  senderAuthenticated: boolean;
  evidence: Record<string, unknown>;
  heldAt: Date;
  expiresAt: Date;
  resolution: string | null;
}

export type HeldReplySourceResult =
  | { status: 'not_held' }
  | { status: 'expired'; held: HeldReply }
  /** `source` is the original message, reply tokens included. Never log it or send it to a client as is. */
  | { status: 'available'; held: HeldReply; source: Buffer; sha256: string };

/**
 * Server-internal read of a held reply. The tenant is the acting user's own; there is no
 * parameter that could name another.
 */
export async function readHeldReplySource(
  knex: Knex, user: Parameters<typeof requireOutboundEmailAdmin>[0], quarantineId: string,
): Promise<HeldReplySourceResult> {
  if (!user?.tenant || !(await requireOutboundEmailAdmin(user, knex)).allowed) {
    throw new EmailConversationError('EMAIL_HELD_SOURCE_FORBIDDEN');
  }
  const row = await tenantDb(knex, user.tenant).table(HELD_SOURCES).where({ quarantine_id: quarantineId }).first();
  if (!row) return { status: 'not_held' };
  const held: HeldReply = {
    quarantineId: row.quarantine_id, reason: row.reason, senderAuthenticated: row.sender_authenticated,
    evidence: row.evidence, heldAt: row.held_at, expiresAt: row.expires_at, resolution: row.resolution,
  };
  // Retention is over at expiry, whether or not the cleanup run has reached the object yet.
  if (row.purged_at || row.expires_at <= new Date()) return { status: 'expired', held };
  const source = await (await heldSourceStorage()).download(row.object_key);
  if (createHash('sha256').update(source).digest('hex') !== row.source_sha256) {
    throw new EmailConversationError('EMAIL_HELD_SOURCE_CORRUPT');
  }
  return { status: 'available', held, source, sha256: row.source_sha256 };
}
