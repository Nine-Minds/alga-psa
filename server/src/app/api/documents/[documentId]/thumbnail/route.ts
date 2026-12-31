import { coManagedWorkspaceDenial } from '@/lib/api/coManagedWorkspaceDenial';
import { canReadDocument } from '@alga-psa/documents/lib/documentPermissions';
import { NextRequest, NextResponse } from 'next/server';
import { createTenantKnex } from 'server/src/lib/db';
import { StorageError, StorageProviderFactory } from '@alga-psa/storage';
import { isProductArtifact } from '@alga-psa/storage/productArtifacts';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { getAuthorizedDocumentById } from '@alga-psa/documents/actions/documentActions';
import { buildDocumentPreviewHeaders } from '@alga-psa/core';

/**
 * GET /api/documents/[documentId]/thumbnail
 *
 * Serves the cached thumbnail for a document
 * Returns a private 200x200 JPEG thumbnail
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ documentId: string }> }
) {
  const resolvedParams = await params;
  const documentId = resolvedParams.documentId;

  if (!documentId) {
    return new NextResponse('Document ID is required', { status: 400 });
  }

  try {
    // Authentication check
    const currentUser = await getCurrentUser();
    if (!currentUser) {
      return new NextResponse('Unauthorized', { status: 401 });
    }

    const denial = await coManagedWorkspaceDenial(currentUser.tenant);
    if (denial) return denial;

    // Permission check
    if (!await canReadDocument(currentUser, documentId)) {
      return new NextResponse('Forbidden - Cannot read documents', { status: 403 });
    }

    const { knex, tenant } = await createTenantKnex();
    if (!tenant) {
      return new NextResponse('No tenant found', { status: 400 });
    }

    const document = await withTransaction(knex, async (trx) =>
      getAuthorizedDocumentById(trx, tenant, currentUser as any, documentId)
    );

    if (!document) {
      return new NextResponse('Document not found', { status: 404 });
    }

    // If no thumbnail, return 404
    if (!document.thumbnail_file_id) {
      // For images without generated thumbnails, could fallback to original
      // But for now, return 404 to indicate thumbnail needs to be generated
      return new NextResponse('Thumbnail not available', { status: 404 });
    }

    const fileRecord = await tenantDb(knex, tenant).table('external_files')
      .where({ file_id: document.thumbnail_file_id, is_deleted: false })
      .first();

    if (!fileRecord) {
      return new NextResponse('Thumbnail file not found in storage', { status: 404 });
    }

    if (isProductArtifact(fileRecord)) {
      return new NextResponse('File not found', { status: 404 });
    }

    const provider = await StorageProviderFactory.createProvider();
    const buffer = await provider.download(fileRecord.storage_path);

    const headers = new Headers();
    // Derived bytes may render inline only for the established raster allowlist.
    // Legacy rows that point at an upload are neutralized by the shared policy.
    for (const [name, value] of Object.entries(buildDocumentPreviewHeaders(fileRecord.mime_type))) {
      headers.set(name, value);
    }
    headers.set('Content-Length', buffer.length.toString());

    // Do not cache protected bytes across permission changes.
    headers.set('Cache-Control', 'private, no-store');

    // ETag based on file ID for cache validation
    headers.set('ETag', `"${document.thumbnail_file_id}"`);

    // Last-Modified based on generation time
    if (document.preview_generated_at) {
      headers.set('Last-Modified', new Date(document.preview_generated_at).toUTCString());
    }

    // Check if client has cached version (ETag match)
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch === `"${document.thumbnail_file_id}"`) {
      return new NextResponse(null, { status: 304, headers });
    }

    return new NextResponse(buffer as any, {
      status: 200,
      headers,
    });

  } catch (error) {
    if (
      error instanceof StorageError &&
      error.operation === 'download' &&
      (error.cause?.message === 'File not found' || error.message === 'File not found')
    ) {
      return new NextResponse('Thumbnail file not found in storage', { status: 404 });
    }

    console.error(`Error serving thumbnail for document ${documentId}:`, error);
    return new NextResponse('Internal Server Error', { status: 500 });
  }
}

export const dynamic = 'force-dynamic';
