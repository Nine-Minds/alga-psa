/**
 * Workspace switch for MCP event subscriptions (EE). Implementation loaded via the @product/mcp seam.
 */

import { editionGateResponse } from '@/lib/editionGating/response';
import { NextRequest, NextResponse } from 'next/server';
import { isEnterpriseEdition } from '@/lib/features';
import { withServiceErrorMapping } from '@/lib/api/utils/mapServiceError';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!isEnterpriseEdition()) return editionGateResponse('mcp');
  const { authenticateMcpAdmin, getMcpEventsSettings } = await import('@product/mcp/entry');
  const admin = await authenticateMcpAdmin(req);
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  return NextResponse.json({ data: await getMcpEventsSettings(admin.tenant) });
}

/** Turning events off pauses every MCP subscription; turning them on resumes none. */
export async function PUT(req: NextRequest): Promise<NextResponse> {
  if (!isEnterpriseEdition()) return editionGateResponse('mcp');
  const { authenticateMcpAdmin, setMcpEventsEnabled } = await import('@product/mcp/entry');
  const admin = await authenticateMcpAdmin(req);
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = (await req.json().catch(() => null)) as { enabled?: unknown } | null;
  if (typeof body?.enabled !== 'boolean') {
    return NextResponse.json({ error: 'A boolean "enabled" is required.' }, { status: 400 });
  }
  const { enabled } = body as { enabled: boolean };
  return withServiceErrorMapping(async () =>
    NextResponse.json({ data: await setMcpEventsEnabled(admin.tenant, enabled, admin.userId) }));
}
