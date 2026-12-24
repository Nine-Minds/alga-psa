/* @vitest-environment node */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chatApiRegistry as ceRegistry } from '../../../lib/mcp/registry.generated';
import { chatApiRegistry as eeRegistry } from '../../../../../ee/server/src/chat/registry/apiRegistry.generated';

const repoRoot = path.resolve(__dirname, '../../../../..');
const operations = [
  ['post', '/api/v1/tickets'],
  ['put', '/api/v1/tickets/{id}'],
] as const;

function expectTeamContract(body: any, description: string, method: string) {
  const team = body.properties.assigned_team_id;
  expect(team).toMatchObject({ format: 'uuid' });
  expect(team.type === 'string' ? team.nullable : team.type).toEqual(
    team.type === 'string' ? true : expect.arrayContaining(['string', 'null']),
  );
  expect(body.required ?? []).not.toContain('assigned_team_id');
  for (const text of [description, team.description]) {
    expect(text).toMatch(/lead/i);
    expect(text).toMatch(/preserv/i);
    expect(text).toMatch(/active.*members.*additional agents/i);
    expect(text).toMatch(/without a lead.*400/i);
    if (method === 'put') {
      expect(text).toMatch(/null(?: assigned_team_id)? clears the team while (?:keeping|retaining) the assignee and (?:additional agents|resources)/i);
    }
  }
  if (method === 'put') {
    expect(description).toMatch(/setting assigned_to to null without supplying a team also removes the team and all additional agents/i);
  }
}

describe.each(operations)('%s %s team contract', (method, operationPath) => {
  it.each(['ce', 'ee'] as const)('is documented in the %s OpenAPI artifact', edition => {
    const spec = JSON.parse(fs.readFileSync(path.join(repoRoot, `sdk/docs/openapi/alga-openapi.${edition}.json`), 'utf8'));
    const operation = spec.paths[operationPath][method];
    const schema = operation.requestBody.content['application/json'].schema;
    const body = schema.$ref
      ? schema.$ref.replace(/^#\//, '').split('/').reduce((value: any, key: string) => value[key], spec)
      : schema;
    expectTeamContract(body, operation.description, method);
  });

  it.each([['ce', ceRegistry], ['ee', eeRegistry]] as const)('survives overrides in the consumed %s registry', (_edition, registry) => {
    const entry = registry.find(candidate => candidate.method === method && candidate.path === operationPath)!;
    expect(entry).toBeTruthy();
    expectTeamContract(entry.requestBodySchema, entry.description!, method);
  });
});
