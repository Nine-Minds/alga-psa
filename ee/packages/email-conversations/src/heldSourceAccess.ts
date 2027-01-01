import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { requireOutboundEmailAdmin } from '@alga-psa/integrations/lib/mspOutboundEmailAccess';
import type { InboundProviderType } from '@alga-psa/shared/interfaces/inbound-email.interfaces';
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

export interface HeldSourceRow {
  quarantine_id: string;
  provider_id: string;
  reason: QuarantineReason;
  sender_authenticated: boolean;
  evidence: Record<string, unknown> & {
    provider_type: InboundProviderType;
    receiving_address: string | null;
    mailbox_ids: string[];
    sender_address: string | null;
    message_id: string | null;
  };
  held_at: Date;
  expires_at: Date;
  resolution: 'released' | 'dismissed' | null;
  released_publication_id: string | null;
  released_conversation_id: string | null;
  purged_at: Date | null;
  object_key: string;
  source_sha256: string;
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
  const row = await tenantDb(knex, user.tenant).table<HeldSourceRow>(HELD_SOURCES).where({ quarantine_id: quarantineId }).first();
  return row ? readVerifiedHeldReplySource(row) : { status: 'not_held' };
}

export async function readVerifiedHeldReplySource(
  row: HeldSourceRow,
): Promise<Exclude<HeldReplySourceResult, { status: 'not_held' }>> {
  const held: HeldReply = {
    quarantineId: row.quarantine_id, reason: row.reason, senderAuthenticated: row.sender_authenticated,
    evidence: row.evidence, heldAt: row.held_at, expiresAt: row.expires_at, resolution: row.resolution,
  };
  // Retention is over at expiry, whether or not the cleanup run has reached the object yet.
  if (row.purged_at || row.expires_at <= new Date()) return { status: 'expired', held };
  const source = await heldSourceStorage().then((storage) => storage.download(row.object_key)).catch(() => {
    throw new EmailConversationError('EMAIL_HELD_SOURCE_UNAVAILABLE');
  });
  if (createHash('sha256').update(source).digest('hex') !== row.source_sha256) {
    throw new EmailConversationError('EMAIL_HELD_SOURCE_CORRUPT');
  }
  return { status: 'available', held, source, sha256: row.source_sha256 };
}
