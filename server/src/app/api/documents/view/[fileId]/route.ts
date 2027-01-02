import { coManagedWorkspaceDenial } from '@/lib/api/coManagedWorkspaceDenial';
import { NextRequest, NextResponse } from 'next/server';
import { createTenantKnex } from 'server/src/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { getConnection } from '@/lib/db/db';
import { StorageProviderFactory, FileStoreModel } from '@alga-psa/storage';
import { isProductArtifact } from '@alga-psa/storage/productArtifacts';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { ApiKeyServiceForApi } from 'server/src/lib/services/apiKeyServiceForApi';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import { assertApiPrincipal } from '@/lib/api/middleware/apiMiddleware';
import { runWithTenant } from 'server/src/lib/db';
import { getAuthorizedDocumentByFileId } from '@alga-psa/documents/actions/documentActions';
import { isHiddenInvoiceDocument } from '@alga-psa/shared/lib/invoiceDocumentAuthorization';
import { resolveDocumentServingPolicy, buildContentDisposition } from '@alga-psa/core';

// LEVERAGE: pattern document-byte-serving — serving policy now lives in @alga-psa/core resolveDocumentServingPolicy; byte fetching is still per-route
const TENANT_LOGO_DISCOVERY_TENANT = 'tenant-logo-file-discovery';
const TENANT_LOGO_DISCOVERY_REASON = 'public tenant logo file lookup before tenant is known';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ fileId: string }> }
) {
  const resolvedParams = await params;
  const fileId = resolvedParams.fileId;

  if (!fileId) {
    return new NextResponse('File ID is required', { status: 400 });
  }

  try {
    // First, check if this is a public tenant logo using admin connection
    let isTenantLogo = false;
    let fileRecord: any = null;
    let fileTenant: string | null = null;

    // Use admin connection to check if this is a tenant logo (no auth required)
    const adminKnex = await getConnection();

    // Get file record to determine tenant
    const fileRecordAdmin = await tenantDb(adminKnex, TENANT_LOGO_DISCOVERY_TENANT)
      .unscoped('external_files', TENANT_LOGO_DISCOVERY_REASON)
      .where({ file_id: fileId, is_deleted: false })
      .first();

    if (fileRecordAdmin) {
      fileTenant = fileRecordAdmin.tenant;
      fileRecord = fileRecordAdmin;
      const tenantScopedAdminDb = tenantDb(adminKnex, fileTenant);

      // Check if this is a tenant logo
      const documentRecord = await tenantScopedAdminDb.table('documents')
        .select('document_id')
        .where({ file_id: fileId })
        .first();

      if (documentRecord) {
        const tenantLogoAssoc = await tenantScopedAdminDb.table('document_associations')
          .where({
            document_id: documentRecord.document_id,
            entity_type: 'tenant',
            is_entity_logo: true,
          })
          .first();

        if (tenantLogoAssoc) {
          const documentId = documentRecord.document_id;
          const [ticketAttachment, scopedAttachment, assetAssociation] = await Promise.all([
            tenantScopedAdminDb.table('ticket_comment_attachments').where({ document_id: documentId }).first('document_id'),
            tenantScopedAdminDb.table('comment_attachment_drafts').where({ document_id: documentId }).first('document_id'),
            tenantScopedAdminDb.table('document_associations').where({ document_id: documentId, entity_type: 'asset' }).first('document_id'),
          ]);
          isTenantLogo = !ticketAttachment && !scopedAttachment && !assetAssociation;
        }
      }
    }

    // Now handle authentication and permissions
    let user: any = null;
    let tenant = fileTenant; // Use the tenant from the file for public logos
    let knex = adminKnex;    // Use admin connection for public logos

    // If it's not a tenant logo, we need authentication
    if (!isTenantLogo) {
      // Try session-based auth first, then fall back to API key auth (mobile app)
      try {
        user = await getCurrentUser();
      } catch {
        // No session context (e.g. mobile API request) — fall through to API key auth
      }
      if (user) {
        const tenantContext = await createTenantKnex();
        knex = tenantContext.knex;
        tenant = tenantContext.tenant;
      } else {
        const apiKey = request.headers.get('x-api-key');
        if (apiKey) {
          const keyRecord = await ApiKeyServiceForApi.validateApiKeyAnyTenant(apiKey);
          if (keyRecord) {
            tenant = keyRecord.tenant;
            const resolved = await runWithTenant(tenant!, async () => {
              const u = await findUserByIdForApi(keyRecord.user_id, tenant!);
              try {
                assertApiPrincipal(u);
              } catch {
                return null;
              }
              const ctx = await createTenantKnex();
              return { user: u, knex: ctx.knex };
            });
            if (!resolved) {
              return new NextResponse('Unauthorized', { status: 401 });
            }
            user = resolved.user;
            knex = resolved.knex;
          }
        }
      }

      if (!tenant || !user) {
        return new NextResponse('Unauthorized', { status: 401 });
      }

      // Re-fetch inside the caller's tenant: findById resolves its tenant from
      // async context, which a session request has not entered yet. Without it
      // a retired or foreign file threw instead of falling through to the 404.
      if (!fileRecord || fileRecord.tenant !== tenant) {
        fileRecord = await runWithTenant(tenant, () => FileStoreModel.findById(knex, fileId));
      }
      // Also accept a document id and serve its current file: generated PDFs
      // are re-rendered in place, so a file id copied from a list can be stale.
      if (!fileRecord) {
        const document = await tenantDb(knex, tenant).table('documents')
          .where({ document_id: fileId })
          .first('file_id');
        const documentFileId = document?.file_id;
        if (documentFileId) {
          fileRecord = await runWithTenant(tenant, () => FileStoreModel.findById(knex, documentFileId));
        }
      }
    }

    // An export or migration file is never a document, whatever row names it.
    if (!fileRecord || isProductArtifact(fileRecord)) {
      return new NextResponse('File not found', { status: 404 });
    }

    // --- Permission Check ---
    if (!isTenantLogo) {
      if (!user || !tenant) {
        return new NextResponse('Unauthorized', { status: 401 });
      }
      const denial = await coManagedWorkspaceDenial(tenant);
      if (denial) return denial;
      const authorizedDocument = await withTransaction(knex, async (trx) =>
        getAuthorizedDocumentByFileId(trx, tenant, user, fileRecord.file_id, { allowServiceRequestCommentAttachments: true })
      );
      if (!authorizedDocument) {
        // Another profile's invoice file answers like a file that does not exist.
        return await isHiddenInvoiceDocument(knex, tenant, user, fileRecord.file_id)
          ? new NextResponse('File not found', { status: 404 })
          : new NextResponse('Forbidden', { status: 403 });
      }
    }

    // Only servable types (images, videos, PDFs) are streamed here. Whether the
    // browser may render them inline is a separate question answered by the
    // policy: SVG is servable but always sent as an attachment.
    const policy = resolveDocumentServingPolicy(fileRecord.mime_type);
    if (!policy.servable) {
        return new NextResponse('File type not supported for viewing', { status: 400 });
    }

    // Get the storage provider instance
    const provider = await StorageProviderFactory.createProvider();

    // Handle HTTP Range requests for video files (needed for video seeking and previews)
    const range = request.headers.get('range');
    const isVideoFile = policy.mimeType.startsWith('video/');
    const applyPolicyHeaders = (headers: Headers) => {
      for (const [name, value] of Object.entries(policy.headers)) headers.set(name, value);
      headers.set('Content-Disposition', buildContentDisposition(policy.disposition, fileRecord.original_name?.split(/[\\/]/).pop()?.trim()));
    };

    if (range && isVideoFile) {
      // Parse range header (e.g., "bytes=0-1023" or "bytes=1024-")
      const rangeMatch = range.match(/bytes=(\d+)-(\d*)/);
      if (!rangeMatch) {
        return new NextResponse('Invalid Range', { status: 416 });
      }

      const start = parseInt(rangeMatch[1], 10);
      const end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : fileRecord.file_size - 1;
      const fileSize = fileRecord.file_size;

      // Validate range
      if (start >= fileSize || end >= fileSize || start > end) {
        const headers = new Headers();
        headers.set('Content-Range', `bytes */${fileSize}`);
        return new NextResponse('Range Not Satisfiable', { status: 416, headers });
      }

      const contentLength = end - start + 1;

      // Get the readable stream for the file range
      const stream = await provider.getReadStream(fileRecord.storage_path, { start, end });

      // Set headers for partial content
      const headers = new Headers();
      headers.set('Content-Type', fileRecord.mime_type);
      headers.set('Accept-Ranges', 'bytes');
      headers.set('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      headers.set('Content-Length', contentLength.toString());
      headers.set('Cache-Control', 'private, no-store');
      applyPolicyHeaders(headers);

      // Return partial content (206)
      return new NextResponse(stream as any, {
        status: 206, // Partial Content
        headers,
      });
    } else {
      // Get the full readable stream for the file
      const stream = await provider.getReadStream(fileRecord.storage_path);

      // Set headers for full content
      const headers = new Headers();
      headers.set('Content-Type', fileRecord.mime_type);
      headers.set('Content-Length', fileRecord.file_size.toString());
      
      // Add Accept-Ranges header for video files to indicate range support
      if (isVideoFile) {
        headers.set('Accept-Ranges', 'bytes');
      }
      
      // Cache for 1 hour (adjust as needed)
      headers.set('Cache-Control', 'private, no-store');
      applyPolicyHeaders(headers);

      // Return the full stream response
      return new NextResponse(stream as any, {
        status: 200,
        headers,
      });
    }

  } catch (error) {
    console.error(`Error serving file ${fileId}:`, error);
    if (error instanceof Error && error.message.includes('File not found')) {
        return new NextResponse('File not found in storage', { status: 404 });
    }
    return new NextResponse('Internal Server Error', { status: 500 });
  }
}

export const dynamic = 'force-dynamic';
