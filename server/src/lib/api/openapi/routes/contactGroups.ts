import type { ZodTypeAny } from 'zod';
import { ApiOpenApiRegistry, zOpenApi } from '../registry';
import type { ApiResponseSpec } from '../types';
import { registerArrayEnvelope, registerSuccessEnvelope } from '../responseSchemas';

/** A client's contact groups, their members, and the groups a contact is in. */
export function registerContactGroupRoutes(registry: ApiOpenApiRegistry) {
  const tag = 'Contact Groups';
  const uuid = () => zOpenApi.string().guid();
  const scope = () => zOpenApi.enum(['client', 'contact']);
  const serviceRequestScope = () => zOpenApi.enum(['client', 'contact', 'group']);

  const clientId = uuid().describe('Client UUID from clients.client_id.');
  const groupId = uuid().describe('Contact group UUID; the group must belong to the client in the path.');
  const ClientParams = registry.registerSchema('ContactGroupClientParams', zOpenApi.object({ id: clientId }));
  const GroupParams = registry.registerSchema('ContactGroupParams', zOpenApi.object({ id: clientId, groupId }));
  const MemberParams = registry.registerSchema(
    'ContactGroupMemberParams',
    zOpenApi.object({ id: clientId, groupId, contactId: uuid().describe('contacts.contact_name_id of the member.') }),
  );
  const ContactParams = registry.registerSchema(
    'ContactGroupContactParams',
    zOpenApi.object({ id: uuid().describe('contacts.contact_name_id.') }),
  );
  const DeleteQuery = registry.registerSchema(
    'ContactGroupDeleteQuery',
    zOpenApi.object({
      force: zOpenApi.enum(['true', 'false']).optional().describe('true deletes a group that is still in use.'),
    }),
  );

  const fields = {
    name: zOpenApi.string().min(1).max(255).describe('Unique among the groups of the client.'),
    description: zOpenApi.string().nullable().optional(),
    limits_portal_visibility: zOpenApi.boolean().optional().describe(
      'true: the group limits what its members see in the client portal to its boards and scopes. false: it only names a set of people. board_ids and the ticket, asset and project scopes sent for a group that does not limit are not stored.',
    ),
    ticket_scope: scope().optional().describe('client: every ticket of the client on the group\'s boards. contact: only the member\'s own tickets.'),
    asset_scope: scope().optional().describe('client: every asset of the client. contact: only the member\'s own assets.'),
    project_scope: scope().optional().describe('client: every project of the client. contact: only the member\'s own projects.'),
    service_request_scope: serviceRequestScope().optional().describe(
      'Whose service requests the members see in the client portal. contact (the default for a new group): their own and those of their direct and indirect reports. group: also those of the other members of this group. client: every service request of the client. Stored and applied whether or not the group limits portal visibility.',
    ),
    is_client_default: zOpenApi.boolean().optional().describe(
      'true makes this the group new tickets of the client are shared with when nobody names one; the client\'s previous default stops being it. false clears it if this group is the default. Existing tickets do not change.',
    ),
    board_ids: zOpenApi.array(uuid()).max(500).optional().describe('Boards whose tickets the group shows. None: the group shows no tickets.'),
  };
  const contactIds = () => zOpenApi.array(uuid()).max(500);
  const CreateBody = registry.registerSchema(
    'ContactGroupCreateBody',
    zOpenApi.object({ ...fields, contact_ids: contactIds().optional().describe('First members; all of the client in the path.') }),
  );
  const UpdateBody = registry.registerSchema(
    'ContactGroupUpdateBody',
    zOpenApi.object({ ...fields, name: fields.name.optional() }).describe('An omitted field keeps its stored value; board_ids replaces the whole set.'),
  );
  const AddMembersBody = registry.registerSchema('ContactGroupAddMembersBody', zOpenApi.object({ contact_ids: contactIds().min(1) }));
  const ReplaceMembersBody = registry.registerSchema('ContactGroupReplaceMembersBody', zOpenApi.object({ contact_ids: contactIds() }));
  const ContactGroupsBody = registry.registerSchema(
    'ContactGroupsOfContactBody',
    zOpenApi.object({ group_ids: zOpenApi.array(uuid()).max(500) }),
  );

  const Member = registry.registerSchema(
    'ContactGroupMember',
    zOpenApi.object({
      contact_name_id: uuid(),
      full_name: zOpenApi.string(),
      email: zOpenApi.string().nullable(),
      is_inactive: zOpenApi.boolean(),
    }),
  );
  const groupFields = {
    group_id: uuid(),
    client_id: uuid(),
    name: zOpenApi.string(),
    description: zOpenApi.string().nullable(),
    limits_portal_visibility: zOpenApi.boolean(),
    ticket_scope: scope(),
    asset_scope: scope(),
    project_scope: scope(),
    service_request_scope: serviceRequestScope(),
    is_client_default: zOpenApi.boolean().describe('The group new tickets of the client are shared with when nobody names one. At most one per client.'),
    boards: zOpenApi.array(zOpenApi.object({ board_id: uuid(), board_name: zOpenApi.string() })),
    member_count: zOpenApi.number().int().describe('All members, including contacts the caller may not see.'),
  };
  const Group = registry.registerSchema('ContactGroupResource', zOpenApi.object(groupFields));
  const GroupWithMembers = registry.registerSchema(
    'ContactGroupWithMembersResource',
    zOpenApi.object({ ...groupFields, members: zOpenApi.array(Member) }),
  );
  const Summary = registry.registerSchema(
    'ContactGroupOfContact',
    zOpenApi.object({ group_id: uuid(), name: zOpenApi.string(), limits_portal_visibility: zOpenApi.boolean() }),
  );
  const ApiError = registry.registerSchema(
    'ContactGroupApiError',
    zOpenApi.object({
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
    }),
  );
  const UsageError = registry.registerSchema(
    'ContactGroupInUseError',
    zOpenApi.object({
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.object({
          limits_portal_visibility: zOpenApi.boolean(),
          service_request_scope: serviceRequestScope().describe('group or client: members lose access to the service requests the group shared.'),
          members: zOpenApi.array(zOpenApi.object({
            contact_name_id: uuid(),
            full_name: zOpenApi.string(),
            email: zOpenApi.string().nullable(),
          })),
          hidden_member_count: zOpenApi.number().int().describe('Members the caller may not see.'),
          service_requests: zOpenApi.array(zOpenApi.object({
            definition_id: uuid(),
            name: zOpenApi.string(),
            left_without_audience: zOpenApi.boolean().describe('true: the form would be offered to nobody once the group is gone.'),
          })),
          ticket_count: zOpenApi.number().int().describe('Tickets shared with the group, open and closed.'),
          is_client_default: zOpenApi.boolean().describe('true: new tickets of the client are no longer shared with a default group once this one is gone.'),
        }).optional(),
      }),
    }),
  );

  const GroupEnvelope = registerSuccessEnvelope(registry, 'ContactGroupEnvelope', GroupWithMembers);
  const GroupListEnvelope = registerArrayEnvelope(registry, 'ContactGroupListEnvelope', Group);
  const MemberListEnvelope = registerArrayEnvelope(registry, 'ContactGroupMemberListEnvelope', Member);
  const SummaryListEnvelope = registerArrayEnvelope(registry, 'ContactGroupsOfContactEnvelope', Summary);

  const GROUPS = '/api/v1/clients/{id}/contact-groups';
  const GROUP = `${GROUPS}/{groupId}`;
  const ofGroup = 'Client or contact group not found, or outside the caller\'s client scope.';

  const register = (route: {
    method: 'get' | 'post' | 'put' | 'delete';
    path: string;
    summary: string;
    description: string;
    params: ZodTypeAny;
    query?: ZodTypeAny;
    body?: ZodTypeAny;
    success: ApiResponseSpec & { status: 200 | 201 | 204 };
    notFound: string;
    conflict?: ApiResponseSpec;
  }) => {
    const action = route.method === 'get' ? 'read' : 'update';
    const { status, ...success } = route.success;
    const conflict: Record<number, ApiResponseSpec> = route.conflict ? { 409: route.conflict } : {};
    registry.registerRoute({
      method: route.method,
      path: route.path,
      summary: route.summary,
      description: route.description,
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: {
        params: route.params,
        ...(route.query ? { query: route.query } : {}),
        ...(route.body ? { body: { schema: route.body } } : {}),
      },
      responses: {
        [status]: success,
        400: { description: route.body ? 'Invalid id or payload, or an id in the payload is not of this client.' : 'Invalid id format.', schema: ApiError },
        401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
        403: { description: `Permission denied for contact ${action}.`, schema: ApiError },
        404: { description: route.notFound, schema: ApiError },
        ...conflict,
        500: { description: 'Unexpected contact group failure.', schema: ApiError },
      },
      extensions: { 'x-tenant-scoped': true, 'x-rbac-resource': 'contact', 'x-rbac-action': action },
      edition: 'both',
    });
  };

  const duplicate = { description: 'The client already has a contact group with this name.', schema: ApiError };

  register({
    method: 'get',
    path: GROUPS,
    summary: 'List contact groups of a client',
    description: 'Returns the client\'s contact groups by name, with boards, scopes, whether each group limits portal visibility, and the member count.',
    params: ClientParams,
    success: { status: 200, description: 'Contact groups returned.', schema: GroupListEnvelope },
    notFound: 'Client not found, or outside the caller\'s client scope.',
  });
  register({
    method: 'post',
    path: GROUPS,
    summary: 'Create a contact group',
    description: 'Creates a contact group for the client, optionally with its first members. A contact can be in several groups. In the client portal a contact in several limiting groups sees what each of them grants; groups that do not limit restrict nothing. service_request_scope applies to every group, limiting or not, and the groups add up.',
    params: ClientParams,
    body: CreateBody,
    success: { status: 201, description: 'Contact group created.', schema: GroupEnvelope },
    notFound: 'Client not found, or outside the caller\'s client scope.',
    conflict: duplicate,
  });
  register({
    method: 'get',
    path: GROUP,
    summary: 'Get a contact group',
    description: 'Returns one contact group with its boards and the members the caller may see.',
    params: GroupParams,
    success: { status: 200, description: 'Contact group returned.', schema: GroupEnvelope },
    notFound: ofGroup,
  });
  register({
    method: 'put',
    path: GROUP,
    summary: 'Update a contact group',
    description: 'Updates a contact group. Members are managed through its members endpoints. While limits_portal_visibility is off, stored boards and scopes are kept unchanged and apply again once it is switched back on.',
    params: GroupParams,
    body: UpdateBody,
    success: { status: 200, description: 'Contact group updated.', schema: GroupEnvelope },
    notFound: ofGroup,
    conflict: duplicate,
  });
  register({
    method: 'delete',
    path: GROUP,
    summary: 'Delete a contact group',
    description: 'Deletes a contact group. A group with members, on tickets, named by a service request audience, or set as the client\'s default is refused with 409 and what the delete would touch unless force=true; then members leave the group, and the tickets and the audience drop it. Members of a deleted limiting group can see more in the client portal, except for service requests: they no longer see those the group shared.',
    params: GroupParams,
    query: DeleteQuery,
    success: { status: 204, description: 'Contact group deleted.', emptyBody: true },
    notFound: ofGroup,
    conflict: { description: 'The group is in use; repeat with force=true to delete it.', schema: UsageError },
  });
  register({
    method: 'get',
    path: `${GROUP}/members`,
    summary: 'List members of a contact group',
    description: 'Returns the members the caller may see, by name.',
    params: GroupParams,
    success: { status: 200, description: 'Members returned.', schema: MemberListEnvelope },
    notFound: ofGroup,
  });
  register({
    method: 'post',
    path: `${GROUP}/members`,
    summary: 'Add members to a contact group',
    description: 'Adds contacts of the client to the group and returns its members. Contacts stay in their other groups, and one that is already a member changes nothing.',
    params: GroupParams,
    body: AddMembersBody,
    success: { status: 200, description: 'Members after the change.', schema: MemberListEnvelope },
    notFound: ofGroup,
  });
  register({
    method: 'put',
    path: `${GROUP}/members`,
    summary: 'Replace members of a contact group',
    description: 'Makes contact_ids the members of the group and returns them; an empty array empties it. Members the caller may not see are kept.',
    params: GroupParams,
    body: ReplaceMembersBody,
    success: { status: 200, description: 'Members after the change.', schema: MemberListEnvelope },
    notFound: ofGroup,
  });
  register({
    method: 'delete',
    path: `${GROUP}/members/{contactId}`,
    summary: 'Remove a member from a contact group',
    description: 'Takes one contact out of the group; its other groups are untouched.',
    params: MemberParams,
    success: { status: 204, description: 'Member removed.', emptyBody: true },
    notFound: 'Client or contact group not found, or the contact is not a member the caller may see.',
  });
  register({
    method: 'get',
    path: '/api/v1/contacts/{id}/contact-groups',
    summary: 'List contact groups of a contact',
    description: 'Returns every group the contact is in, by name.',
    params: ContactParams,
    success: { status: 200, description: 'Contact groups returned.', schema: SummaryListEnvelope },
    notFound: 'Contact not found, or outside the caller\'s client scope.',
  });
  register({
    method: 'put',
    path: '/api/v1/contacts/{id}/contact-groups',
    summary: 'Replace contact groups of a contact',
    description: 'Makes group_ids the whole set of groups the contact is in and returns them; an empty array takes it out of all. Every group must belong to the contact\'s client.',
    params: ContactParams,
    body: ContactGroupsBody,
    success: { status: 200, description: 'Contact groups after the change.', schema: SummaryListEnvelope },
    notFound: 'Contact not found, or outside the caller\'s client scope.',
  });
}
