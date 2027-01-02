import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import { bulkApproveTimeSheetSchema, rejectTimeSheetSchema } from '../../../lib/api/schemas/timeSheet';

// The committed specs must describe the send-back (`/reject`) and bulk-approval (`/bulk`) routes as
// the controller really behaves, not as the generic update/list paths they once pointed at.
const SPEC_DIR = path.resolve(__dirname, '../../../../../sdk/docs/openapi');
const SPECS = ['ce', 'ee'].flatMap((edition) => [`alga-openapi.${edition}.json`, `alga-openapi.${edition}.yaml`]);

const load = (file: string): any => {
  const text = fs.readFileSync(path.join(SPEC_DIR, file), 'utf8');
  return file.endsWith('.json') ? JSON.parse(text) : parseYaml(text);
};

const resolveRef = (doc: any, schema: any) =>
  schema?.$ref ? doc.components.schemas[String(schema.$ref).split('/').pop() as string] : schema;

describe('time sheet reject / bulk OpenAPI documents', () => {
  it('the runtime reject schema is strict and note-only (so the docs may claim it)', () => {
    expect(rejectTimeSheetSchema.safeParse({ notes: 'fix it' }).success).toBe(true);
    expect(rejectTimeSheetSchema.safeParse({ notes: 'fix it', approval_status: 'APPROVED' }).success).toBe(false);
    expect(bulkApproveTimeSheetSchema.safeParse({ time_sheet_ids: [] }).success).toBe(false);
  });

  it.each(SPECS)('%s documents the send-back route with its strict note-only body', (file) => {
    const doc = load(file);
    const op = doc.paths['/api/v1/time-sheets/{id}/reject'].post;
    expect(op['x-route-controller-mismatch']).toBeUndefined();
    expect(op.description).toMatch(/sends a submitted time sheet back/i);
    expect(op.description).not.toMatch(/ApiTimeSheetController\.update|general update/i);
    expect(op.description).toMatch(/any other field is a 400/i);
    const ref = op.requestBody.content['application/json'].schema;
    expect(ref.$ref).not.toMatch(/WorkV1GenericBody/);
    const body = resolveRef(doc, ref);
    expect(body.required).toEqual(['notes']);
    expect(Object.keys(body.properties)).toEqual(['notes']);
    expect(body.additionalProperties).toBe(false);
  });

  it.each(SPECS)('%s documents bulk approval with per-sheet results and self-approval refusal', (file) => {
    const doc = load(file);
    const op = doc.paths['/api/v1/time-sheets/bulk'].post;
    expect(op['x-route-controller-mismatch']).toBeUndefined();
    expect(op.summary).toMatch(/bulk approve/i);
    expect(op.description).toMatch(/per-sheet `results` array/);
    // Self-approval: only the sole approver, otherwise refused per sheet.
    expect(op.description).toMatch(/sole approver/i);
    expect(op.description).toMatch(/Permission denied: Cannot act on this time sheet/);
    expect(op.description).not.toMatch(/ApiTimeSheetController\.list/);
    const ref = op.requestBody.content['application/json'].schema;
    expect(ref.$ref).not.toMatch(/WorkV1GenericBody/);
    const body = resolveRef(doc, ref);
    expect(body.required).toEqual(['time_sheet_ids']);
    expect(body.properties.time_sheet_ids.maxItems).toBe(50);
  });
});
