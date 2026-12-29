import { BodyLimitError, readLimitedBody } from '@shared/lib/readLimitedBody';
import { hasCollabServiceCredential, isCollabId } from '../request';
import { NextRequest } from 'next/server';
import { authorizeCollabWriter } from '@alga-psa/documents/lib/collabPersistence';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const json = (body: unknown, status: number) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

export async function POST(request: NextRequest) {
  if (!hasCollabServiceCredential(request)) {
    return json({ error: 'Invalid API key' }, 401);
  }

  let body: { tenantId?: string; documentId?: string; credential?: string };
  try {
    body = JSON.parse((await readLimitedBody(request, 8192)).toString('utf8'));
  } catch (error) {
    if (error instanceof BodyLimitError) return json({ error: 'Request too large' }, 413);
    return json({ error: 'Invalid JSON body' }, 400);
  }
  const { tenantId, documentId, credential } = body ?? {};
  if (!isCollabId(tenantId) || !isCollabId(documentId) || typeof credential !== 'string' || !credential || credential.length > 4096) {
    return json({ error: 'Missing tenantId, documentId, or credential' }, 400);
  }

  try {
    const result = await authorizeCollabWriter(tenantId, documentId, credential);
    return result.allowed ? json({ authorized: true }, 200) : json({ error: result.message ?? 'Forbidden' }, 403);
  } catch (error) {
    console.error('[collab/authorize] Failed to authorize document writer:', error);
    return json({ error: 'Authorization check failed' }, 500);
  }
}
