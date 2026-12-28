import { createTenantKnex, tenantDb, requireTenantId } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { checkPortalInvitationLimit, formatRateLimitError } from '@alga-psa/auth';
import crypto from 'crypto';
import { Knex } from 'knex';
import { withTransaction } from '@alga-psa/db';
import {
  invitationAddressBelongsToContact,
  invitationRefusedAtUseTime,
  normalizedInvitationAddressSql,
} from '../lib/portalInvitationStateQuery';

export interface PortalInvitation {
  invitation_id: string;
  contact_id: string;
  token: string;
  email: string;
  expires_at: Date;
  created_at: Date;
  used_at?: Date;
  metadata: Record<string, any>;
}

/**
 * A history row with the contact's own standing attached, so the reader can
 * apply the same refusals verifyToken applies to the link itself.
 */
export interface PortalInvitationHistoryRow extends PortalInvitation {
  contact_email: string | null;
  /** Every address the contact can receive at, its primary one first. */
  contact_emails: Array<string | null>;
  contact_inactive: boolean | null;
}

interface PortalInvitationVerificationRow extends PortalInvitation {
  tenant: string;
  full_name: string;
  contact_email: string;
  contact_inactive?: boolean | null;
  /**
   * The contact's additional address that the invitation was mailed to, or NULL
   * when none of them is. The join below narrows the contact's additional
   * addresses to the single one that could match, so the address set this row
   * carries is "primary, plus the one additional address that is the same
   * mailbox" — all `invitationAddressBelongsToContact` needs to decide.
   */
  matched_additional_email?: string | null;
  client_name?: string | null;
}

export interface TokenVerificationResult {
  valid: boolean;
  tenant?: string;
  contact?: {
    contact_name_id: string;
    full_name: string;
    email: string;
    client_name: string;
  };
  invitation?: PortalInvitation;
  error?: string;
  errorCode?: 'INVALID_OR_EXPIRED_TOKEN' | 'VERIFICATION_FAILED';
}

const PORTAL_INVITATION_TENANT_DISCOVERY = 'tenant-discovery';

/**
 * How long an expired invitation is kept before it is deleted. Expiry is a
 * state the MSP has to be able to see ("who never used their invitation?"), so
 * rows are retained well past it instead of being swept the moment they lapse.
 */
const PORTAL_INVITATION_RETENTION_DAYS = 90;

/**
 * How many rows the per-contact history returns. Retaining lapsed invitations
 * means a contact can carry a run of them, and the tab that shows this asks for
 * "recent portal invitations", so the read is bounded rather than open-ended.
 */
const PORTAL_INVITATION_HISTORY_LIMIT = 50;

export class PortalInvitationService {
  /**
   * Generate a cryptographically secure token
   */
  static generateSecureToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Every address this contact can receive at: its primary, then each of its
   * additional ones.
   *
   * "Whose address is this?" is answered product-wide by primary ∪ additional
   * (`ContactModel.getContactByEmail`, inbound email→contact matching, comment
   * recipients), so an invitation mailed to an address the MSP later kept as an
   * additional address is still this contact's own link. Scoped like every other
   * read here; the table is distributed by tenant.
   */
  static async resolveContactAddresses(
    db: Knex | Knex.Transaction,
    tenant: string,
    contactId: string,
    primaryEmail: string | null | undefined
  ): Promise<Array<string | null>> {
    const additional = await tenantDb(db, tenant).table('contact_additional_email_addresses')
      .where({ contact_name_id: contactId })
      .select('email_address') as Array<{ email_address: string | null }>;

    return [primaryEmail ?? null, ...additional.map((row) => row.email_address)];
  }

