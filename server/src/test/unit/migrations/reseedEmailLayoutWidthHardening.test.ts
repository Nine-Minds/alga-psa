/**
 * alga-2026-0002532: the layout reseed touches stock rows only and never a tenant's customised template.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const migrationPath = '../../../../migrations/20261206130000_reseed_email_layout_width_hardening.cjs';
const migration = require(migrationPath);

function fakeKnex() {
  const tables: string[] = [];
  const rows: Array<Record<string, any>> = [];
  const knex: any = (table: string) => {
    tables.push(table);
    if (table === 'notification_subtypes') return { where: () => ({ first: async () => ({ id: 'subtype-1' }) }) };
    return {
      insert: (batch: Array<Record<string, any>>) => {
        rows.push(...batch);
        return { onConflict: () => ({ merge: async () => undefined }) };
      },
    };
  };
  return { knex, tables, rows };
}

describe('20261206130000_reseed_email_layout_width_hardening', () => {
  it('only writes system_email_templates, merged by (name, language_code)', async () => {
    const { knex, tables } = fakeKnex();
    await migration.up(knex);
    expect(new Set(tables)).toEqual(new Set(['notification_subtypes', 'system_email_templates']));
    expect(readFileSync(new URL(migrationPath, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/tenant_email_templates/);
  });

  it('re-seeds the layout templates with the hardened layout in every language', async () => {
    const { knex, rows } = fakeKnex();
    await migration.up(knex);
    const names = new Set(rows.map((r) => r.name));
    expect(names.size).toBe(53);
    expect(names).toContain('ticket-created-client');
    expect(names).toContain('ticket-created');
    expect(names).not.toContain('password-reset'); // own HTML, not the shared layout
    const languages = new Set(rows.map((r) => r.language_code));
    expect(languages).toContain('en');
    expect(rows.length).toBe(names.size * languages.size); // every template in every language
    for (const row of rows) {
      expect(row.html_content, `${row.name}/${row.language_code}`).toContain('x-apple-disable-message-reformatting');
      expect(row.html_content).toContain('<!--[if mso]>');
      expect(row.html_content).toContain('table-layout:fixed');
      expect(row.html_content).toContain('-ms-text-size-adjust:100%');
    }
  });

  it('seeds ticket-created-client once, with the email-origin guard in HTML and text', async () => {
    const { knex, rows } = fakeKnex();
    await migration.up(knex);
    const client = rows.filter((r) => r.name === 'ticket-created-client');
    const languages = new Set(rows.map((r) => r.language_code));
    expect(client.map((r) => r.language_code).sort()).toEqual([...languages].sort());
    for (const row of client) {
      expect(row.html_content).toContain('{{#unless ticket.fromEmail}}');
      expect(row.text_content).toContain('{{#unless ticket.fromEmail}}');
    }
  });

  it('folds in the carried PR migration', () => {
    const { readdirSync } = require('node:fs');
    const files: string[] = readdirSync(new URL('../../../../migrations', import.meta.url));
    expect(files).toContain('20261206130000_reseed_email_layout_width_hardening.cjs');
    expect(files).not.toContain('20261117033448_ticket_created_client_omit_email_description.cjs');
  });
});
