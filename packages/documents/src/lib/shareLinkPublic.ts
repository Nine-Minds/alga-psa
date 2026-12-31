/**
 * Public (unauthenticated) share-link helpers.
 *
 * These functions do NOT require a user session and use the admin DB connection.
 * They are intentionally NOT in a 'use server' file so they can be called from
 * Next.js API routes without triggering server-action authentication.
 */

import { getConnection, tenantDb } from '@alga-psa/db';
import bcrypt from 'bcryptjs';
import type { IShareLinkWithDocument, IValidateShareTokenResult } from '../actions/shareLinkActions';

const SHARE_LINK_SELECT_COLUMNS = [
  'share_id',
  'tenant',
  'document_id',
  'token',
  'share_type',
  'password_hash',
  'expires_at',
  'max_downloads',
  'download_count',
  'is_revoked',
  'revoked_at',
  'revoked_by',
  'created_at',
  'created_by',
] as const;

const SHARE_TOKEN_DISCOVERY_TENANT = 'share-token-discovery';
const SHARE_TOKEN_DISCOVERY_REASON = 'public share token lookup before tenant is known';

/**
 * Validates a share token without requiring authentication.
 * Uses admin connection, validates expiry/revocation/download limits.
 */
export async function validateShareToken(
  token: string
): Promise<IValidateShareTokenResult> {
  if (!token) {
    return { valid: false, error: 'Token is required', code: 'invalid' };
  }

  const knex = await getConnection();

  const discovery = await tenantDb(knex, SHARE_TOKEN_DISCOVERY_TENANT)
    .unscoped('document_share_links as sl', SHARE_TOKEN_DISCOVERY_REASON)
    .select('sl.tenant')
    .where('sl.token', token)
    .first<{ tenant: string }>();

  if (!discovery?.tenant) {
    return { valid: false, error: 'Invalid share link', code: 'invalid' };
  }

  const db = tenantDb(knex, discovery.tenant);
  const shareLinkQuery = db.table('document_share_links as sl')
    .select([
      ...SHARE_LINK_SELECT_COLUMNS.map((col) => `sl.${col}`),
      'd.document_name',
      'd.file_id',
    ])
    .where('sl.token', token);

  db.tenantJoin(shareLinkQuery, 'documents as d', 'd.document_id', 'sl.document_id', { type: 'left' });

  const shareLink = await shareLinkQuery.first();

  if (!shareLink) {
    return { valid: false, error: 'Invalid share link', code: 'invalid' };
  }

  if (shareLink.is_revoked) {
    return { valid: false, error: 'Share link has been revoked', code: 'revoked' };
  }

  if (shareLink.expires_at && new Date(shareLink.expires_at) < new Date()) {
    return { valid: false, error: 'Share link has expired', code: 'expired' };
  }

  if (
    shareLink.max_downloads !== null &&
    shareLink.download_count >= shareLink.max_downloads
  ) {
    return { valid: false, error: 'Download limit exceeded', code: 'download_limit_reached' };
  }

  return {
    valid: true,
    share: shareLink as IShareLinkWithDocument,
  };
}

/**
 * Verifies a password for a password-protected share link.
 */
export async function verifySharePassword(
  token: string,
  password: string,
  tenant: string
): Promise<boolean> {
  const knex = await getConnection();

  const shareLink = await tenantDb(knex, tenant).table('document_share_links')
    .select('password_hash')
    .where('token', token)
    .first();

  if (!shareLink || !shareLink.password_hash) {
    return false;
  }

  return bcrypt.compare(password, shareLink.password_hash);
}

/**
 * Logs an access attempt to a share link.
 */
export async function logShareAccess(
  shareId: string,
  tenant: string,
  details: {
    ipAddress?: string;
    userAgent?: string;
    userId?: string;
    accessType: 'view' | 'download' | 'info';
    wasSuccessful: boolean;
    failureReason?: string;
  }
): Promise<void> {
  if (!shareId || !tenant || shareId === 'unknown' || tenant === 'unknown') {
    return;
  }

  const knex = await getConnection();

  await tenantDb(knex, tenant).table('document_share_access_log').insert({
    tenant,
    share_id: shareId,
    ip_address: details.ipAddress || null,
    user_agent: details.userAgent || null,
    user_id: details.userId || null,
    access_type: details.accessType,
    was_successful: details.wasSuccessful,
    failure_reason: details.failureReason || null,
  });
}

/**
 * Increments the download count for a share link.
 */
export async function incrementDownloadCount(
  token: string,
  tenant: string
): Promise<void> {
  const knex = await getConnection();

  await tenantDb(knex, tenant).table('document_share_links')
    .where('token', token)
    .increment('download_count', 1);
}