  /**
   * Create a portal invitation for a contact, or renew the one it already has.
   *
   * `validityDays` is the tenant's resolved setting, and the expiry is computed
   * in the database (`now() + make_interval`) to avoid timezone/DST drift. A
   * resend reuses the active invitation's token but resets its expiry to the
   * full period, keeping earlier emails to the same mailbox usable for the
   * period the new email states. A different delivery mailbox gets
   * a fresh token: otherwise replacing the stored email would erase which old
   * mailbox still holds the token and defeat the address check at use time.
   */
  static async createInvitationWithTransaction(
    contactId: string,
    trx: Knex.Transaction,
    validityDays: number,
    deliveryEmail: string
  ): Promise<{
    success: boolean;
    invitationId?: string;
    token?: string;
    error?: string;
  }> {
    try {
      const user = await getCurrentUser();
      if (!user) {
        return { success: false, error: 'Unauthorized' };
      }

      const tenant = await requireTenantId(trx);

      // Check rate limit
      const rateLimitResult = await checkPortalInvitationLimit(contactId);
      if (!rateLimitResult.success) {
        const errorMessage = await formatRateLimitError(rateLimitResult.msBeforeNext);
        return { success: false, error: errorMessage };
      }

      // Verify contact exists and is a portal admin (using transaction)
      const contact = await tenantDb(trx, tenant).table('contacts')
        .where({ contact_name_id: contactId })
        // Serialize sends for this contact so concurrent creates cannot both
        // observe no invitation and mail different tokens.
        .forUpdate()
        .first();

      if (!contact) {
        return { success: false, error: 'Contact not found' };
      }

      // The sender may have read the delivery address before we acquired the
      // contact lock. Never issue a token for one mailbox and send it to another.
      if (!invitationAddressBelongsToContact(deliveryEmail, [contact.email])) {
        return { success: false, error: 'Contact email changed. Send the invitation again.' };
      }

      // Allow inviting any contact (not limited to client admins)

      // Generate secure token
      const token = this.generateSecureToken();
      const expiresAt = trx.raw('now() + make_interval(days => ?)', [validityDays]);

      // The same latest row the contact list classifies is the only row we
      // may renew. Filtering to active rows first would resurrect an older
      // token underneath a newer revoked or accepted invitation.
      const existingInvitation = await tenantDb(trx, tenant).table('portal_invitations')
        .where({ contact_id: contactId })
        .orderBy('created_at', 'desc')
        .orderBy('invitation_id', 'desc')
        .select('*', trx.raw('used_at is null and expires_at > now() as is_active'))
        .first();

      if (existingInvitation?.is_active) {
        if (invitationAddressBelongsToContact(existingInvitation.email, [contact.email])) {
          // Same delivery mailbox, full validity again. Keep its provenance and
          // record when and by whom the invitation was sent again.
          const resendCount = Number(existingInvitation.metadata?.resend_count ?? 0) + 1;
          await tenantDb(trx, tenant).table('portal_invitations')
            .where({ invitation_id: existingInvitation.invitation_id, used_at: null })
            .update({
              expires_at: expiresAt,
              metadata: trx.raw("coalesce(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({
                last_sent_at: new Date().toISOString(),
                last_sent_by: user.user_id,
                resend_count: resendCount
              })])
            });

          return {
            success: true,
            invitationId: existingInvitation.invitation_id,
            token: existingInvitation.token
          };
        }

