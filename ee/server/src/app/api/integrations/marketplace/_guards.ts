import { NextResponse } from 'next/server';
import { TIER_FEATURES } from '@alga-psa/types';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth/rbac';
import { TierAccessError, assertTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import {
  MarketplaceContractBindingError,
  MarketplaceMappingError,
  MarketplaceOperationsError,
  MarketplaceProviderRegistryError,
  MarketplaceReaderError,
  MarketplaceReconciliationIssueError,
} from '@enterprise/lib/integrations/marketplace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export type MarketplacePermissionMode = 'read' | 'update';

export interface MarketplaceIntegrationAccessContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly actorLabel: string;
  readonly canUpdate: boolean;
  readonly user: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;
}

export interface MarketplaceBillingAccessContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly actorLabel: string;
  readonly canMutate: boolean;
  readonly user: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;
}

export function isEnterpriseMarketplaceEdition(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const edition = (env.EDITION ?? '').toLowerCase();
  const publicEdition = (env.NEXT_PUBLIC_EDITION ?? '').toLowerCase();
  return edition === 'enterprise' || edition === 'ee' || publicEdition === 'enterprise';
}

function buildActorLabel(
  user: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>
): string {
  const first = typeof user.first_name === 'string' && user.first_name.trim() ? user.first_name.trim() : '';
  const last = typeof user.last_name === 'string' && user.last_name.trim() ? user.last_name.trim() : '';
  const fullName = [first, last].filter(Boolean).join(' ') || null;
  const email = typeof user.email === 'string' && user.email.trim() ? user.email.trim() : null;
  if (fullName && email) return `${fullName} (${email})`;
  return fullName ?? email ?? user.user_id;
}

export function ok(data: unknown, status = 200): NextResponse {
  return NextResponse.json({ success: true, data }, { status });
}

export function badRequest(error: string, code = 'invalid_input'): NextResponse {
  return NextResponse.json({ success: false, code, error }, { status: 400 });
}

export async function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed = await request.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function requireMarketplaceIntegrationAccess(
  requiredPermission: MarketplacePermissionMode = 'read'
): Promise<Response | MarketplaceIntegrationAccessContext> {
  if (!isEnterpriseMarketplaceEdition()) {
    return NextResponse.json(
      {
        success: false,
        code: 'edition_unavailable',
        error: 'Marketplace integrations require Alga PSA Enterprise Edition.',
      },
      { status: 403 }
    );
  }

  const user = await getCurrentUser();
  if (!user || !user.user_id || !user.tenant) {
    return NextResponse.json(
      { success: false, code: 'unauthenticated', error: 'Authentication required' },
      { status: 401 }
    );
  }

  if (user.user_type === 'client') {
    return NextResponse.json(
      { success: false, code: 'forbidden', error: 'Forbidden' },
      { status: 403 }
    );
  }

  const allowed = await hasPermission(user, 'system_settings', requiredPermission);
  if (!allowed) {
    return NextResponse.json(
      {
        success: false,
        code: 'forbidden',
        error: `Forbidden: insufficient permissions (system_settings:${requiredPermission})`,
      },
      { status: 403 }
    );
  }

  try {
    await assertTierAccess(TIER_FEATURES.INTEGRATIONS);
  } catch (error) {
    if (error instanceof TierAccessError) {
      return NextResponse.json(
        {
          success: false,
          code: 'tier_unavailable',
          error: 'Marketplace integrations are not available on this workspace tier.',
        },
        { status: 403 }
      );
    }
    throw error;
  }

  const canUpdate =
    requiredPermission === 'update'
      ? true
      : await hasPermission(user, 'system_settings', 'update');

  return {
    tenantId: user.tenant,
    userId: user.user_id,
    actorLabel: buildActorLabel(user),
    canUpdate,
    user,
  };
}

