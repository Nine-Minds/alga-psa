import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';

import { applyAllow, formatReport, nonAdditiveChanges, readAllow, repoRoot } from '../ci/artifact-drift.mjs';
import { writeDocument } from '../../sdk/scripts/lib/write-openapi-document.mjs';

test('published pseudo-locales serve the current English messages with locale transforms', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pseudo-locale-artifacts-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // Run the real generator in isolation, so stale published messages cannot be
  // silently repaired before we compare what the application actually serves.
  for (const relative of [
    'scripts/generate-pseudo-locales.cjs',
    'tools/i18n/lib/pseudo-locale.mjs',
    'server/public/locales/en',
  ]) {
    const target = path.join(directory, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(path.join(repoRoot, relative), target, { recursive: true });
  }
  execFileSync(process.execPath, [path.join(directory, 'scripts/generate-pseudo-locales.cjs')]);

  for (const locale of ['xx', 'yy']) {
    const generated = path.join(directory, 'server/public/locales', locale);
    for (const entry of fs.readdirSync(generated, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = path.join(entry.parentPath, entry.name);
      const relative = path.relative(directory, file);
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(repoRoot, relative), 'utf8')),
        JSON.parse(fs.readFileSync(file, 'utf8')),
        `${relative}: published messages must preserve current wording, interpolation and layout expansion`,
      );
    }
  }
});

test('published OpenAPI formats describe the same API and the default document is CE', () => {
  const directory = path.join(repoRoot, 'sdk/docs/openapi');
  const documents = new Map();
  for (const name of ['alga-openapi.ce', 'alga-openapi.ee', 'alga-openapi']) {
    const json = JSON.parse(fs.readFileSync(path.join(directory, `${name}.json`), 'utf8'));
    const yaml = YAML.parse(fs.readFileSync(path.join(directory, `${name}.yaml`), 'utf8'));
    assert.deepEqual(yaml, json, `${name}: YAML and JSON consumers must see the same API contract`);
    documents.set(name, json);
  }
  assert.deepEqual(documents.get('alga-openapi'), documents.get('alga-openapi.ce'),
    'default and CE consumers must see the same API contract');
});

test('OpenAPI artifacts are identical for shared and copied schema values and preserve their data', (t) => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openapi-output-'));
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  const maintenanceType = { type: 'string', enum: ['preventive', 'corrective', 'inspection'] };
  const document = {
    openapi: '3.0.3',
    components: {
      schemas: {
        CreateMaintenance: { type: 'object', properties: { maintenance_type: maintenanceType } },
        UpdateMaintenance: { type: 'object', properties: { maintenance_type: { ...maintenanceType } } },
        Maintenance: { type: 'object', properties: { maintenance_type: maintenanceType } },
      },
    },
  };
  const copied = JSON.parse(JSON.stringify(document));
  writeDocument(outputDir, 'shared', ['json', 'yaml'], document);
  writeDocument(outputDir, 'copied', ['json', 'yaml'], copied);

  for (const format of ['json', 'yaml']) {
    const sharedOutput = fs.readFileSync(path.join(outputDir, `shared.${format}`), 'utf8');
    const copiedOutput = fs.readFileSync(path.join(outputDir, `copied.${format}`), 'utf8');
    assert.equal(sharedOutput, copiedOutput, `${format} output must depend on values, not object identity`);
    assert.deepEqual(format === 'json' ? JSON.parse(sharedOutput) : YAML.parse(sharedOutput), copied);
  }
});

const doc = (over = {}) => ({
  paths: {
    '/things': {
      get: { responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Thing' } } } } } },
      post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateThing' } } } }, responses: { 201: {} } },
    },
  },
  components: {
    schemas: {
      Thing: { type: 'object', properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['a', 'b'] } }, required: ['id'] },
      CreateThing: { type: 'object', properties: { name: { type: 'string', maxLength: 10 } }, required: ['name'] },
    },
  },
  ...over,
});
const clone = (d) => JSON.parse(JSON.stringify(d));
const kinds = (b, a) => nonAdditiveChanges(b, a).map((c) => c.kind);

