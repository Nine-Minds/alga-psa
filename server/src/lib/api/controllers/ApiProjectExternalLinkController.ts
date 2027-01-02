/**
 * API Project External Link Controller
 * External system links of projects and project tasks: the same endpoints for both owners.
 *
 * The coarse permission and the owner's read gate are checked here; the link actions decide the rest
 * (internal callers only, the project's update policy, comment access, hidden link values).
 */

import { NextRequest, NextResponse } from 'next/server';
import type { ZodSchema } from 'zod';
import {
  addProjectExternalLink,
  addTaskExternalLink,
  findProjectByExternalLink,
  findTaskByExternalLink,
  getProjectExternalLinks,
  getTaskExternalLinks,
  removeProjectExternalLink,
  updateProjectExternalLink,
  type ProjectExternalLinkMatch,
  type TaskExternalLinkMatch,
} from '@alga-psa/projects/actions/externalLinks/externalLinkActions';
import {
  PROJECT_EXTERNAL_LINK_LOOKUP_SOURCE,
  PROJECT_EXTERNAL_LINK_SOURCE,
  PROJECT_TASK_EXTERNAL_LINK_LOOKUP_SOURCE,
  type RedactableRecordSource,
} from '@alga-psa/authorization/recordProjectionDescriptors';
import { ExternalLinkValidationError } from '@alga-psa/shared/services/externalLinks/externalLinkPersistence';
import { ApiProjectController } from './ApiProjectController';
import { reprojectUnderDecision, type AuthorizedProjection } from './authorizationKernel';
import { uuidSchema } from '../schemas/common';
import { externalLinkLookupQuerySchema, updateExternalLinkFieldsSchema } from '../schemas/externalLink';
import { createProjectExternalLinkSchema, createProjectTaskExternalLinkSchema } from '../schemas/project';
import {
  AuthenticatedApiRequest,
  NotFoundError,
  ValidationError,
  createServerActionErrorResponse,
  createSuccessResponse,
  handleApiError,
  isServerActionErrorResult,
} from '../middleware/apiMiddleware';

type LinkOwnerKind = 'project' | 'task';
type LinkMatch = ProjectExternalLinkMatch | TaskExternalLinkMatch;

interface LinkOwner {
  id: string;
  gate: AuthorizedProjection<Record<string, any>>;
}

const OWNERS: Record<LinkOwnerKind, {
  /** Path segment in front of the owner's id. */
  segment: string;
  list: (id: string) => ReturnType<typeof getProjectExternalLinks>;
  createSchema: ZodSchema;
  add: (id: string, data: any) => ReturnType<typeof addProjectExternalLink>;
  find: (input: Parameters<typeof findProjectByExternalLink>[0]) => ReturnType<typeof findProjectByExternalLink | typeof findTaskByExternalLink>;
  lookupSource: RedactableRecordSource;
}> = {
  project: {
    segment: 'projects',
    list: getProjectExternalLinks,
    createSchema: createProjectExternalLinkSchema,
    add: (id, data) => addProjectExternalLink({ project_id: id, ...data }),
    find: findProjectByExternalLink,
    lookupSource: PROJECT_EXTERNAL_LINK_LOOKUP_SOURCE,
  },
  task: {
    segment: 'tasks',
    list: getTaskExternalLinks,
    createSchema: createProjectTaskExternalLinkSchema,
    add: (id, data) => addTaskExternalLink({ task_id: id, ...data }),
    find: findTaskByExternalLink,
    lookupSource: PROJECT_TASK_EXTERNAL_LINK_LOOKUP_SOURCE,
  },
};

export class ApiProjectExternalLinkController extends ApiProjectController {
  private pathId(req: NextRequest, segment: string, label: string): string {
    const parts = new URL(req.url).pathname.split('/');
    const id = parts[parts.indexOf(segment) + 1];
    if (!uuidSchema.safeParse(id).success) throw new ValidationError(`Invalid ${label} ID format`);
    return id;
  }

