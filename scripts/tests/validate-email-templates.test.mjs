import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { renderEmailTemplate } from '@alga-psa/email/renderEmailTemplate';
import { validateStoredTemplates } from '../validate-email-templates.mjs';

const system = {
  scope: 'system',
  tenant: null,
  name: 'verification',
  language: 'en',
  subject: 'Verify your email{{#if client}} for {{client}}{{/if}}',
  html: '<p>{{#each items}}{{this.name}}{{/each}}{{{raw}}}</p>',
  text: '',
};
const localized = {
  ...system,
  scope: 'tenant',
  tenant: '00000000-0000-0000-0000-000000000042',
  language: 'fr',
};
const custom = {
  ...localized,
  scope: 'tenant-custom',
  name: 'custom-notice',
  language: null,
  html: null,
  text: null,
};

function scanFixture(rows) {
  const queries = [];
  const lines = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      return { rows };
    },
  };
  const output = {
    log: (line) => lines.push(line),
    error: (line) => lines.push(line),
  };
  return { queries, lines, result: validateStoredTemplates(client, renderEmailTemplate, output) };
}

test('scans all scopes and languages with a read-only, unfiltered query', async () => {
  const { queries, lines, result } = scanFixture([system, localized, custom]);
  assert.equal(await result, 0);
  assert.deepEqual(lines, ['Checked 3 stored email templates and 7 fields. Invalid fields: 0.']);
  assert.equal(queries[0], 'BEGIN READ ONLY');
  assert.equal(queries[1], 'SET LOCAL row_security = off');
  assert.match(queries[2], /FROM public\.system_email_templates/);
  assert.match(queries[2], /FROM public\.tenant_email_templates/);
  assert.match(queries[2], /FROM public\.email_templates/);
  assert.equal(queries[3], 'ROLLBACK');
});

test('reports every invalid field without parser fragments or Handlebars log output', async (t) => {
  const logged = t.mock.method(console, 'log', () => {});
  const secret = 'https://example.invalid/sensitive-fixture';
  const { lines, result } = scanFixture([
    { ...system, subject: `${secret} {{#if client}}`, text: '{{/each}}' },
    { ...localized, html: '{{#each items}}' },
    { ...custom, html: `{{log "${secret}"}}` },
  ]);
  assert.equal(await result, 1);
  const failures = lines.slice(0, -1).map(line => JSON.parse(line.replace('Invalid email template field ', '')));
  assert.deepEqual(failures, [
    { scope: 'system', tenant: null, name: system.name, language: 'en', field: 'subject' },
    { scope: 'system', tenant: null, name: system.name, language: 'en', field: 'text' },
    { scope: 'tenant', tenant: localized.tenant, name: localized.name, language: 'fr', field: 'html' },
  ]);
  assert.equal(lines.at(-1), 'Checked 3 stored email templates and 8 fields. Invalid fields: 3.');
  assert.doesNotMatch(lines.join('\n'), /sensitive-fixture|\{\{|Parse error/);
  assert.equal(logged.mock.callCount(), 0);
});

test('CLI fails safely when the database cannot be reached', () => {
  const result = spawnSync(process.execPath, ['scripts/validate-email-templates.mjs'], {
    env: { ...process.env, PGHOST: '127.0.0.1', PGPORT: '1', PGUSER: 'fixture', PGDATABASE: 'fixture' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^Email template scan could not complete\.[^\n]+\n$/);
});
