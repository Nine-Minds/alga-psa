import { NextRequest, NextResponse } from 'next/server';
import { tenantDb } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { createTenantKnex } from '@/lib/db';
import { assertTenantProductAccess, isProductAccessError, toProductAccessDeniedResponse } from '@/lib/productAccess';
import { assertProviderMutationAuthority, ProviderMutationForbiddenError } from '@/lib/email/providerMutationAuthority';
import { requireOutboundEmailAdmin } from '@alga-psa/integrations/actions/email-actions/mspOutboundEmailAccess';

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const { knex, tenant } = await createTenantKnex();
    if (tenant !== user.tenant) {
      return NextResponse.json({ error: 'Tenant mismatch' }, { status: 403 });
    }
    const access = await requireOutboundEmailAdmin(user, knex);
    if (!access.allowed) {
      return NextResponse.json({ error: access.message }, { status: 403 });
    }
    await assertTenantProductAccess({
      tenantId: user.tenant,
      userId: user.user_id,
      capability: 'email_to_ticket',
      allowedProducts: ['psa', 'algadesk'],
    });

    const { knex: authKnex, tenant: authTenant } = await createTenantKnex(user.tenant);
    if (!authTenant || authTenant !== user.tenant) return NextResponse.json({ error: 'Tenant mismatch' }, { status: 403 });
    await assertProviderMutationAuthority(user, authKnex);

    let body: { providerId?: unknown };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Request body must be valid JSON' }, { status: 400 });
    }

    const providerId = typeof body.providerId === 'string' ? body.providerId.trim() : '';
    if (!providerId) {
      return NextResponse.json({ error: 'providerId is required' }, { status: 400 });
    }

    const db = tenantDb(knex, tenant);
    const provider = await db.table('email_providers')
      .where({ id: providerId, provider_type: 'imap' })
      .first();

    if (!provider) {
      return NextResponse.json({ error: 'IMAP provider not found' }, { status: 404 });
    }

    await db.table('imap_email_provider_config')
      .where({ email_provider_id: providerId })
      .update({
        lease_owner: null,
        lease_expires_at: null,
        updated_at: knex.fn.now(),
      });

    await db.table('email_providers')
      .where({ id: providerId })
      .update({
        status: 'disconnected',
        error_message: null,
        updated_at: knex.fn.now(),
      });

    return NextResponse.json({ success: true });
  } catch (error: any) {
    if (error instanceof ProviderMutationForbiddenError) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (isProductAccessError(error)) {
      return toProductAccessDeniedResponse(error);
    }
    console.error('IMAP reconnect error:', error);
    return NextResponse.json({ error: 'Failed to reconnect IMAP provider. Please try again.' }, { status: 500 });
  }
}
