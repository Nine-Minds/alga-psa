/**
 * A user's own connected MCP clients (EE). The interactive MCP OAuth flow issues
 * tokens that act as the signed-in user; this lets that user see and disconnect
 * the clients (e.g. Claude) they've authorized. User-session authed (not admin).
 * GET also returns the public MCP server address, which a user needs to connect a client.
 * Implementation loaded via the @product/mcp seam.
 */

import { editionGateResponse } from '@/lib/editionGating/response';
import { NextRequest, NextResponse } from 'next/server';
import { isEnterpriseEdition } from '@/lib/features';
import { getCurrentUser } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!isEnterpriseEdition()) return editionGateResponse('mcp');
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { listConnectedClients, resolvePublicBaseUrl, mcpResource } = await import('@product/mcp/entry');
  const [data, base] = await Promise.all([listConnectedClients(user.tenant, user.user_id), resolvePublicBaseUrl(req)]);
  return NextResponse.json({ data, serverUrl: mcpResource(base) });
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  if (!isEnterpriseEdition()) return editionGateResponse('mcp');
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const grantId = req.nextUrl.searchParams.get('grantId') ?? undefined;
  if (!grantId) return NextResponse.json({ error: '"grantId" is required.' }, { status: 400 });
  const { revokeGrant } = await import('@product/mcp/entry');
  const revoked = await revokeGrant({ tenant: user.tenant, userId: user.user_id, grantId });
  return NextResponse.json({ ok: true, revoked });
}
