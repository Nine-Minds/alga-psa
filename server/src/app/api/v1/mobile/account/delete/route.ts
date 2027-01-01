import { NextRequest, NextResponse } from 'next/server';
import { CodedApiError, ConflictError, handleApiError } from '@/lib/api/middleware/apiMiddleware';
import { authenticateApiKeyRequest } from '@/lib/api/middleware/apiAuthMiddleware';
import { appendRateLimitHeaders } from '@/lib/api/rateLimit/responseHeaders';
import { assertUserRoleFloor, isUserRoleFloorRejected, tenantDb } from '@alga-psa/db';
import { getConnection } from '@/lib/db/db';
import { deleteMcpWebhooksForOwner } from '@/lib/webhooks/ownerLifecycle';
import { startTenantDeletionWorkflow } from '@ee/lib/tenant-management/workflowClient';
import { decryptAppleRefreshToken, revokeAppleRefreshToken } from '@/lib/mobileAuth/appleSignIn';

/**
 * POST /api/v1/mobile/account/delete
 *
 * Required by App Store guideline 5.1.1(v): any app that supports account
 * creation must offer in-app account deletion.
 *
 * Semantics:
 *  - Soft-delete the calling user, unless that would leave the tenant without
 *    an active MSP Admin (409, nothing changes).
 *  - The one exception: if that last admin is also the only active internal
 *    user of an Apple-IAP tenant, soft-delete them and trigger tenant deletion
 *    via the existing Temporal workflow. If the workflow cannot be started,
 *    return 503 and change nothing.
 *  - Apple subscription cancellation is user-driven (iOS Settings > Apple ID >
 *    Subscriptions). We surface instructions in the response so the mobile
 *    client can show them.
 */

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const apiRequest = await authenticateApiKeyRequest(req, { allowBearerToken: true });
    const { tenant, userId } = apiRequest.context!;

    const knex = await getConnection(null);
    const db = tenantDb(knex, tenant);

    // 1. Figure out the tenant's billing source.
    const tenantRow = await db.table('tenants').first<{
      tenant: string;
      billing_source: string | null;
      plan: string | null;
    }>();

    if (!tenantRow) {
      return appendRateLimitHeaders(
        NextResponse.json({ ok: true, deleted: false, reason: 'tenant not found' }),
        apiRequest,
      );
    }

    // 2. Decide and soft-delete in one transaction, so a refusal or a failed
    //    workflow start leaves nothing changed.
    let tenantDeletionWorkflowId: string | null = null;
    await knex.transaction(async (trx) => {
      const txDb = tenantDb(trx, tenant);

      // Takes the per-tenant floor lock before any read, so the headcount below
      // and the write cannot race another deactivation.
      const floor = await assertUserRoleFloor(trx, tenant, { kind: 'deactivate_user', userId });
      let deletesTenant = false;
      if (isUserRoleFloorRejected(floor)) {
        // The last admin may only leave by taking an otherwise empty IAP tenant
        // with them. Stripe tenant lifecycle belongs to the Stripe webhook path.
        const otherInternalUsers = await txDb.table('users')
          .where({ user_type: 'internal', is_inactive: false })
          .whereNot({ user_id: userId })
          .count<{ count: string }[]>('user_id as count');
        deletesTenant = tenantRow.billing_source === 'apple_iap'
          && Number(otherInternalUsers[0]?.count ?? 0) === 0;
        if (!deletesTenant) {
          throw new ConflictError(floor.message, { reason: floor.violation });
        }
      }

      await txDb.table('users')
        .where({ user_id: userId })
        .update({
          is_inactive: true,
        });

      // Deactivate any API keys the user still has.
      await txDb.table('api_keys').where({ user_id: userId }).update({ active: false });

      // Last step before commit: an unavailable workflow rolls the writes back.
      if (deletesTenant) {
        const result = await startTenantDeletionWorkflow({
          tenantId: tenant,
          triggerSource: 'manual',
          triggeredBy: userId,
          reason: 'apple_iap_account_deletion',
        });
        if (!result.available) {
          throw new CodedApiError(
            503,
            'TENANT_DELETION_UNAVAILABLE',
            'Account deletion is temporarily unavailable. Please try again.',
          );
        }
        tenantDeletionWorkflowId = result.workflowId ?? null;
      }
    });
    await deleteMcpWebhooksForOwner(tenant, { ownerUserId: userId });

    // 2b. Revoke any Sign in with Apple grants for this user (guideline 5.1.1(v))
    //     and remove the identity mapping so a future SIWA attempt gets a fresh link.
    const appleIdentities = await db.table('apple_user_identities')
      .where({ user_id: userId })
      .select<{ apple_user_id: string; apple_refresh_token_enc: string | null }[]>([
        'apple_user_id',
        'apple_refresh_token_enc',
      ]);

    for (const identity of appleIdentities) {
      if (identity.apple_refresh_token_enc) {
        try {
          const plain = await decryptAppleRefreshToken(identity.apple_refresh_token_enc);
          if (plain) {
            await revokeAppleRefreshToken(plain);
          }
        } catch (e) {
          // Revoke is best-effort — if Apple is unreachable or the token
          // is stale we still proceed with deleting our side.
          console.warn('[mobile/account/delete] Apple refresh token revoke failed', {
            appleUserId: identity.apple_user_id,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }

    if (appleIdentities.length > 0) {
      await db.table('apple_user_identities').where({ user_id: userId }).del();
    }

    return appendRateLimitHeaders(NextResponse.json({
      ok: true,
      deleted: true,
      tenantDeleted: Boolean(tenantDeletionWorkflowId),
      tenantDeletionWorkflowId,
      // Mobile client shows this message after deletion so the user knows to
      // cancel their Apple subscription themselves.
      subscriptionCancellationInstructions:
        'To stop future Apple charges, open the Settings app on your iPhone → tap your name → Subscriptions → AlgaPSA → Cancel Subscription.',
    }), apiRequest);
  } catch (error) {
    return handleApiError(error);
  }
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
