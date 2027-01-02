import type { ZodTypeAny } from 'zod';
import { externalLinkLookupQuerySchema, externalLinkRelationshipSchema, updateExternalLinkFieldsSchema } from '../../schemas/externalLink';
import {
  createProjectExternalLinkSchema,
  createProjectMaterialSchema,
  createProjectTaskExternalLinkSchema,
  createProjectTaskSchema,
  projectMaterialResponseSchema,
  projectTaskListQuerySchema,
  projectTaskStatusMappingResponseSchema,
  projectTaskResponseSchema,
  updateProjectTaskSchema,
} from '../../schemas/project';
import {
  createProjectTaskCommentSchema,
  projectTaskCommentReactionResponseSchema,
  projectTaskCommentResponseSchema,
  toggleProjectTaskCommentReactionSchema,
  updateProjectTaskCommentSchema,
} from '../../schemas/projectTaskComment';
import { ApiOpenApiRegistry, zOpenApi } from '../registry';

export function registerProjectRoutes(
  registry: ApiOpenApiRegistry,
  deps: { ErrorResponse: ZodTypeAny },
) {
  const tag = 'Projects';

  const ProjectIdParams = registry.registerSchema(
    'ProjectIdParams',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Project UUID.'),
    }),
  );

  const ProjectPhaseTaskParams = registry.registerSchema(
    'ProjectPhaseTaskParams',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Project UUID.'),
      phaseId: zOpenApi.string().guid().describe('Project phase UUID.'),
    }),
  );

  const ProjectTaskIdParams = registry.registerSchema(
    'ProjectTaskIdParams',
    zOpenApi.object({
      taskId: zOpenApi.string().guid().describe('Project task UUID.'),
    }),
  );

  const ProjectTaskListQuery = registry.registerSchema('ProjectTaskListQuery', projectTaskListQuerySchema);

  const ProjectTaskApiResponse = registry.registerSchema(
    'ProjectTaskApiResponse',
    projectTaskResponseSchema.omit({
      assigned_user_name: true,
      priority_name: true,
      status_name: true,
    }),
  );

  const ProjectTaskEnvelope = registry.registerSchema(
    'ProjectTaskEnvelope',
    zOpenApi.object({
      data: ProjectTaskApiResponse,
    }),
  );

  const ProjectTaskListEnvelope = registry.registerSchema(
    'ProjectTaskListEnvelope',
    zOpenApi.object({
      data: zOpenApi.array(ProjectTaskApiResponse),
    }),
  );

  const ProjectTaskStatusMappingApiResponse = registry.registerSchema(
    'ProjectTaskStatusMappingApiResponse',
    projectTaskStatusMappingResponseSchema,
  );

  const ProjectTaskStatusMappingListEnvelope = registry.registerSchema(
    'ProjectTaskStatusMappingListEnvelope',
    zOpenApi.object({
      data: zOpenApi.array(ProjectTaskStatusMappingApiResponse),
    }),
  );

  const ProjectTaskUpdateRequest = registry.registerSchema(
    'ProjectTaskUpdateRequest',
    updateProjectTaskSchema.describe(
      'Payload for updating a project task. To change task status, send project_status_mapping_id as a UUID. This endpoint does not accept project_id, phase_id, or human-readable status names.',
    ),
  );

  const ProjectTaskCreateRequest = registry.registerSchema(
    'ProjectTaskCreateRequest',
    createProjectTaskSchema.describe(
      'Payload for creating a project task within a phase. Provide project_status_mapping_id as a UUID from the project task status mappings endpoint. The phaseId path parameter selects which phase will receive the task. external_links creates links to records in other systems together with the task.',
    ),
  );

  const externalLinkConflict = {
    description: 'duplicate_external_link (that external record is already linked) or origin_exists (the project, task or comment already has an origin link).',
    schema: deps.ErrorResponse,
  };

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/projects/{id}/task-status-mappings',
    summary: 'List project task status mappings',
    description:
      'Returns the task status mappings configured for the specified project. Use this endpoint to translate a human-readable status label such as "In Progress" into a project_status_mapping_id UUID before updating a task.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProjectIdParams,
    },
    responses: {
      200: {
        description: 'Project task status mappings returned successfully.',
        schema: ProjectTaskStatusMappingListEnvelope,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Project not found.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'project',
      'x-chat-callable': true,
      'x-chat-display-name': 'List Project Task Status Mappings',
      'x-chat-rbac-resource': 'project',
      'x-chat-approval-required': false,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/projects/{id}/tasks',
    summary: 'List project tasks',
    description:
      'Returns all tasks for the specified project UUID. Use this endpoint to identify a task by task_name before fetching or updating it. external_system, external_id and external_realm keep only tasks linked to that external record.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProjectIdParams,
      query: ProjectTaskListQuery,
    },
    responses: {
      200: {
        description: 'Project tasks returned successfully.',
        schema: ProjectTaskListEnvelope,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Project not found.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'project',
      'x-chat-callable': true,
      'x-chat-display-name': 'List Project Tasks',
      'x-chat-rbac-resource': 'project',
      'x-chat-approval-required': false,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/projects/{id}/phases/{phaseId}/tasks',
    summary: 'Create project phase task',
    description:
      'Creates a new task in the specified project phase. Resolve phaseId from the project phases and project_status_mapping_id from the project task status mappings before calling this endpoint. Links in external_links are created in the same transaction: if one is refused, no task is created. Callers who may not see project links get 403 when they send any.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProjectPhaseTaskParams,
      body: {
        schema: ProjectTaskCreateRequest,
        description: 'Project task creation payload.',
      },
    },
    responses: {
      201: {
        description: 'Project task created successfully.',
        schema: ProjectTaskEnvelope,
      },
      400: {
        description: 'Validation error.',
        schema: deps.ErrorResponse,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Project or phase not found.',
        schema: deps.ErrorResponse,
      },
      409: externalLinkConflict,
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'project',
      'x-chat-callable': true,
      'x-chat-display-name': 'Create Project Phase Task',
      'x-chat-rbac-resource': 'project',
      'x-chat-approval-required': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/projects/{id}/phases/{phaseId}/tasks',
    summary: 'List project phase tasks',
    description:
      'Returns all tasks for the specified project phase. Both id and phaseId must be UUID path parameters. external_system, external_id and external_realm keep only tasks linked to that external record.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProjectPhaseTaskParams,
      query: ProjectTaskListQuery,
    },
    responses: {
      200: {
        description: 'Project phase tasks returned successfully.',
        schema: ProjectTaskListEnvelope,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Project phase not found.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'project',
      'x-chat-callable': true,
      'x-chat-display-name': 'List Project Phase Tasks',
      'x-chat-rbac-resource': 'project',
      'x-chat-approval-required': false,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/projects/tasks/{taskId}',
    summary: 'Get project task',
    description: 'Returns a single project task by its task UUID.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProjectTaskIdParams,
    },
    responses: {
      200: {
        description: 'Project task returned successfully.',
        schema: ProjectTaskEnvelope,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Project task not found.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'project',
      'x-chat-callable': true,
      'x-chat-display-name': 'Get Project Task',
      'x-chat-rbac-resource': 'project',
      'x-chat-approval-required': false,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/projects/tasks/{taskId}',
    summary: 'Update project task',
    description:
      'Updates a project task by task UUID. Use project_status_mapping_id when changing task status, and only send fields defined in the request schema.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProjectTaskIdParams,
      body: {
        schema: ProjectTaskUpdateRequest,
        description: 'Project task update payload.',
      },
    },
    responses: {
      200: {
        description: 'Project task updated successfully.',
        schema: ProjectTaskEnvelope,
      },
      400: {
        description: 'Validation error.',
        schema: deps.ErrorResponse,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks the required permission.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Project task not found.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'project',
      'x-chat-callable': true,
      'x-chat-display-name': 'Update Project Task',
      'x-chat-rbac-resource': 'project',
      'x-chat-approval-required': true,
    },
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/projects/tasks/{taskId}',
    summary: 'Delete project task',
    description:
      'Permanently deletes a project task by task UUID. The controller resolves the task\'s parent project through project_tasks.phase_id and project_phases.project_id, checks project:delete permission, and verifies row-level read access to that project before deleting the task. The task\'s comments, checklist items, resources, dependencies, ticket links and tags are deleted with it. A task with logged time entries is not deleted: the request fails with 409. Returns 204 No Content on success.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: {
      params: ProjectTaskIdParams,
    },
    responses: {
      204: {
        description: 'Project task deleted successfully.',
        emptyBody: true,
      },
      401: {
        description: 'Authentication failed.',
        schema: deps.ErrorResponse,
      },
      403: {
        description: 'Authenticated user lacks project delete permission or row-level access to the parent project.',
        schema: deps.ErrorResponse,
      },
      404: {
        description: 'Project task not found, or its parent project could not be resolved.',
        schema: deps.ErrorResponse,
      },
      409: {
        description: 'Time entries are logged on the task, so it cannot be deleted. Nothing was changed.',
        schema: deps.ErrorResponse,
      },
    },
    extensions: {
      'x-tenant-header-required': true,
      'x-rbac-resource': 'project',
      'x-chat-callable': true,
      'x-chat-display-name': 'Delete Project Task',
      'x-chat-rbac-resource': 'project',
      'x-chat-approval-required': true,
    },
    edition: 'both',
  });

  // ---------------------------------------------------------------------------
  // Project materials (shared inventory cores; same behaviour as the MSP UI and ticket materials).
  // ---------------------------------------------------------------------------
  const ProjectMaterialParams = registry.registerSchema(
    'ProjectMaterialParams',
    zOpenApi.object({
      id: zOpenApi.string().guid().describe('Project UUID.'),
      materialId: zOpenApi.string().guid().describe('Project material UUID.'),
    }),
  );
  const ProjectMaterialResource = registry.registerSchema('ProjectMaterialResource', projectMaterialResponseSchema);
  const ProjectMaterialEnvelope = registry.registerSchema(
    'ProjectMaterialEnvelope',
    zOpenApi.object({ data: ProjectMaterialResource }),
  );
  const ProjectMaterialListEnvelope = registry.registerSchema(
    'ProjectMaterialListEnvelope',
    zOpenApi.object({ data: zOpenApi.array(ProjectMaterialResource) }),
  );
  const ProjectMaterialCreateBody = registry.registerSchema(
    'ProjectMaterialCreateBody',
    createProjectMaterialSchema.describe(
      'Material to add to a project. client_id is taken from the project and is rejected if sent; allow_reserved_override is not accepted. rate is integer minor units. unit_id is required for serialized stock-tracked products.',
    ),
  );
  const materialExtensions = (rbacAction: 'read' | 'update', approvalRequired: boolean, displayName: string) => ({
    'x-tenant-header-required': true,
    'x-rbac-resource': 'project',
    'x-rbac-action': rbacAction,
    'x-chat-callable': true,
    'x-chat-display-name': displayName,
    'x-chat-rbac-resource': 'project',
    'x-chat-approval-required': approvalRequired,
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/projects/{id}/materials',
    summary: 'List project materials',
    description:
      'Returns the materials (products) recorded against a project, newest first, with product name and SKU. Requires project:read and read access to the project.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectIdParams },
    responses: {
      200: { description: 'Project materials returned successfully.', schema: ProjectMaterialListEnvelope },
      400: { description: 'Invalid project identifier.', schema: deps.ErrorResponse },
      401: { description: 'Authentication failed.', schema: deps.ErrorResponse },
      403: { description: 'Authenticated user lacks project read permission.', schema: deps.ErrorResponse },
      404: { description: 'Project not found.', schema: deps.ErrorResponse },
    },
    extensions: materialExtensions('read', false, 'List Project Materials'),
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/projects/{id}/materials',
    summary: 'Add a project material',
    description:
      'Adds a product to a project with quantity, rate and currency. A stock-tracked product consumes stock and a serialized product delivers the picked unit_id. Insufficient stock, or stock reserved or held for a sales order, is refused with 400 on quantity and nothing is written. Requires project:update. Returns the created material.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectIdParams, body: { schema: ProjectMaterialCreateBody } },
    responses: {
      201: { description: 'Material added.', schema: ProjectMaterialEnvelope },
      400: { description: 'Invalid body (field path reported), insufficient or reserved stock (path: quantity).', schema: deps.ErrorResponse },
      401: { description: 'Authentication failed.', schema: deps.ErrorResponse },
      403: { description: 'Authenticated user lacks project update permission.', schema: deps.ErrorResponse },
      404: { description: 'Project not found.', schema: deps.ErrorResponse },
    },
    extensions: materialExtensions('update', true, 'Add Project Material'),
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/projects/{id}/materials/{materialId}',
    summary: 'Delete a project material',
    description:
      'Deletes an unbilled material from the project and restores the stock it consumed. Returns 404 if the material does not belong to the project, and 409 if it has been billed. Requires project:update.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectMaterialParams },
    responses: {
      204: { description: 'Material deleted and stock restored.', emptyBody: true },
      400: { description: 'Invalid identifier.', schema: deps.ErrorResponse },
      401: { description: 'Authentication failed.', schema: deps.ErrorResponse },
      403: { description: 'Authenticated user lacks project update permission.', schema: deps.ErrorResponse },
      404: { description: 'Project not found, or the material does not belong to it.', schema: deps.ErrorResponse },
      409: { description: 'The material has been billed and cannot be deleted.', schema: deps.ErrorResponse },
    },
    extensions: materialExtensions('update', true, 'Delete Project Material'),
    edition: 'both',
  });

  // ---------------------------------------------------------------------------
  // Task comments and reactions (shared service with the web task thread).
  // ---------------------------------------------------------------------------
  const ProjectTaskCommentParams = registry.registerSchema(
    'ProjectTaskCommentParams',
    zOpenApi.object({
      taskId: zOpenApi.string().guid().describe('Project task UUID.'),
      commentId: zOpenApi.string().guid().describe('Task comment UUID.'),
    }),
  );
  const ProjectTaskCommentResource = registry.registerSchema('ProjectTaskCommentResource', projectTaskCommentResponseSchema);
  const ProjectTaskCommentEnvelope = registry.registerSchema(
    'ProjectTaskCommentEnvelope',
    zOpenApi.object({ data: ProjectTaskCommentResource }),
  );
  const ProjectTaskCommentListEnvelope = registry.registerSchema(
    'ProjectTaskCommentListEnvelope',
    zOpenApi.object({ data: zOpenApi.array(ProjectTaskCommentResource) }),
  );
  const ProjectTaskCommentBody = registry.registerSchema('ProjectTaskCommentBody', createProjectTaskCommentSchema);
  const ProjectTaskCommentUpdateBody = registry.registerSchema('ProjectTaskCommentUpdateBody', updateProjectTaskCommentSchema);
  const ProjectTaskCommentReactionBody = registry.registerSchema('ProjectTaskCommentReactionBody', toggleProjectTaskCommentReactionSchema);
  const ProjectTaskCommentReactionEnvelope = registry.registerSchema(
    'ProjectTaskCommentReactionEnvelope',
    zOpenApi.object({ data: projectTaskCommentReactionResponseSchema }),
  );
  const commentErrors = (extra: Record<number, string> = {}) => ({
    400: { description: 'Invalid identifiers or request payload.', schema: deps.ErrorResponse },
    401: { description: 'Authentication failed.', schema: deps.ErrorResponse },
    403: { description: 'Caller lacks project_task:read, is not an internal user, or is editing someone else\'s comment.', schema: deps.ErrorResponse },
    404: { description: 'Task not found, or the comment is not on this task.', schema: deps.ErrorResponse },
    ...Object.fromEntries(Object.entries(extra).map(([code, description]) => [Number(code), { description, schema: deps.ErrorResponse }])),
  });
  const commentExtensions = {
    'x-tenant-header-required': true,
    'x-rbac-resource': 'project_task',
    'x-rbac-action': 'read',
  };

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/projects/tasks/{taskId}/comments',
    summary: 'List project task comments',
    description:
      'Returns every comment on the task oldest first, soft-deleted rows included (note "[deleted]", deleted_at set) so reply threads stay well-formed, each with its aggregated emoji reactions. Task comments are always internal. Requires project_task:read.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectTaskIdParams },
    responses: {
      200: { description: 'Task comments returned.', schema: ProjectTaskCommentListEnvelope },
      ...commentErrors(),
    },
    extensions: commentExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/projects/tasks/{taskId}/comments',
    summary: 'Add a project task comment',
    description:
      'Adds a comment, or a reply when parent_comment_id is given (the parent must be a live comment on the same task). note is BlockNote JSON, exactly what the web composer stores; markdown is derived server-side. Publishes the same TASK_COMMENT_ADDED event as the web, so assignee and @mention notifications fire. Only internal users may comment.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectTaskIdParams, body: { schema: ProjectTaskCommentBody } },
    responses: {
      201: { description: 'Comment created.', schema: ProjectTaskCommentEnvelope },
      ...commentErrors(),
    },
    extensions: commentExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'put',
    path: '/api/v1/projects/tasks/{taskId}/comments/{commentId}',
    summary: 'Edit a project task comment',
    description: 'Replaces the comment note (BlockNote JSON) and stamps edited_at. Newly mentioned users are notified. Internal users may edit any comment; others only their own.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectTaskCommentParams, body: { schema: ProjectTaskCommentUpdateBody } },
    responses: {
      200: { description: 'Comment updated.', schema: ProjectTaskCommentEnvelope },
      ...commentErrors(),
    },
    extensions: commentExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'delete',
    path: '/api/v1/projects/tasks/{taskId}/comments/{commentId}',
    summary: 'Delete a project task comment',
    description: 'Removes the comment. One that still has replies is soft-deleted (note becomes "[deleted]") so the thread keeps its shape; a leaf comment is removed outright.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectTaskCommentParams },
    responses: {
      204: { description: 'Comment deleted.', emptyBody: true },
      ...commentErrors(),
    },
    extensions: commentExtensions,
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/projects/tasks/{taskId}/comments/{commentId}/reactions',
    summary: 'Toggle a reaction on a project task comment',
    description: 'Adds the emoji reaction for the caller, or removes it when already present. Returns the comment\'s reactions after the change.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectTaskCommentParams, body: { schema: ProjectTaskCommentReactionBody } },
    responses: {
      200: { description: 'Reaction toggled.', schema: ProjectTaskCommentReactionEnvelope },
      ...commentErrors(),
    },
    extensions: commentExtensions,
    edition: 'both',
  });

  // ---------------------------------------------------------------------------
  // Task documents (file attachments).
  // ---------------------------------------------------------------------------
  const ProjectTaskDocumentParams = registry.registerSchema(
    'ProjectTaskDocumentParams',
    zOpenApi.object({
      taskId: zOpenApi.string().guid().describe('Project task UUID.'),
      documentId: zOpenApi.string().guid().describe('Document UUID.'),
    }),
  );
  const ProjectTaskDocumentResource = registry.registerSchema(
    'ProjectTaskDocumentResource',
    zOpenApi.object({
      document_id: zOpenApi.string().guid(),
      document_name: zOpenApi.string(),
      type_name: zOpenApi.string().nullable().optional(),
      type_icon: zOpenApi.string().nullable().optional(),
      mime_type: zOpenApi.string().nullable().optional(),
      file_size: zOpenApi.union([zOpenApi.number(), zOpenApi.string()]).nullable().optional(),
      file_id: zOpenApi.string().guid().nullable().optional(),
      created_by_full_name: zOpenApi.string().nullable().optional(),
      updated_at: zOpenApi.string().nullable().optional(),
    }),
  );
  const documentErrors = (notFound: string) => ({
    400: { description: 'Invalid identifiers or request payload.', schema: deps.ErrorResponse },
    401: { description: 'Authentication failed.', schema: deps.ErrorResponse },
    403: { description: 'Caller lacks the required project or document permission.', schema: deps.ErrorResponse },
    404: { description: notFound, schema: deps.ErrorResponse },
  });
  const documentExtensions = (action: 'read' | 'update') => ({
    'x-tenant-header-required': true,
    'x-rbac-resource': 'project',
    'x-rbac-action': action,
  });

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/projects/tasks/{taskId}/documents',
    summary: 'List project task documents',
    description: 'Returns the files attached to a task, newest first, including images pasted into its description. Requires project:read and document:read.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectTaskIdParams },
    responses: {
      200: {
        description: 'Task documents returned.',
        schema: registry.registerSchema('ProjectTaskDocumentListEnvelope', zOpenApi.object({ data: zOpenApi.array(ProjectTaskDocumentResource) })),
      },
      ...documentErrors('Task not found.'),
    },
    extensions: documentExtensions('read'),
    edition: 'both',
  });

  registry.registerRoute({
    method: 'post',
    path: '/api/v1/projects/tasks/{taskId}/documents',
    summary: 'Upload a project task document',
    description: 'Attaches a file to a task. Send multipart/form-data with a `file` field. The document is internal only. Requires project:update and document:create. Multipart only: MCP and JSON clients should use `POST /api/v1/documents` (or the `attach_file` MCP tool) instead.',
    tags: [tag],
    security: [{ ApiKeyAuth: [] }],
    request: { params: ProjectTaskIdParams },
    responses: {
      201: {
        description: 'Document uploaded.',
        schema: registry.registerSchema('ProjectTaskDocumentEnvelope', zOpenApi.object({ data: ProjectTaskDocumentResource })),
      },
      ...documentErrors('Task not found.'),
      413: { description: 'File exceeds the upload size limit.', schema: deps.ErrorResponse },
    },
    extensions: { ...documentExtensions('update'), 'x-request-content-type': 'multipart/form-data' },
    edition: 'both',
  });

  for (const file of [
    { suffix: '', summary: 'Download a project task document', description: 'Downloads a file attached to a task as binary data.', type: 'application/octet-stream' },
    { suffix: '/thumbnail', summary: 'Get a project task document thumbnail', description: 'Serves the cached 200x200 thumbnail of an image, PDF or video document. Returns 404 for types that have none.', type: 'image/jpeg' },
    { suffix: '/preview', summary: 'Get a project task document preview', description: 'Serves the cached 800x600 preview of an image, PDF or video document. Returns 404 for types that have none.', type: 'image/jpeg' },
  ]) {
    registry.registerRoute({
      method: 'get',
      path: `/api/v1/projects/tasks/{taskId}/documents/{documentId}${file.suffix}`,
      summary: file.summary,
      description: `${file.description} Requires project:read and document:read.`,
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: { params: ProjectTaskDocumentParams },
      responses: {
        200: { description: 'Binary file content.', contentType: file.type, schema: zOpenApi.string() },
        ...documentErrors('Task not found, or the document is not on this task.'),
      },
      extensions: documentExtensions('read'),
      edition: 'both',
    });
  }

  // ---------------------------------------------------------------------------
  // External links of projects and tasks.
  // ---------------------------------------------------------------------------
  const ProjectExternalLinkResource = registry.registerSchema(
    'ProjectExternalLinkResource',
    zOpenApi.object({
      link_id: zOpenApi.string().guid(),
      entity_type: zOpenApi.enum(['project', 'project_task', 'project_task_comment']),
      entity_id: zOpenApi.string().guid().describe('The project, task or task comment the link is on.'),
      project_id: zOpenApi.string().guid(),
      task_id: zOpenApi.string().guid().nullable(),
      system: zOpenApi.string(),
      external_id: zOpenApi.string(),
      external_parent_id: zOpenApi.string().nullable(),
      realm: zOpenApi.string().nullable(),
      url: zOpenApi.string().nullable().describe('Stored address; display.href is the one to open.'),
      title: zOpenApi.string().nullable(),
      relationship: externalLinkRelationshipSchema,
      actor: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).nullable(),
      external_status: zOpenApi.string().nullable(),
      external_updated_at: zOpenApi.string().nullable(),
      last_synced_at: zOpenApi.string().nullable(),
      metadata: zOpenApi.record(zOpenApi.string(), zOpenApi.unknown()).nullable(),
      created_at: zOpenApi.string().nullable(),
      updated_at: zOpenApi.string().nullable(),
      display: zOpenApi.object({
        label: zOpenApi.string(),
        icon: zOpenApi.string(),
        href: zOpenApi.string().nullable(),
        realmLabel: zOpenApi.string().nullable(),
      }),
    }),
  );
  const ProjectExternalLinkEnvelope = registry.registerSchema(
    'ProjectExternalLinkEnvelope',
    zOpenApi.object({ data: ProjectExternalLinkResource }),
  );
  const ProjectExternalLinkListEnvelope = registry.registerSchema(
    'ProjectExternalLinkListEnvelope',
    zOpenApi.object({ data: zOpenApi.array(ProjectExternalLinkResource) }),
  );
  const ProjectExternalLinkDeletedEnvelope = registry.registerSchema(
    'ProjectExternalLinkDeletedEnvelope',
    zOpenApi.object({ data: zOpenApi.object({ link_id: zOpenApi.string().guid() }) }),
  );
  const ProjectExternalLinkUpdateBody = registry.registerSchema('ProjectExternalLinkUpdateBody', updateExternalLinkFieldsSchema);
  const ProjectExternalLinkLookupQuery = registry.registerSchema('ProjectExternalLinkLookupQuery', externalLinkLookupQuerySchema);
  const linkErrors = (notFound: string) => ({
    400: { description: 'Invalid identifiers or request payload.', schema: deps.ErrorResponse },
    401: { description: 'Authentication failed.', schema: deps.ErrorResponse },
    403: { description: 'Caller is a client user, lacks the required project permission, or may not see project links.', schema: deps.ErrorResponse },
    404: { description: notFound, schema: deps.ErrorResponse },
  });
  const linkExtensions = (action: 'read' | 'update', displayName: string) => ({
    'x-tenant-header-required': true,
    'x-rbac-resource': 'project',
    'x-rbac-action': action,
    'x-chat-callable': true,
    'x-chat-display-name': displayName,
    'x-chat-rbac-resource': 'project',
    'x-chat-approval-required': action === 'update',
  });

  for (const owner of [
    {
      name: 'project', title: 'Project', path: '/api/v1/projects/{id}/external-links', lookup: '/api/v1/projects/by-external-link',
      params: ProjectIdParams,
      linkParams: registry.registerSchema('ProjectExternalLinkParams', zOpenApi.object({
        id: zOpenApi.string().guid().describe('Project UUID.'),
        linkId: zOpenApi.string().guid().describe('External link UUID.'),
      })),
      createBody: registry.registerSchema('ProjectExternalLinkCreateBody', createProjectExternalLinkSchema),
      match: registry.registerSchema('ProjectExternalLinkMatchEnvelope', zOpenApi.object({
        data: zOpenApi.object({ project_id: zOpenApi.string().guid(), link: ProjectExternalLinkResource }),
      })),
      listNote: 'Links on its tasks are listed per task.',
      createNote: '',
    },
    {
      name: 'project task', title: 'Project Task', path: '/api/v1/projects/tasks/{taskId}/external-links', lookup: '/api/v1/projects/tasks/by-external-link',
      params: ProjectTaskIdParams,
      linkParams: registry.registerSchema('ProjectTaskExternalLinkParams', zOpenApi.object({
        taskId: zOpenApi.string().guid().describe('Project task UUID.'),
        linkId: zOpenApi.string().guid().describe('External link UUID.'),
      })),
      createBody: registry.registerSchema('ProjectTaskExternalLinkCreateBody', createProjectTaskExternalLinkSchema),
      match: registry.registerSchema('ProjectTaskExternalLinkMatchEnvelope', zOpenApi.object({
        data: zOpenApi.object({ project_id: zOpenApi.string().guid(), task_id: zOpenApi.string().guid(), link: ProjectExternalLinkResource }),
      })),
      listNote: 'Links on the task\'s comments are included when the caller may read the comment.',
      createNote: ' To link one of the task\'s comments, send entity_type project_task_comment with comment_id.',
    },
  ]) {
    registry.registerRoute({
      method: 'get',
      path: owner.path,
      summary: `List ${owner.name} external links`,
      description: `Returns the links from the ${owner.name} to records in other systems, each with a display label, icon and address to open. ${owner.listNote} The list is empty when the caller's read policy hides project links. Requires project:read.`,
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: { params: owner.params },
      responses: {
        200: { description: 'External links returned.', schema: ProjectExternalLinkListEnvelope },
        ...linkErrors(`${owner.title} not found.`),
      },
      extensions: linkExtensions('read', `List ${owner.title} External Links`),
      edition: 'both',
    });

    registry.registerRoute({
      method: 'post',
      path: owner.path,
      summary: `Add a ${owner.name} external link`,
      description: `Links the ${owner.name} to a record in another system. A record is identified by system, realm (the site) and external_id together. As origin or mirror it can be linked to one ${owner.name} only; a reference may cite it from many, once each. A ${owner.name} has at most one origin link.${owner.createNote} Requires project:update.`,
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: { params: owner.params, body: { schema: owner.createBody } },
      responses: {
        201: { description: 'External link created.', schema: ProjectExternalLinkEnvelope },
        ...linkErrors(`${owner.title} not found.`),
        409: externalLinkConflict,
      },
      extensions: linkExtensions('update', `Add ${owner.title} External Link`),
      edition: 'both',
    });

    registry.registerRoute({
      method: 'patch',
      path: `${owner.path}/{linkId}`,
      summary: `Update a ${owner.name} external link`,
      description: 'Changes relationship, url, title, actor, external_status, external_updated_at, last_synced_at or metadata. The system, realm and external_id of a link are fixed. Requires project:update.',
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: { params: owner.linkParams, body: { schema: ProjectExternalLinkUpdateBody } },
      responses: {
        200: { description: 'External link updated.', schema: ProjectExternalLinkEnvelope },
        ...linkErrors(`${owner.title} not found, or the link is not on it.`),
        409: externalLinkConflict,
      },
      extensions: linkExtensions('update', `Update ${owner.title} External Link`),
      edition: 'both',
    });

    registry.registerRoute({
      method: 'delete',
      path: `${owner.path}/{linkId}`,
      summary: `Remove a ${owner.name} external link`,
      description: 'Removes the link. The record in the other system is not changed. Requires project:update.',
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: { params: owner.linkParams },
      responses: {
        200: { description: 'External link removed.', schema: ProjectExternalLinkDeletedEnvelope },
        ...linkErrors(`${owner.title} not found, or the link is not on it.`),
      },
      extensions: linkExtensions('update', `Remove ${owner.title} External Link`),
      edition: 'both',
    });

    registry.registerRoute({
      method: 'get',
      path: owner.lookup,
      summary: `Find a ${owner.name} by external link`,
      description: `Returns the ${owner.name} linked to an external record, with the link. The same id can exist on several sites: pass realm to choose one. Requires project:read.`,
      tags: [tag],
      security: [{ ApiKeyAuth: [] }],
      request: { query: ProjectExternalLinkLookupQuery },
      responses: {
        200: { description: `Matching ${owner.name} and link.`, schema: owner.match },
        ...linkErrors(`No ${owner.name} the caller may see carries the record.`),
        409: { description: 'ambiguous_external_link: the record exists on more than one site; pass realm.', schema: deps.ErrorResponse },
      },
      extensions: linkExtensions('read', `Find ${owner.title} By External Link`),
      edition: 'both',
    });
  }
}
