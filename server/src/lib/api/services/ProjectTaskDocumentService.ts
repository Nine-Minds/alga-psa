/**
 * Documents attached to a project task, for API-key clients (mobile).
 *
 * Project and task access is decided by the controller.
 */
import type { Knex } from 'knex';
import type { IDocument } from 'server/src/interfaces/document.interface';
import type { AuthenticatedApiRequest } from '../middleware/apiMiddleware';
import { listEntityDocuments } from './documents/listEntityDocuments';

export class ProjectTaskDocumentService {
  async listDocuments(
    knex: Knex,
    taskId: string,
    context: AuthenticatedApiRequest['context'],
    documentId?: string,
  ): Promise<IDocument[]> {
    return listEntityDocuments(knex, { entityType: 'project_task', entityId: taskId, documentId }, context);
  }
}