        // Even if the old mailbox is still an additional address, this send
        // exposes the token to a different mailbox. Rotate rather than lose
        // the old delivery provenance when that address is later removed.
        await tenantDb(trx, tenant).table('portal_invitations')
          .where({ invitation_id: existingInvitation.invitation_id, used_at: null })
          .update({
            used_at: trx.fn.now(),
            metadata: trx.raw("coalesce(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({
              revoked: true,
              revoked_at: new Date().toISOString(),
              revoked_by: user.user_id,
              revoked_reason: 'email_changed'
            })])
          });
      }

      // Create invitation record (using transaction)
      const [invitation] = await tenantDb(trx, tenant).table('portal_invitations')
        .insert({
          tenant,
          contact_id: contactId,
          token,
          email: contact.email,
          expires_at: expiresAt,
          // now() is the transaction start, which can precede a concurrent
          // sender we waited for. Preserve latest-row ordering after the lock.
          created_at: trx.raw('clock_timestamp()'),
          metadata: {
            created_by: user.user_id,
            contact_name: contact.full_name
          }
        })
        .returning(['invitation_id', 'token']);

      return {
        success: true,
        invitationId: invitation.invitation_id,
        token: invitation.token
      };

    } catch (error) {
      console.error('Error creating portal invitation:', error);
      return { success: false, error: 'Failed to create invitation' };
    }
  }

  /**
   * Verify a portal invitation token
   */
  static async verifyToken(token: string): Promise<TokenVerificationResult> {
    try {
      const { knex } = await createTenantKnex();

      // Use withTransaction helper for proper connection management
      return await withTransaction(knex, async (trx) => {
        // First, find the invitation to get its tenant
        // This initial query needs to scan all shards, but it's necessary
        // to determine which tenant the token belongs to
        const tokenInfo = await tenantDb(trx, PORTAL_INVITATION_TENANT_DISCOVERY)
          .unscoped('portal_invitations', 'tenant discovery from portal invitation token')
          .where({
            token,
            used_at: null
          })
          .where('expires_at', '>', trx.fn.now())
          .select('tenant', 'contact_id')
          .first();

        if (!tokenInfo) {
          return {
            valid: false,
            error: 'Invalid or expired invitation token',
            errorCode: 'INVALID_OR_EXPIRED_TOKEN'
          };
        }

        const tokenTenant = tokenInfo.tenant;

        // Clean up long-expired tokens for this tenant (single-shard query).
        // Only rows past the retention floor: a lapsed invitation is what the
        // MSP's "expired" view is made of.
        await tenantDb(trx, tokenTenant).table('portal_invitations')
          .where('expires_at', '<', trx.raw('now() - make_interval(days => ?)', [PORTAL_INVITATION_RETENTION_DAYS]))
          .del();
        
        return this.readValidInvitation(trx, tokenTenant, token);
      });

    } catch (error) {
      console.error('Error verifying portal invitation token:', error);
      return {
        valid: false,
        error: 'Failed to verify token',
        errorCode: 'VERIFICATION_FAILED'
      };
    }
  }

  /**
   * Revalidate the token in the transaction that will mutate the account.
   * Contact edits and invitation issuance take the contact lock first as well.
   */
  static async verifyTokenForCompletion(
    trx: Knex.Transaction,
    tokenTenant: string,
    contactId: string,
    token: string
  ): Promise<TokenVerificationResult> {
    const scopedDb = tenantDb(trx, tokenTenant);
    const contact = await scopedDb.table('contacts')
      .where({ contact_name_id: contactId })
      .forUpdate()
      .first('contact_name_id');
    if (!contact) return { valid: false };

    const invitation = await scopedDb.table('portal_invitations')
      .where({ token, contact_id: contactId, used_at: null })
      .forUpdate()
      .first('invitation_id');
    if (!invitation) return { valid: false };

    // Read current eligibility and expiry in a fresh statement after any lock wait.
    return this.readValidInvitation(trx, tokenTenant, token, invitation.invitation_id);
  }

  private static async readValidInvitation(
    trx: Knex.Transaction,
    tokenTenant: string,
    token: string,
    invitationId?: string
  ): Promise<TokenVerificationResult> {
    // Now fetch the full invitation with joins (single-shard query)
    const scopedDb = tenantDb(trx, tokenTenant);
    const invitationQuery = scopedDb.table('portal_invitations as pi');
    scopedDb.tenantJoin(invitationQuery, 'contacts as c', 'pi.contact_id', 'c.contact_name_id');
    scopedDb.tenantJoin(invitationQuery, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });
    // Whether the address this link was mailed to is still one of the
    // contact's own is decided below, and "the contact's own" is primary ∪
    // additional. The additional ones ride along on the row the token
    // already fetches — narrowed in the join to the single address that
    // could be the same mailbox — rather than in a second query: one
    // round trip on the setup page's hot path, and the contact's rows stay
    // reached the way this unauthenticated path has always reached them,
    // through the token's own invitation row.
    scopedDb.tenantJoin(
      invitationQuery,
      'contact_additional_email_addresses as cea',
      'cea.contact_name_id',
      'c.contact_name_id',
      {
        type: 'left',
        on: (join) => {
          join.andOn(trx.raw(
            `${normalizedInvitationAddressSql('cea.email_address')} = ${normalizedInvitationAddressSql('pi.email')}`
          ));
        }
      }
    );

    // A newer invitation supersedes every older token, even if the newer
    // row was revoked or used. This agrees with the contact list's latest
    // row rule and also covers duplicate rows created before serialization.
    scopedDb.tenantJoin(invitationQuery, 'portal_invitations as newer', 'newer.contact_id', 'pi.contact_id', {
      type: 'left',
      on: (join) => {
        join.andOn(trx.raw('(newer.created_at, newer.invitation_id) > (pi.created_at, pi.invitation_id)'));
      }
    });

    if (invitationId) {
      invitationQuery.where('pi.invitation_id', invitationId);
    }
    const invitation = await invitationQuery
      .whereNull('newer.invitation_id')
      .where({
        'pi.token': token,
        'pi.used_at': null
      })
      .where('pi.expires_at', '>', trx.raw('statement_timestamp()'))
      .select(
        'pi.*',
        'c.full_name',
        'c.email as contact_email',
        // contacts.is_inactive is nullable, and a NULL row is an active
        // contact — comparing it to false would refuse it for ever.
        trx.raw('coalesce(c.is_inactive, false) as contact_inactive'),
        'cea.email_address as matched_additional_email',
        'comp.client_name'
      )
      .first() as PortalInvitationVerificationRow | undefined;

    if (!invitation) {
      return {
        valid: false,
        error: 'Invalid or expired invitation token',
        errorCode: 'INVALID_OR_EXPIRED_TOKEN'
      };
    }

    // Apply the same eligibility rule as the MSP's invitation state. Keep this
    // check for contacts changed by writers that predate transactional revocation.
    const contactAddresses = [invitation.contact_email, invitation.matched_additional_email ?? null];
    if (invitationRefusedAtUseTime({
      contactInactive: invitation.contact_inactive,
      contactEmails: contactAddresses,
      invitationEmail: invitation.email
    })) {
      return {
        valid: false,
        error: 'Invalid or expired invitation token',
        errorCode: 'INVALID_OR_EXPIRED_TOKEN'
      };
    }

    return {
      valid: true,
      tenant: invitation.tenant,
      contact: {
        contact_name_id: invitation.contact_id,
        full_name: invitation.full_name,
        email: invitation.contact_email,
        client_name: invitation.client_name || 'No Client'
      },
      invitation: {
        invitation_id: invitation.invitation_id,
        contact_id: invitation.contact_id,
        token: invitation.token,
        email: invitation.email,
        expires_at: invitation.expires_at,
        created_at: invitation.created_at,
        used_at: invitation.used_at,
        metadata: invitation.metadata
      }
    };
  }

  /** Consume the locked invitation in the caller's account transaction. */
  static async markTokenAsUsed(
    trx: Knex.Transaction,
    tenant: string,
    invitation: PortalInvitation
  ): Promise<boolean> {
    const updateCount = await tenantDb(trx, tenant).table('portal_invitations')
      .where({
        invitation_id: invitation.invitation_id,
        contact_id: invitation.contact_id,
        token: invitation.token,
        used_at: null
      })
      .where('expires_at', '>', trx.raw('statement_timestamp()'))
      .update({ used_at: trx.raw('statement_timestamp()') });

    return updateCount === 1;
  }

  /**
   * Get invitation history for a contact.
   *
   * Carries the contact's current address and active flag alongside each row:
   * verifyToken refuses a link whose contact was deactivated or whose address
   * moved on, and the history is where the MSP decides whether a contact still
   * owes the portal a visit. Without these two columns the tab would count down
   * the expiry of a link the setup page already refuses.
   */
  static async getInvitationHistory(contactId: string): Promise<PortalInvitationHistoryRow[]> {
    try {
      const { knex } = await createTenantKnex();
      const tenant = await requireTenantId(knex);

      const scopedDb = tenantDb(knex, tenant);
      const query = scopedDb.table('portal_invitations as pi');
      scopedDb.tenantJoin(query, 'contacts as c', 'pi.contact_id', 'c.contact_name_id', { type: 'left' });

      const invitations = await query
        .where('pi.contact_id', contactId)
        .orderBy('pi.created_at', 'desc')
        .orderBy('pi.invitation_id', 'desc')
        .limit(PORTAL_INVITATION_HISTORY_LIMIT)
        .select('pi.*')
        .select('c.email as contact_email')
        // contacts.is_inactive is nullable, and a NULL row is an active contact.
        .select(knex.raw('coalesce(c.is_inactive, false) as contact_inactive')) as PortalInvitationHistoryRow[];

      if (invitations.length === 0) {
        return invitations;
      }

      // The reader asks "would this link still work?", and an address the
      // contact kept as an additional one still reaches them — so every row
      // carries the whole address set the verify path judges against, read once
      // for the contact rather than once per row.
      const contactAddresses = await this.resolveContactAddresses(
        knex,
        tenant,
        contactId,
        invitations[0].contact_email
      );

      return invitations.map((invitation) => ({ ...invitation, contact_emails: contactAddresses }));

    } catch (error) {
      console.error('Error fetching invitation history:', error);
      return [];
    }
  }

  /**
   * Revoke an invitation
   */
  static async revokeInvitation(invitationId: string): Promise<boolean> {
    try {
      const { knex } = await createTenantKnex();
      const tenant = await requireTenantId(knex);

      const updateCount = await tenantDb(knex, tenant).table('portal_invitations')
        .where({
          invitation_id: invitationId,
          used_at: null
        })
        .update({
          used_at: knex.fn.now(),
          metadata: knex.raw('metadata || ?', [JSON.stringify({ revoked: true, revoked_at: new Date().toISOString() })])
        });

      return updateCount > 0;

    } catch (error) {
      console.error('Error revoking invitation:', error);
      return false;
    }
  }

  /**
   * Delete invitations that expired longer ago than the retention floor.
   *
   * Everything between expiry and the floor is kept on purpose: the MSP's
   * contact list and the contact's Portal tab report an unused invitation as
   * expired, and that state has to survive the next portal setup in the tenant.
   * @param trx - Optional transaction to use for cleanup
   */
  static async cleanupExpiredTokens(trx?: Knex.Transaction): Promise<number> {
    try {
      const { knex } = await createTenantKnex();
      const tenant = await requireTenantId(trx ?? knex);

      // Use provided transaction or create a new one
      const cleanup = async (tx: Knex.Transaction) => {
        // Delete long-expired tokens for this tenant only (single-shard query)
        const deletedRows = await tenantDb(tx, tenant).table('portal_invitations')
          .where('expires_at', '<', tx.raw('now() - make_interval(days => ?)', [PORTAL_INVITATION_RETENTION_DAYS]))
          .del();
        
        const deletedCount = deletedRows || 0;
        
        if (deletedCount > 0) {
          console.log(`Cleaned up ${deletedCount} expired portal invitation tokens for tenant ${tenant}`);
          
          // Log to audit_logs if needed
          await tenantDb(tx, tenant).table('audit_logs').insert({
            audit_id: tx.raw('gen_random_uuid()'),
            tenant: tenant || '00000000-0000-0000-0000-000000000000',
            table_name: 'portal_invitations',
            operation: 'CLEANUP',
            record_id: '00000000-0000-0000-0000-000000000000',
            changed_data: { deleted_count: deletedCount },
            details: { operation: 'automated_cleanup', deleted_count: deletedCount },
            user_id: '00000000-0000-0000-0000-000000000000',
            timestamp: tx.fn.now()
          });
        }

        return deletedCount;
      };

      // If transaction provided, use it; otherwise create a new one with withTransaction
      return trx ? cleanup(trx) : withTransaction(knex, cleanup);

    } catch (error) {
      console.error('Error cleaning up expired tokens:', error);
      return 0;
    }
  }

  /**
   * Use constant-time comparison for token validation
   */
  static secureCompare(a: string, b: string): boolean {
    if (a.length !== b.length) {
      return false;
    }

    let result = 0;
    for (let i = 0; i < a.length; i++) {
      result |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }

    return result === 0;
  }
}
