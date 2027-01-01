import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createQuoteApiSchema, updateQuoteApiSchema } from '../../../lib/api/schemas/quoteSchemas';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const { components } = JSON.parse(readFileSync(path.join(root, 'sdk/docs/openapi/alga-openapi.json'), 'utf8'));

// Deprecated names the controller maps or drops before validation.
const deprecatedAliases = ['notes', 'terms', 'quote_number'];

// The request schemas are strict, so a documented field they do not know is a 400 for the caller.
describe.each([
  ['CreateQuoteBodyV1', createQuoteApiSchema],
  ['UpdateQuoteBodyV1', updateQuoteApiSchema],
] as const)('%s', (name, schema) => {
  it('documents only fields the endpoint accepts', () => {
    const documented = Object.keys(components.schemas[name].properties)
      .filter((field) => !deprecatedAliases.includes(field));
    const body = Object.fromEntries(documented.map((field) => [field, null]));
    const issues = schema.safeParse(body).error?.issues ?? [];
    expect(issues.flatMap((issue) => issue.code === 'unrecognized_keys' ? issue.keys : [])).toEqual([]);
    expect(documented).not.toContain('opportunity_id');
  });
});
