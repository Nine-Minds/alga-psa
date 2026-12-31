/**
 * API Contact Group Controller
 *
 * A client's contact groups, their members and the groups a contact is in. Reads need contact:read and
 * every write contact:update, like the contact groups tab of a client.
 */

import { NextRequest, NextResponse } from 'next/server';
import { ApiBaseController } from './ApiBaseController';
import type { BaseService } from './types';
import { ContactGroupService } from '../services/ContactGroupService';
import {
  addContactGroupMembersSchema,
  createContactGroupSchema,
  replaceContactGroupMembersSchema,
  replaceContactGroupsSchema,
  updateContactGroupSchema,
} from '../schemas/contactGroup';
import {
  AuthenticatedApiRequest,
  ValidationError,
  createSuccessResponse,
  handleApiError,
} from '../middleware/apiMiddleware';

/** This controller owns no CRUD surface; the inherited handlers are never routed. */
const noCrudService: BaseService = {
  list: async () => { throw new Error('Not supported'); },
  getById: async () => { throw new Error('Not supported'); },
  create: async () => { throw new Error('Not supported'); },
  update: async () => { throw new Error('Not supported'); },
  delete: async () => { throw new Error('Not supported'); },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id that follows `segment` in the path, e.g. `members` in …/members/{contactId}. */
function pathId(req: NextRequest, segment: string, label: string): string {
  const parts = new URL(req.url).pathname.split('/');
  const index = parts.indexOf(segment);
  const id = index === -1 ? '' : parts[index + 1] ?? '';
  if (!UUID.test(id)) throw new ValidationError(`Invalid ${label} ID format`);
  return id;
}

const clientIdOf = (req: NextRequest) => pathId(req, 'clients', 'client');
const groupIdOf = (req: NextRequest) => pathId(req, 'contact-groups', 'contact group');

export class ApiContactGroupController extends ApiBaseController {
  constructor(private readonly groups = new ContactGroupService()) {
    super(noCrudService, {
      resource: 'contact',
      permissions: { create: 'update', read: 'read', update: 'update', delete: 'update', list: 'read' },
    });
  }

  private handle(action: 'read' | 'update', work: (req: AuthenticatedApiRequest) => Promise<NextResponse>) {
    return async (req: NextRequest): Promise<NextResponse> => {
      try {
        const apiRequest = await this.authenticate(req);
        return await this.runWithApiKeyContext(apiRequest, async () => {
          await this.checkPermission(apiRequest, action);
          return work(apiRequest);
        });
      } catch (error) {
        return handleApiError(error);
      }
    };
  }

  /** GET /api/v1/clients/{id}/contact-groups */
  listForClient() {
    return this.handle('read', async (req) =>
      createSuccessResponse(await this.groups.listForClient(clientIdOf(req), req.context), 200, undefined, req));
  }

  /** POST /api/v1/clients/{id}/contact-groups */
  createForClient() {
    return this.handle('update', async (req) => {
      const clientId = clientIdOf(req);
      const body = await this.validateData(req, createContactGroupSchema);
      return createSuccessResponse(await this.groups.create(clientId, body, req.context), 201, undefined, req);
    });
  }

  /** GET /api/v1/clients/{id}/contact-groups/{groupId} */
  getGroup() {
    return this.handle('read', async (req) =>
      createSuccessResponse(await this.groups.getForClient(clientIdOf(req), groupIdOf(req), req.context), 200, undefined, req));
  }

  /** PUT /api/v1/clients/{id}/contact-groups/{groupId} */
  updateGroup() {
    return this.handle('update', async (req) => {
      const [clientId, groupId] = [clientIdOf(req), groupIdOf(req)];
      const body = await this.validateData(req, updateContactGroupSchema);
      return createSuccessResponse(await this.groups.update(clientId, groupId, body, req.context), 200, undefined, req);
    });
  }

  /** DELETE /api/v1/clients/{id}/contact-groups/{groupId}?force=true */
  deleteGroup() {
    return this.handle('update', async (req) => {
      const force = new URL(req.url).searchParams.get('force') === 'true';
      await this.groups.delete(clientIdOf(req), groupIdOf(req), force, req.context);
      return createSuccessResponse(null, 204);
    });
  }

  /** GET /api/v1/clients/{id}/contact-groups/{groupId}/members */
  listMembers() {
    return this.handle('read', async (req) =>
      createSuccessResponse(await this.groups.listMembers(clientIdOf(req), groupIdOf(req), req.context), 200, undefined, req));
  }

  /** POST /api/v1/clients/{id}/contact-groups/{groupId}/members */
  addMembers() {
    return this.handle('update', async (req) => {
      const [clientId, groupId] = [clientIdOf(req), groupIdOf(req)];
      const { contact_ids } = await this.validateData(req, addContactGroupMembersSchema);
      return createSuccessResponse(await this.groups.addMembers(clientId, groupId, contact_ids, req.context), 200, undefined, req);
    });
  }

  /** PUT /api/v1/clients/{id}/contact-groups/{groupId}/members */
  replaceMembers() {
    return this.handle('update', async (req) => {
      const [clientId, groupId] = [clientIdOf(req), groupIdOf(req)];
      const { contact_ids } = await this.validateData(req, replaceContactGroupMembersSchema);
      return createSuccessResponse(await this.groups.replaceMembers(clientId, groupId, contact_ids, req.context), 200, undefined, req);
    });
  }

  /** DELETE /api/v1/clients/{id}/contact-groups/{groupId}/members/{contactId} */
  removeMember() {
    return this.handle('update', async (req) => {
      await this.groups.removeMember(clientIdOf(req), groupIdOf(req), pathId(req, 'members', 'contact'), req.context);
      return createSuccessResponse(null, 204);
    });
  }

  /** GET /api/v1/contacts/{id}/contact-groups */
  listForContact() {
    return this.handle('read', async (req) =>
      createSuccessResponse(await this.groups.listForContact(pathId(req, 'contacts', 'contact'), req.context), 200, undefined, req));
  }

  /** PUT /api/v1/contacts/{id}/contact-groups */
  replaceForContact() {
    return this.handle('update', async (req) => {
      const contactId = pathId(req, 'contacts', 'contact');
      const { group_ids } = await this.validateData(req, replaceContactGroupsSchema);
      return createSuccessResponse(await this.groups.replaceForContact(contactId, group_ids, req.context), 200, undefined, req);
    });
  }
}
