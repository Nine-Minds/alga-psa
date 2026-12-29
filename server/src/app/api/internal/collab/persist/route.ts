import { BodyLimitError, readLimitedBody } from '@shared/lib/readLimitedBody';
import { hasCollabServiceCredential, isCollabId } from '../request';
import { NextRequest } from 'next/server';
import * as Y from 'yjs';
import { yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import { authorizeCollabWriter, persistCollabSnapshot } from '@alga-psa/documents/lib/collabPersistence';

export const dynamic = 'force-dynamic';
const MAX_REQUEST_BYTES = 12 * 1024 * 1024;
const MAX_UPDATE_BYTES = 8 * 1024 * 1024;

export const runtime = 'nodejs';

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * Internal service-to-service endpoint. The Hocuspocus collaboration server
 * calls this (debounced + on room unload) to durably persist live Y.js edits.
 * Authenticated by a shared key, mirroring the AI document-assist route.
 */
export async function POST(req: NextRequest) {
  if (!hasCollabServiceCredential(req)) {
    return json({ error: 'Invalid API key' }, 401);
  }

  let body: { tenantId?: string; documentId?: string; update?: string; credential?: string };
  try {
    body = JSON.parse((await readLimitedBody(req, MAX_REQUEST_BYTES)).toString('utf8'));
  } catch (error) {
    if (error instanceof BodyLimitError) return json({ error: 'Request too large' }, 413);
    return json({ error: 'Invalid JSON body' }, 400);
  }

  const { tenantId, documentId, update, credential } = body ?? {};
  if (!isCollabId(tenantId) || !isCollabId(documentId) || typeof update !== 'string' || !update ||
      typeof credential !== 'string' || !credential || credential.length > 4096) {
    return json({ error: 'Missing required fields: tenantId, documentId, update, credential' }, 400);
  }

  const padding = update.endsWith('==') ? 2 : Number(update.endsWith('='));
  const decodedSize = Math.floor((update.length - padding) * 3 / 4);
  if (decodedSize > MAX_UPDATE_BYTES) return json({ error: 'Update too large' }, 413);
  const updateBytes = Buffer.from(update, 'base64');
  if (updateBytes.toString('base64') !== update) return json({ error: 'Invalid update encoding' }, 422);

  const ydoc = new Y.Doc();
  try {
    const authorization = await authorizeCollabWriter(tenantId, documentId, credential);
    if (!authorization.allowed) {
      return json({ success: false, permissionDenied: true, message: authorization.message }, 403);
    }

    try {
      Y.applyUpdate(ydoc, updateBytes);
    } catch {
      return json({ error: 'Invalid document update' }, 422);
    }
    const fragment = ydoc.getXmlFragment('prosemirror');

    // Never overwrite stored content with an empty room (e.g. a freshly
    // opened room before the client has seeded it from the database).
    if (fragment.length === 0) {
      return json({ success: true, skipped: 'empty' }, 200);
    }

    const prosemirrorJson = yXmlFragmentToProsemirrorJSON(fragment);
    const result = await persistCollabSnapshot(tenantId, documentId, prosemirrorJson, credential);

    if (!result.success) {
      if (result.tooLarge) return json({ error: 'Document too large' }, 413);
      if (result.permissionDenied) return json(result, 403);
      // Missing/deleted content is expected/benign (e.g. document removed while editing).
      return json(result, result.message?.includes('not found') ? 404 : 500);
    }
    return json({ success: true }, 200);
  } catch (error) {
    console.error('[collab/persist] Failed to persist snapshot:', error);
    return json({ error: 'Failed to persist snapshot' }, 500);
  } finally {
    ydoc.destroy();
  }
}