test('OpenAPI artifacts are identical for shared and copied schema values', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openapi-artifacts-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const maintenanceType = { type: 'string', enum: ['preventive', 'corrective'] };
  const shared = {
    openapi: '3.0.3',
    components: { schemas: {
      CreateSchedule: { type: 'object', properties: { maintenance_type: maintenanceType } },
      UpdateSchedule: { type: 'object', properties: { maintenance_type: maintenanceType } },
    } },
  };

  for (const [name, document] of [['shared', shared], ['copied', clone(shared)]]) {
    const files = writeDocument(directory, name, ['json', 'yaml'], document);
    assert.deepEqual(files, ['json', 'yaml'].map((format) => path.join(directory, `${name}.${format}`)));
    assert.deepEqual(YAML.parse(fs.readFileSync(files[1], 'utf8')), JSON.parse(fs.readFileSync(files[0], 'utf8')));
  }
  for (const format of ['json', 'yaml']) {
    assert.equal(fs.readFileSync(path.join(directory, `shared.${format}`), 'utf8'),
      fs.readFileSync(path.join(directory, `copied.${format}`), 'utf8'));
  }
});

test('identical documents are additive', () => assert.deepEqual(nonAdditiveChanges(doc(), doc()), []));

test('new paths, methods, schemas, optional properties and enum values are additive', () => {
  const a = clone(doc());
  a.paths['/other'] = { get: { responses: {} } };
  a.paths['/things'].delete = { responses: {} };
  a.components.schemas.New = { type: 'object' };
  a.components.schemas.Thing.properties.extra = { type: 'string' };
  a.components.schemas.Thing.enum = undefined;
  a.components.schemas.Thing.properties.kind.enum.push('c');
  a.components.schemas.Thing.required.push('kind'); // response schema: a new required field is additive
  assert.deepEqual(nonAdditiveChanges(doc(), a), []);
});

test('removed path, method, schema, property and enum value are breaking', () => {
  const a = clone(doc());
  delete a.paths['/things'].get;
  delete a.components.schemas.CreateThing;
  delete a.components.schemas.Thing.properties.id;
  a.components.schemas.Thing.properties.kind.enum = ['a'];
  const k = kinds(doc(), a);
  assert.ok(k.filter((x) => x === 'removed').length >= 3);
  assert.ok(k.includes('enum-removed'));
  const b = clone(doc());
  delete b.paths['/things'];
  assert.deepEqual(kinds(doc(), b), ['removed']);
});

test('type change is breaking', () => {
  const a = clone(doc());
  a.components.schemas.Thing.properties.id.type = 'integer';
  assert.deepEqual(kinds(doc(), a), ['type-changed']);
});

test('a newly required field is breaking only on a request schema', () => {
  const a = clone(doc());
  a.components.schemas.CreateThing.properties.other = { type: 'string' };
  a.components.schemas.CreateThing.required.push('other');
  assert.deepEqual(kinds(doc(), a), ['required-added']);
});

test('tightening a request constraint is breaking, loosening is not', () => {
  const a = clone(doc());
  a.components.schemas.CreateThing.properties.name.maxLength = 5;
  assert.deepEqual(kinds(doc(), a), ['constraint-tightened']);
  const b = clone(doc());
  b.components.schemas.CreateThing.properties.name.maxLength = 50;
  assert.deepEqual(nonAdditiveChanges(doc(), b), []);
});

test('a new required parameter is breaking, an optional one is not', () => {
  const b = clone(doc());
  b.paths['/things'].get.parameters = [{ in: 'query', name: 'q', schema: { type: 'string' } }];
  const a1 = clone(b);
  a1.paths['/things'].get.parameters.push({ in: 'query', name: 'opt', schema: { type: 'string' } });
  assert.deepEqual(nonAdditiveChanges(b, a1), []);
  const a2 = clone(b);
  a2.paths['/things'].get.parameters.push({ in: 'query', name: 'must', required: true, schema: { type: 'string' } });
  assert.deepEqual(kinds(b, a2), ['required-added']);
});

test('allow entries match by pointer prefix and need to be per-document', () => {
  const a = clone(doc());
  delete a.paths['/things'];
  const changes = nonAdditiveChanges(doc(), a);
  const allow = [{ doc: 'x.json', pointer: '/paths/~1things', reason: 'endpoint retired in this release' }];
  assert.equal(applyAllow(changes, 'x.json', allow).left.length, 0);
  assert.equal(applyAllow(changes, 'y.json', allow).left.length, 1);
});

