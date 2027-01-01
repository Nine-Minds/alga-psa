import { ApiOpenApiRegistry, type RouteDecorator, zOpenApi } from '../registry';
import type { ApiResponseSpec } from '../types';

const BACKGROUND_EXPORTS = new Set(
  ['contacts', 'projects', 'time-entries', 'time-sheets', 'assets', 'invoices'].map((collection) => `/api/v1/${collection}/export`),
);

const RestExport = zOpenApi.object({
  data: zOpenApi.object({
    export_id: zOpenApi.string().guid(),
    status: zOpenApi.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'expired']),
    rows: zOpenApi.number().int().nonnegative().describe('Records written so far.'),
    status_url: zOpenApi.string().describe('Relative address of this resource.'),
    download_url: zOpenApi.string().describe('Relative address of the file. Answers 409 until status is completed.'),
    expires_at: zOpenApi.string().datetime().optional().describe('When the file stops being available. Present once the export is completed.'),
    failure_code: zOpenApi.string().optional().describe('Present when status is failed.'),
  }),
}).openapi('RestExport');

const ApiError = zOpenApi.object({
  error: zOpenApi.object({ code: zOpenApi.string(), message: zOpenApi.string(), details: zOpenApi.unknown().optional() }),
}).openapi('RestExportError');

const backgroundExportResponses: Record<number, ApiResponseSpec> = {
  202: {
    description: 'The export did not finish within 20 seconds, or the caller asked not to wait. Poll status_url (also in the Location header), then fetch download_url, with the credentials that started the export: the same API key, or the same MCP connection or AI chat user. A caller that acted as another user has to act as that user again.',
    schema: RestExport,
  },
  409: { description: 'The caller already has an export of this collection under way. error.details carries reason and, when known, export_id.', schema: ApiError },
  413: { description: 'There are too many records for one export. Narrow the filters.', schema: ApiError },
};

/** What the collection exports share: each runs in the background and answers with its file when that is ready in time. */
export const describeBackgroundExports: RouteDecorator = (route) => {
  if (route.method !== 'get' || !BACKGROUND_EXPORTS.has(route.path)) return route;
  const query = route.request?.query;
  if (!(query instanceof zOpenApi.ZodObject)) throw new Error(`${route.path} has no query to extend`);
  return {
    ...route,
    description: `${route.description} The export runs in the background: the request waits up to 20 seconds for the file and otherwise answers 202. Send async=true or "Prefer: respond-async" to get the 202 at once.`,
    request: {
      ...route.request,
      query: query.extend({ async: zOpenApi.enum(['true', 'false']).optional().describe('true answers 202 at once instead of waiting for the file.') }),
    },
    responses: { ...route.responses, ...backgroundExportResponses },
  };
};

export function registerExportRoutes(registry: ApiOpenApiRegistry) {
  const common = {
    path: '/api/v1/exports/{exportId}',
    tags: ['Exports'],
    security: [{ ApiKeyAuth: [] }],
    request: { params: zOpenApi.object({ exportId: zOpenApi.string().guid().describe('export_id from the 202 answer of a collection export.') }) },
    extensions: { 'x-tenant-scoped': true },
    edition: 'both' as const,
  };
  const refusals = {
    401: { description: 'API key missing/invalid or key user not found.', schema: ApiError },
    403: { description: 'The caller may no longer read the exported records.', schema: ApiError },
    404: { description: 'No such export for these credentials.', schema: ApiError },
  };

  registry.registerRoute({
    ...common,
    method: 'get',
    summary: 'Get an export',
    description: 'How far a background export of a collection has come. Only the credentials that started the export can read it: the same API key, or the same MCP connection or AI chat user, acting as the same user.',
    responses: { 200: { description: 'The export.', schema: RestExport }, ...refusals },
  });

  registry.registerRoute({
    ...common,
    method: 'delete',
    summary: 'Cancel an export',
    description: 'Stops an export that is queued or running. One that has already ended is returned as it is.',
    responses: {
      200: { description: 'The cancelled export.', schema: RestExport },
      ...refusals,
    },
  });

  registry.registerRoute({
    ...common,
    path: '/api/v1/exports/{exportId}/download',
    method: 'get',
    summary: 'Download an export',
    description: 'The finished file as an attachment. JSON exports have the same body as the collection export answers with.',
    responses: {
      200: { description: 'The file: text/csv or application/json, by the format of the export.', contentType: 'text/csv', schema: zOpenApi.string() },
      ...refusals,
      409: { description: 'The export is not completed.', schema: ApiError },
      410: { description: 'The file is no longer available.', schema: ApiError },
    },
  });
}
