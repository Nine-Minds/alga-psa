'use server';

/**
 * Hudu reference-data server actions (EE-only): per-mapped-company assets /
 * articles / asset-password lists (F060–F066) and the on-demand password
 * reveal (F067/F068). Gating mirrors huduActions (withHuduSettingsAccess):
 * EE tier and system settings RBAC. Reveals also use credential vault
 * admission, record authorization and auditing. List reads may reuse the cache;
 * reveal is a single live GET whose value is
 * returned transiently — never cached, persisted (DB/Vault), or logged — and
 * every successful reveal writes an audit row first (no audit ⇒ no value).
 * NFR4: every fetch is per-mapped-company and unmapped clients short-circuit
 * before any Hudu call.
 *
 * The session-free fetch/cache/link plumbing lives in huduDataCore.ts so the
 * tenant-wide import/sync core can reuse it from a background job.
 */

import logger from '@alga-psa/core/logger';
import { withAuth, hasPermission } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { TIER_FEATURES } from '@alga-psa/types';
import { assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { createTenantKnex } from 'server/src/lib/db';
import { createHuduClient, HuduRequestError } from '../../integrations/hudu/huduClient';
import type { HuduErrorKind } from '../../integrations/hudu/huduClient';
import { getHuduIntegration } from '../../integrations/hudu/huduIntegrationRepository';
import { resolveHuduCompanyIdForClient as resolveHuduCompanyIdForClientRow } from '../../integrations/hudu/companyMapping';
import { toHuduAssetPasswordSummary } from '../../integrations/hudu/referenceData';
import { revealHuduCredentialForClient } from '../credentials/credentialActions';
import { huduActionErrorMessage } from './huduActionErrors';
import {
  fetchCompanyList,
  fetchHuduCompanyAssets,
  toErrorMessage,
} from '../../integrations/hudu/huduDataCore';
import type {
  HuduCompanyDataResult,
  HuduCompanyFetchOptions,
  HuduLinkedItem,
} from '../../integrations/hudu/huduDataCore';
import type {
  HuduArticle,
  HuduAsset,
  HuduAssetPassword,
  HuduAssetPasswordSummary,
} from '../../integrations/hudu/contracts';

// NB: HuduLinkedItem / HuduCompanyDataResult / HuduCompanyFetchOptions are NOT
// re-exported here — a `'use server'` module may only export async actions, and
// Next's compiler turns a type re-export into a (missing) value export. Import
// those types from integrations/hudu/huduDataCore directly.

export type HuduRevealPasswordResult =
  | { state: 'ok'; value: string }
  | { state: 'unmapped' }
  | { state: 'not_found' }
  | { state: 'no_password_access' }
  | { state: 'error'; error: string; errorKind?: HuduErrorKind };

/** F070: light gating probe for the client "Hudu"/"Passwords" tabs. */
export interface HuduClientContext {
  connected: boolean;
  mapped: boolean;
}

type HuduActionPermission = 'read' | 'update';

function withHuduSettingsAccess<TArgs extends unknown[], TResult>(
  requiredPermission: HuduActionPermission,
  handler: (user: IUserWithRoles, context: { tenant: string }, ...args: TArgs) => Promise<TResult>
) {
  return withAuth(async (user, context, ...args: TArgs): Promise<TResult> => {
    if (user.user_type === 'client') {
      throw new Error('Forbidden');
    }

    const allowed = await hasPermission(user, 'system_settings', requiredPermission);
    if (!allowed) {
      throw new Error(`Forbidden: insufficient permissions (${requiredPermission})`);
    }

    await assertTierAccess(TIER_FEATURES.INTEGRATIONS);

    return handler(user, context as { tenant: string }, ...args);
  });
}

/**
 * F070: is Hudu connected for the tenant AND is this client mapped to a Hudu
 * company? One cheap call (no Hudu traffic) for the client-tab visibility
 * gate; any failure resolves to hidden rather than throwing at the UI.
 */
export const getHuduClientContext = withHuduSettingsAccess(
  'read',
  async (_user, { tenant }, clientId: string): Promise<HuduClientContext> => {
    try {
      const { knex } = await createTenantKnex(tenant);
      const row = await getHuduIntegration(knex, tenant);
      if (row?.is_active !== true) {
        return { connected: false, mapped: false };
      }
      const huduCompanyId = await resolveHuduCompanyIdForClientRow(knex, tenant, clientId);
      return { connected: true, mapped: huduCompanyId !== null };
    } catch (error) {
      logger.error('[HuduDataActions] getHuduClientContext failed', {
        tenant,
        clientId,
        error: toErrorMessage(error),
      });
      return { connected: false, mapped: false };
    }
  }
);

/** F060: a mapped client's Hudu assets (paginated, cached, refreshable). */
export const getHuduCompanyAssets = withHuduSettingsAccess(
  'read',
  async (
    _user,
    { tenant },
    clientId: string,
    options?: HuduCompanyFetchOptions
  ): Promise<HuduCompanyDataResult<HuduAsset>> => fetchHuduCompanyAssets(tenant, clientId, options)
);

/** F061: a mapped client's Hudu articles. */
export const getHuduCompanyArticles = withHuduSettingsAccess(
  'read',
  async (
    _user,
    { tenant },
    clientId: string,
    options?: HuduCompanyFetchOptions
  ): Promise<HuduCompanyDataResult<HuduArticle>> =>
    fetchCompanyList<HuduArticle, HuduArticle>(
      tenant,
      clientId,
      'articles',
      options?.refresh === true,
      (client, companyId) => client.getArticles(companyId),
      (article) => article
    )
);

/**
 * F062/F064/F066: a mapped client's Hudu asset passwords — metadata only.
 * Every record is allowlist-projected (no `password`/`otp_secret`/unknown
 * fields) before caching/returning; a 403 key is a typed state, not a throw.
 */
export const getHuduCompanyPasswords = withHuduSettingsAccess(
  'read',
  async (
    _user,
    { tenant },
    clientId: string,
    options?: HuduCompanyFetchOptions
  ): Promise<HuduCompanyDataResult<HuduAssetPasswordSummary>> =>
    fetchCompanyList<HuduAssetPassword, HuduAssetPasswordSummary>(
      tenant,
      clientId,
      'asset_passwords',
      options?.refresh === true,
      (client, companyId) => client.getAssetPasswords(companyId),
      toHuduAssetPasswordSummary
    )
);

/**
 * F067/F068: reveal one credential via a single live GET. The record must
 * belong to the client's mapped company (otherwise typed not_found — no
 * cross-company leakage). The audit row is written BEFORE the value is
 * returned and a failed audit aborts the reveal. The value is never cached,
 * persisted, or logged.
 */
export const revealHuduPassword = withHuduSettingsAccess(
  'read',
  async (_user, _context, clientId: string, huduPasswordId: string | number): Promise<HuduRevealPasswordResult> => {
    const result = await revealHuduCredentialForClient(clientId, huduPasswordId);
    switch (result.state) {
      case 'ok':
        return { state: 'ok', value: result.password ?? '' };
      case 'no_access':
        return { state: 'no_password_access' };
      case 'not_found':
        return { state: 'not_found' };
      default:
        return {
          state: 'error',
          error: huduActionErrorMessage(
            result.errorKind
              ? new HuduRequestError({ kind: result.errorKind as HuduErrorKind, message: '' })
              : undefined,
            'Unable to reveal the Hudu password. Please try again.'
          ),
          ...(result.errorKind ? { errorKind: result.errorKind as HuduErrorKind } : {}),
        };
    }
  }
);