// alga-2026-0002797: /api/v1/schedules and /schedules/search stopped documenting the
// generic WorkV1ListQuery placeholders the schedule-entry handlers never read. The
// committed allowlist must cover exactly that narrowing, nothing broader.
test('committed allowlist covers the schedules query narrowing and nothing else', () => {
  const allow = readAllow();
  const placeholders = ['page', 'limit', 'sort', 'order', 'fields', 'search', 'query'];
  for (const name of ['alga-openapi.ce.json', 'alga-openapi.ee.json']) {
    const docPath = `sdk/docs/openapi/${name}`;
    const after = JSON.parse(fs.readFileSync(path.join(repoRoot, docPath), 'utf8'));
    const before = clone(after);
    for (const p of ['/api/v1/schedules', '/api/v1/schedules/search']) {
      const op = before.paths[p].get;
      const have = new Set(op.parameters.map((x) => x.name));
      for (const n of placeholders) if (!have.has(n)) op.parameters.push({ in: 'query', name: n, required: false, schema: { type: 'string' } });
    }
    const search = before.paths['/api/v1/schedules/search'].get;
    search.extensions = { ...search.extensions, 'x-route-controller-mismatch': true };
    const changes = nonAdditiveChanges(before, after);
    assert.ok(changes.length >= 13, `${name}: fixture should reproduce the schedules narrowing`);
    assert.deepEqual(applyAllow(changes, docPath, allow).left, []);

    // An unrelated removal on a neighbouring time-sheet route is still caught.
    const unrelated = clone(after);
    unrelated.paths['/api/v1/time-sheets'].get.parameters = unrelated.paths['/api/v1/time-sheets'].get.parameters.filter((x) => x.name !== 'sort');
    const left = applyAllow(nonAdditiveChanges(after, unrelated), docPath, allow).left;
    assert.deepEqual(left.map((c) => c.kind), ['param-removed']);
  }
});

// alga-2026-0002761 (NinjaOne Remote): the remote-control `type` query param widened from a
// closed enum to any provider-published connection id. The committed allowlist must cover
// exactly that enum removal; dropping the parameter or touching the response stays breaking.
test('committed allowlist covers the remote-control type widening and nothing broader', () => {
  const allow = readAllow();
  const route = '/api/v1/assets/{id}/rmm/remote-control';
  const legacy = ['splashtop', 'teamviewer', 'vnc', 'rdp', 'shell'];
  for (const name of ['alga-openapi.ce.json', 'alga-openapi.ee.json']) {
    const docPath = `sdk/docs/openapi/${name}`;
    const after = JSON.parse(fs.readFileSync(path.join(repoRoot, docPath), 'utf8'));
    const before = clone(after);
    before.paths[route].get.parameters.find((p) => p.in === 'query' && p.name === 'type').schema.enum = legacy;
    before.components.schemas.AssetRemoteControlQuery.properties.type.enum = legacy;
    const changes = nonAdditiveChanges(before, after);
    assert.equal(changes.length, 2, `${name}: fixture should reproduce the enum removal`);
    assert.deepEqual(applyAllow(changes, docPath, allow).left, []);

    // Removing the parameter itself is still caught.
    const dropped = clone(after);
    dropped.paths[route].get.parameters = dropped.paths[route].get.parameters.filter((p) => p.name !== 'type');
    assert.deepEqual(applyAllow(nonAdditiveChanges(after, dropped), docPath, allow).left.map((c) => c.kind), ['param-removed']);

    // A narrowing elsewhere on the same operation is still caught.
    const responses = clone(after);
    const ok = responses.paths[route].get.responses;
    delete ok[Object.keys(ok)[0]];
    assert.ok(applyAllow(nonAdditiveChanges(after, responses), docPath, allow).left.length > 0, `${name}: response removal must not be allowlisted`);
  }
});

test('stdout is a pure path list: attribute-card --stdin sees only drifted files and broken docs', () => {
  const doc = 'sdk/docs/openapi/alga-openapi.ce.json';
  const report = formatReport({
    base: 'origin/main',
    drift: ['server/public/locales/xx/msp/settings.json', 'server/src/lib/mcp/registry.generated.ts'],
    breaks: [
      { doc, left: [{ pointer: '/paths/~1x/get', kind: 'removed', message: 'get removed' }], used: new Set() },
      { doc: 'sdk/docs/openapi/alga-openapi.ee.json', left: [], used: new Set() },
    ],
  });
  assert.equal(report.exit, 1);
  assert.deepEqual(report.stdout, ['server/public/locales/xx/msp/settings.json', 'server/src/lib/mcp/registry.generated.ts', doc]);
  // The same first-token parse attribute-card.mjs --stdin applies to each line.
  const parsed = report.stdout.map((l) => /^([^\s:]+)/.exec(l)?.[1]).filter(Boolean);
  assert.deepEqual(parsed, report.stdout);
  assert.ok(report.stderr.some((l) => l.startsWith('artifact-drift: generated artifacts differ')));
});

test('a clean run prints nothing on stdout', () => {
  const report = formatReport({ base: 'HEAD', drift: [], breaks: [{ doc: 'x.json', left: [], used: new Set() }] });
  assert.equal(report.exit, 0);
  assert.deepEqual(report.stdout, []);
  assert.match(report.stderr.at(-1), /^artifact-drift: clean/);
});
