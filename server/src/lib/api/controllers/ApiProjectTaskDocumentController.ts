/**
 * API Project Task Document Controller
 * List, upload and serve the files attached to a project task, for API-key clients (mobile).
 *
 * Reading needs `project:read` and `document:read`; uploading needs `project:update` and
 * `document:create`, as in `POST /api/v1/documents`. Every operation also requires record-level
 * access to the parent project.
 */
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { NextRequest, NextResponse } from 'next/server';
import type { Knex } from 'knex';
import { StorageService } from '@alga-psa/storage/StorageService';
import {
  TICKET_DOCUMENT_DOWNLOAD_SOURCE,
  TICKET_DOCUMENT_SOURCE,
  TICKET_DOCUMENT_VARIANT_SOURCES,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import type { IDocument } from 'server/src/interfaces/document.interface';
import { ApiBaseController } from './ApiBaseController';
import { reprojectUnderDecision, type AuthorizedProjection } from './authorizationKernel';
import { ApiDocumentService } from '../services/ApiDocumentService';
import { ProjectTaskDocumentService } from '../services/ProjectTaskDocumentService';
import { attachDocument } from '../services/documents/attachDocument';
import { loadDocumentVariant, type DocumentVariant } from '../services/documents/documentVariant';
import { authorizeProjectTaskMutation, authorizeProjectTaskRead } from '../services/documents/entityAdapters';
import { createProjectedFileResponse, createProjectedPreviewResponse } from '../utils/projectedFileResponse';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import { getConnection } from '../../db/db';
import {
  AuthenticatedApiRequest,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  createSuccessResponse,
  handleApiError,
} from '../middleware/apiMiddleware';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface TaskRequest {
  apiRequest: AuthenticatedApiRequest;
  req: NextRequest;
  knex: Knex;
  taskId: string;
}

interface TaskDocumentRequest extends TaskRequest {
  gate: AuthorizedProjection<Record<string, any>>;
  document: IDocument;
}

export class ApiProjectTaskDocumentController extends ApiBaseController {
  private documentService = new ProjectTaskDocumentService();

  constructor() {
    super(new ApiDocumentService(), {
      resource: 'project',
      permissions: { read: 'read', list: 'read', update: 'update' },
    });
  }

  /** `.../tasks/{taskId}/documents[/{documentId}[/...]]` */
  private pathId(req: NextRequest, segment: 'tasks' | 'documents', label: string): string {
    const parts = new URL(req.url).pathname.split('/');
    const id = parts[parts.lastIndexOf(segment) + 1];
    if (!id || !UUID_RE.test(id)) throw new ValidationError(`Invalid ${label} ID format`);
    return id;
  }

  private async assertDocumentPermission(apiRequest: AuthenticatedApiRequest, action: 'read' | 'create', knex: Knex) {
    if (!(await hasApiContextPermission(apiRequest.context, 'document', action, knex))) {
      throw new ForbiddenError(`Permission denied: Cannot ${action} document`);
    }
  }

  private handle(run: (request: TaskRequest) => Promise<NextResponse>) {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req) as AuthenticatedApiRequest;
        const taskId = this.pathId(req, 'tasks', 'task');
        return await runWithApiContext(apiRequest.context, async () =>
          run({ apiRequest, req, taskId, knex: await getConnection(apiRequest.context.tenant) }));
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  private async authorizeRead({ apiRequest, taskId, knex }: TaskRequest) {
    await this.checkPermission(apiRequest, 'read');
    await this.assertDocumentPermission(apiRequest, 'read', knex);
    return authorizeProjectTaskRead(apiRequest, taskId, knex);
  }

  private handleDocument(run: (request: TaskDocumentRequest) => Promise<NextResponse>) {
    return this.handle(async (request) => {
      const documentId = this.pathId(request.req, 'documents', 'document');
      const gate = await this.authorizeRead(request);
      const [document] = await this.documentService.listDocuments(
        request.knex, request.taskId, request.apiRequest.context, documentId,
      );
      if (!document) throw new NotFoundError('Document not found');
      return run({ ...request, gate, document });
    });
  }

  list() {
    return this.handle(async (request) => {
      const gate = await this.authorizeRead(request);
      const documents = await this.documentService.listDocuments(request.knex, request.taskId, request.apiRequest.context);
      return createSuccessResponse(
        reprojectUnderDecision(gate, documents as Record<string, any>[], TICKET_DOCUMENT_SOURCE),
        200, undefined, request.apiRequest,
      );
    });
  }

  upload() {
    return this.handle(async ({ apiRequest, req, taskId, knex }) => {
      const { context } = apiRequest;
      await this.assertDocumentPermission(apiRequest, 'create', knex);
      await this.checkPermission(apiRequest, 'update');
      const gate = await authorizeProjectTaskMutation(context, taskId, knex);

      const file = (await req.formData()).get('file');
      if (!(file instanceof File)) {
        throw new ValidationError('Validation failed', [{ path: ['file'], message: 'file is required' }]);
      }

      const document = await attachDocument({
        knex,
        tenant: context.tenant,
        actorUserId: context.userId,
        viaPrincipalUserId: context.viaPrincipalUserId,
        target: { entityType: 'project_task', entityId: taskId },
        file: {
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          body: Readable.fromWeb(file.stream() as unknown as NodeReadableStream<Uint8Array>),
        },
        source: 'multipart',
        permissionContext: context,
        authorizeTarget: async (trx) => { await authorizeProjectTaskMutation(context, taskId, trx); },
      });
      return createSuccessResponse(
        reprojectUnderDecision(gate, document as Record<string, any>, TICKET_DOCUMENT_SOURCE),
        201, undefined, apiRequest,
      );
    });
  }

  download() {
    return this.handleDocument(async ({ req, gate, document }) => {
      if (!document.file_id) throw new NotFoundError('Document not found');
      const result = await StorageService.downloadFile(document.file_id);
      const metadata = reprojectUnderDecision(gate, {
        fileName: document.document_name || result.metadata.original_name,
        mimeType: document.mime_type || result.metadata.mime_type,
        disposition: 'attachment' as const,
      }, TICKET_DOCUMENT_DOWNLOAD_SOURCE);
      if (!metadata) throw new NotFoundError('Document not found');
      return createProjectedFileResponse(req, result.buffer, metadata);
    });
  }

  downloadVariant(variant: DocumentVariant) {
    return this.handleDocument(async ({ req, gate, document }) => {
      const result = await loadDocumentVariant(document, variant);
      const metadata = reprojectUnderDecision(
        gate, { fileId: result.fileId, mimeType: result.mimeType }, TICKET_DOCUMENT_VARIANT_SOURCES[variant],
      );
      if (!metadata) throw new NotFoundError('Document not found');
      return createProjectedPreviewResponse(req, result.buffer, metadata);
    });
  }
}
