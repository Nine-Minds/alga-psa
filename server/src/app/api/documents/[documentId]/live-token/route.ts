import { NextResponse } from 'next/server';
import { getApiKeyUserOverride, getSession } from '@alga-psa/auth';
import { getDocumentRoomToken } from '@alga-psa/documents/actions/collaborativeEditingActions';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(_request: Request, context: { params: Promise<{ documentId: string }> }) {
  const session = await getSession();
  if (getApiKeyUserOverride() || !session?.user?.tenant || !session.user.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
  }
  try {
    const result = await getDocumentRoomToken((await context.params).documentId);
    if (!('token' in result)) return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers });
    return NextResponse.json(result, { headers });
  } catch (error) {
    if (error instanceof Error && error.name === 'AuthenticationError') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    }
    return NextResponse.json({ error: 'Cannot issue document credential' }, { status: 503, headers });
  }
}
