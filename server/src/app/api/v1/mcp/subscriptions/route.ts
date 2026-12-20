import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@/lib/auth/session';
import { isEnterpriseEdition } from '@/lib/features';
import { editionGateResponse } from '@/lib/editionGating/response';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  if (!isEnterpriseEdition()) return editionGateResponse('mcp');
  const user = await getCurrentUser();
  if (!user || user.is_inactive || user.user_type !== 'internal') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const includeServices = user.roles?.some(role => role.role_name?.toLowerCase() === 'admin') ?? false;
  const { listSubscriptions } = await import('@product/mcp/entry');
  const data = await listSubscriptions(user.tenant, user.user_id, includeServices);
  return NextResponse.json({ data }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function PATCH(req: NextRequest) {
  if (!isEnterpriseEdition()) return editionGateResponse('mcp');
  const user = await getCurrentUser();
  if (!user || user.is_inactive || user.user_type !== 'internal') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id, action } = await req.json().catch(() => null) ?? {};
  if (typeof id !== 'string' || !/^sub_[a-f0-9]{64}$/.test(id) ||
      (action !== 'pause' && action !== 'resume' && action !== 'stop')) {
    return NextResponse.json({ error: 'Invalid subscription or action' }, { status: 400 });
  }
  const includeServices = user.roles?.some(role => role.role_name?.toLowerCase() === 'admin') ?? false;
  const { manageSubscription } = await import('@product/mcp/entry');
  const changed = await manageSubscription(user.tenant, user.user_id, id, action, includeServices);
  if (!changed) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json({ ok: true });
}