  private handle(permission: 'read' | 'update', run: (apiRequest: AuthenticatedApiRequest) => Promise<NextResponse>) {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, permission);
          return run(apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /** The project or task in the path; 404 when the caller may not read it. */
  private async loadOwner(apiRequest: AuthenticatedApiRequest, kind: LinkOwnerKind): Promise<LinkOwner> {
    const id = this.pathId(apiRequest, OWNERS[kind].segment, kind);
    const gate = kind === 'project'
      ? await this.assertProjectReadAllowed(apiRequest, id)
      : await this.assertTaskProjectAllowed(apiRequest, id);
    return { id, gate };
  }

  /** The link in the path; 404 unless it belongs to the owner and the caller may see it. */
  private async loadLinkId(apiRequest: AuthenticatedApiRequest, kind: LinkOwnerKind, owner: LinkOwner): Promise<string> {
    const linkId = this.pathId(apiRequest, 'external-links', 'external link');
    const links = await OWNERS[kind].list(owner.id);
    if (isServerActionErrorResult(links) || !links.some((link) => link.link_id === linkId)) {
      throw new NotFoundError('External link not found');
    }
    return linkId;
  }

  private respond(apiRequest: AuthenticatedApiRequest, owner: LinkOwner, result: object, status = 200): NextResponse {
    if (isServerActionErrorResult(result)) return createServerActionErrorResponse(result);
    return createSuccessResponse(reprojectUnderDecision(owner.gate, result, PROJECT_EXTERNAL_LINK_SOURCE), status, undefined, apiRequest);
  }

  listExternalLinks(kind: LinkOwnerKind) {
    return this.handle('read', async (apiRequest) => {
      const owner = await this.loadOwner(apiRequest, kind);
      return this.respond(apiRequest, owner, await OWNERS[kind].list(owner.id));
    });
  }

  createExternalLink(kind: LinkOwnerKind) {
    return this.handle('update', async (apiRequest) => {
      const owner = await this.loadOwner(apiRequest, kind);
      const data = await this.validateData(apiRequest, OWNERS[kind].createSchema);
      return this.respond(apiRequest, owner, await OWNERS[kind].add(owner.id, data), 201);
    });
  }

  updateExternalLink(kind: LinkOwnerKind) {
    return this.handle('update', async (apiRequest) => {
      const owner = await this.loadOwner(apiRequest, kind);
      const data = await this.validateData(apiRequest, updateExternalLinkFieldsSchema);
      const linkId = await this.loadLinkId(apiRequest, kind, owner);
      return this.respond(apiRequest, owner, await updateProjectExternalLink(linkId, data));
    });
  }

  deleteExternalLink(kind: LinkOwnerKind) {
    return this.handle('update', async (apiRequest) => {
      const owner = await this.loadOwner(apiRequest, kind);
      const linkId = await this.loadLinkId(apiRequest, kind, owner);
      return this.respond(apiRequest, owner, await removeProjectExternalLink(linkId));
    });
  }

  /** The project or task that carries an external record. Dedupe primitive for inbound integrations. */
  findByExternalLink(kind: LinkOwnerKind) {
    return this.handle('read', async (apiRequest) => {
      const data = await this.validateQuery(apiRequest, externalLinkLookupQuerySchema);
      const result = await OWNERS[kind].find({
        system: data.system,
        external_id: data.external_id,
        external_parent_id: data.external_parent_id ?? null,
        realm: data.realm ?? null,
      });
      if (isServerActionErrorResult(result)) return createServerActionErrorResponse(result);

      const matches: LinkMatch[] = !result ? [] : 'candidates' in result ? result.candidates : [result];
      const visible: object[] = [];
      for (const match of matches) {
        const projection = await this.projectMatch(apiRequest, match, data, OWNERS[kind].lookupSource);
        if (projection) visible.push(projection);
      }
      if (visible.length === 0) throw new NotFoundError(`No ${kind} found for that external link`);
      // Judged only among the records this caller may see, so a hidden one is never confirmed.
      if (visible.length > 1) {
        throw new ExternalLinkValidationError(
          'ambiguous_external_link',
          'That external record exists on more than one site; specify the realm',
        );
      }
      return createSuccessResponse(visible[0], 200, undefined, apiRequest);
    });
  }

  /** Null when the project, the link, or any value the caller searched by is hidden from them. */
  private async projectMatch(
    apiRequest: AuthenticatedApiRequest, match: LinkMatch, predicate: Record<string, unknown>, source: RedactableRecordSource,
  ): Promise<object | null> {
    let gate: AuthorizedProjection<Record<string, any>>;
    try {
      gate = await this.assertProjectReadAllowed(apiRequest, match.project_id);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
    const projection = reprojectUnderDecision(gate, match, source);
    const searched = reprojectUnderDecision(gate, { ...match, link: predicate }, source)?.link;
    if (!projection?.link || !searched || Object.keys(predicate).some((key) => !Object.hasOwn(searched, key))) return null;
    return projection;
  }
}
