/* @vitest-environment node */

/**
 * Linking a ticket to a project task was UI-only until alga-2026-0002896. This guards the published
 * OpenAPI specs and both generated MCP registries for the three writes, and the inline `project_task`
 * field on ticket create. Each write changes where the ticket's uninvoiced time bills, so all three
 * are approval-gated for chat.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { chatApiRegistry as ceMcpRegistry } from '../../../lib/mcp/registry.generated';
import { chatApiRegistry as eeMcpRegistry } from '../../../../../ee/server/src/chat/registry/apiRegistry.generated';
import { createTicketProjectLinkSchema, updateProjectTicketLinkSchema } from '../../../lib/api/schemas/project';

const repoRoot = path.resolve(__dirname, '../../../../..');
const COLLECTION = '/api/v1/tickets/{id}/project-links';
const ITEM = `${COLLECTION}/{linkId}`;

/** [method, path, approvalRequired] — every write needs approval. */
const WRITES = [
  ['post', COLLECTION, true],
  ['patch', ITEM, true],
  ['delete', ITEM, true],
] as const;

const OPERATIONS = [['get', COLLECTION, false], ...WRITES] as const;

function resolveRef(spec: any, schema: any): any {
  if (!schema?.$ref) return schema;
  return schema.$ref.replace(/^#\//, '').split('/').reduce((value: any, key: string) => value?.[key], spec);
}

function readSpec(edition: 'ce' | 'ee'): any {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, `sdk/docs/openapi/alga-openapi.${edition}.json`), 'utf8'));
}

describe('ticket project links in the generated API and MCP artifacts', () => {
  it.each(['ce', 'ee'] as const)('publishes every operation in the %s OpenAPI spec with its RBAC extensions', (edition) => {
    const spec = readSpec(edition);
    for (const [method, operationPath, approval] of OPERATIONS) {
      const operation = spec.paths?.[operationPath]?.[method];
      const label = `${method.toUpperCase()} ${operationPath}`;
      expect(operation, label).toBeTruthy();
      expect(operation.description, label).toBeTruthy();
      expect(operation.extensions?.['x-tenant-scoped'], label).toBe(true);
      expect(Boolean(operation.extensions?.['x-chat-approval-required']), label).toBe(approval);
    }
    // A link is a project-side record: project:update decides the write, and the
    // ticket named in the path must still be readable.
    for (const [method, operationPath] of WRITES) {
      const extensions = spec.paths[operationPath][method].extensions;
      const label = `${method.toUpperCase()} ${operationPath}`;
      expect(extensions['x-rbac-resource'], label).toBe('project');
      expect(extensions['x-rbac-action'], label).toBe('update');
      expect(extensions['x-rbac-additional-required'], label).toBe('ticket:read');
    }
  });

  it.each(['ce', 'ee'] as const)('documents the write bodies in the %s spec with described fields', (edition) => {
    const spec = readSpec(edition);
    const create = resolveRef(spec, spec.paths[COLLECTION].post.requestBody.content['application/json'].schema);
    const update = resolveRef(spec, spec.paths[ITEM].patch.requestBody.content['application/json'].schema);

    // The documented create body is the validated one.
    expect(Object.keys(create.properties).sort()).toEqual(Object.keys(createTicketProjectLinkSchema.shape).sort());
    expect(create.properties.task_id.description).toBeTruthy();
    expect(create.properties.phase_id.description).toBeTruthy();
    expect(create.properties.bill_under_project.description).toBeTruthy();
    // task_id is required: a link with a null task is invisible to both of the
    // product's readers while the billing resolver still counts it, so the
    // published body must not offer one.
    expect(create.required).toEqual(['task_id']);

    expect(Object.keys(update.properties)).toEqual(Object.keys(updateProjectTicketLinkSchema.shape));
    expect(update.required).toEqual(['bill_under_project']);
    expect(update.properties.bill_under_project.description).toBeTruthy();
  });

  it.each([
    ['ce', ceMcpRegistry],
    ['ee', eeMcpRegistry],
  ] as const)('reaches MCP through the %s registry with the approval map', (_edition, registry) => {
    const entries = registry.filter((entry) => entry.path === COLLECTION || entry.path === ITEM);

    expect(entries.map((entry) => `${entry.method} ${entry.path}`).sort())
      .toEqual(OPERATIONS.map(([method, operationPath]) => `${method} ${operationPath}`).sort());
    expect(entries.every((entry) => entry.rbacResource === 'project')).toBe(true);
    expect(entries.every((entry) => Boolean(entry.description))).toBe(true);

    const approvals = Object.fromEntries(entries.map((entry) => [`${entry.method} ${entry.path}`, entry.approvalRequired]));
    for (const [method, operationPath, approval] of OPERATIONS) {
      expect(approvals[`${method} ${operationPath}`], `${method} ${operationPath}`).toBe(approval);
    }
  });

  it.each([
    ['ce', ceMcpRegistry],
    ['ee', eeMcpRegistry],
  ] as const)('offers project_task on %s ticket create as the atomic alternative', (_edition, registry) => {
    const create = registry.find((entry) => entry.method === 'post' && entry.path === '/api/v1/tickets');
    const projectTask = (create?.requestBodySchema as any)?.properties?.project_task;

    expect(projectTask).toBeTruthy();
    expect(projectTask.required).toEqual(['task_id']);
    expect(Object.keys(projectTask.properties).sort()).toEqual(['bill_under_project', 'task_id']);
    expect(projectTask.description).toContain('POST /api/v1/tickets/{id}/project-links');
    expect(create?.description).toContain('project_task');
  });

  it('is discoverable by an agent', () => {
    const find = (method: string, p: string) => ceMcpRegistry.find((entry) => entry.method === method && entry.path === p);

    // The billing consequence is the thing an agent must not learn by accident.
    expect(find('post', COLLECTION)?.description).toContain('bill_under_project');
    expect(find('post', COLLECTION)?.description).toContain('409');
    expect(find('post', COLLECTION)?.description.toLowerCase()).toContain('task_id');
    expect(find('delete', ITEM)?.description.toLowerCase()).toContain('invoiced');
    expect(find('patch', ITEM)?.description).toContain('bill_under_project');
    expect(find('get', COLLECTION)?.description).toContain('link_id');
  });

  it('tells an agent that the requested flag is not the effective one', () => {
    // bill_under_project is the request; the resolver also requires the project's
    // client to match the ticket's and refuses a ticket linked into two projects.
    // Every surface that reports billing has to point at bills_as_project_time,
    // or an approval-gated agent will confidently describe billing that never happens.
    for (const registry of [ceMcpRegistry, eeMcpRegistry]) {
      const find = (method: string, p: string) => registry.find((entry) => entry.method === method && entry.path === p);
      for (const [method, operationPath] of [['get', COLLECTION], ['post', COLLECTION], ['patch', ITEM]] as const) {
        const description = find(method, operationPath)?.description ?? '';
        expect(description, `${method} ${operationPath}`).toContain('bills_as_project_time');
      }
      expect(find('post', COLLECTION)?.description).toContain("ticket's own client");
      expect(find('delete', ITEM)?.description).toContain('bills_as_project_time');
    }

    for (const edition of ['ce', 'ee'] as const) {
      const spec = readSpec(edition);
      expect(spec.paths[COLLECTION].get.description, edition).toContain('bills_as_project_time');
      expect(spec.paths[COLLECTION].post.description, edition).toContain('bills_as_project_time');
      expect(spec.paths[ITEM].patch.description, edition).toContain('bills_as_project_time');
    }
  });
});