export async function requireMarketplaceBillingAccess(
  requiredPermission: MarketplacePermissionMode = 'read'
): Promise<Response | MarketplaceBillingAccessContext> {
  if (!isEnterpriseMarketplaceEdition()) {
    return NextResponse.json(
      {
        success: false,
        code: 'edition_unavailable',
        error: 'Marketplace billing issue queue requires Alga PSA Enterprise Edition.',
      },
      { status: 403 }
    );
  }

  const user = await getCurrentUser();
  if (!user || !user.user_id || !user.tenant) {
    return NextResponse.json(
      { success: false, code: 'unauthenticated', error: 'Authentication required' },
      { status: 401 }
    );
  }

  if (user.user_type === 'client') {
    return NextResponse.json(
      { success: false, code: 'forbidden', error: 'Forbidden' },
      { status: 403 }
    );
  }

  const [canReadBilling, canReadInvoice, canUpdateBilling, canUpdateContracts] =
    await Promise.all([
      hasPermission(user, 'billing', 'read'),
      hasPermission(user, 'invoice', 'read'),
      hasPermission(user, 'billing', 'update'),
      hasPermission(user, 'client_contracts', 'update'),
    ]);

  const canRead = canReadBilling || canReadInvoice;
  const canMutate = canUpdateBilling || canUpdateContracts;

  if (requiredPermission === 'read' && !canRead) {
    return NextResponse.json(
      {
        success: false,
        code: 'forbidden',
        error: 'Forbidden: insufficient permissions (billing:read or invoice:read required)',
      },
      { status: 403 }
    );
  }

  if (requiredPermission === 'update' && !canMutate) {
    return NextResponse.json(
      {
        success: false,
        code: 'forbidden',
        error: 'Forbidden: insufficient permissions (billing:update or client_contracts:update required)',
      },
      { status: 403 }
    );
  }

  try {
    await assertTierAccess(TIER_FEATURES.INTEGRATIONS);
  } catch (error) {
    if (error instanceof TierAccessError) {
      return NextResponse.json(
        {
          success: false,
          code: 'tier_unavailable',
          error: 'Marketplace billing review is not available on this workspace tier.',
        },
        { status: 403 }
      );
    }
    throw error;
  }

  return {
    tenantId: user.tenant,
    userId: user.user_id,
    actorLabel: buildActorLabel(user),
    canMutate,
    user,
  };
}

export function handleMarketplaceRouteError(error: unknown): NextResponse {
  if (error instanceof MarketplaceOperationsError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: error.statusCode }
    );
  }
  if (error instanceof MarketplaceReconciliationIssueError) {
    const status =
      error.code === 'edition_unavailable'
        ? 403
        : error.code === 'issue_not_found' || error.code === 'binding_not_found'
          ? 404
          : error.code === 'invalid_transition' || error.code === 'duplicate_conflict'
            ? 409
            : 400;
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status }
    );
  }
  if (error instanceof MarketplaceMappingError) {
    const status =
      error.code === 'edition_unavailable'
        ? 403
        : error.code === 'review_not_found' ||
            error.code === 'offer_not_found' ||
            error.code === 'mapping_not_found'
          ? 404
          : 400;
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status }
    );
  }
  if (error instanceof MarketplaceContractBindingError) {
    const status =
      error.code === 'edition_unavailable'
        ? 403
        : error.code === 'binding_not_found'
          ? 404
          : 400;
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status }
    );
  }
  if (error instanceof MarketplaceProviderRegistryError) {
    const status = error.code === 'edition_unavailable' ? 403 : 400;
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status }
    );
  }
  if (error instanceof MarketplaceReaderError) {
    return NextResponse.json(
      { success: false, code: error.code, error: error.message },
      { status: error.code === 'invalid_credentials' ? 401 : 502 }
    );
  }

  console.error('[Marketplace API] Unhandled error:', error);
  return NextResponse.json(
    { success: false, code: 'internal_error', error: 'Unexpected marketplace operation error.' },
    { status: 500 }
  );
}
