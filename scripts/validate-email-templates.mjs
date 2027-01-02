#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const fields = [
  { key: 'subject', noEscape: true },
  { key: 'html', noEscape: false },
  { key: 'text', noEscape: true },
];

const storedTemplates = `
  SELECT 'system' AS scope, NULL::text AS tenant, name, language_code AS language,
         subject, html_content AS html, text_content AS text
    FROM public.system_email_templates
  UNION ALL
  SELECT 'tenant', tenant::text, name, language_code, subject, html_content, text_content
    FROM public.tenant_email_templates
  UNION ALL
  SELECT 'tenant-custom', tenant::text, template_name, NULL::text,
         subject_template, html_template, text_template
    FROM public.email_templates
  ORDER BY scope, tenant, name, language
`;

export async function validateStoredTemplates(client, renderEmailTemplate, output = console) {
  await client.query('BEGIN READ ONLY');
  try {
    // Fail if the role is subject to row filtering. A partial scan cannot pass.
    await client.query('SET LOCAL row_security = off');
    const { rows } = await client.query(storedTemplates);
    let checked = 0;
    let invalid = 0;
    for (const row of rows) {
      for (const { key, noEscape } of fields) {
        // The custom template table allows absent HTML and text parts.
        if (row.scope === 'tenant-custom' && key !== 'subject' && row[key] === null) continue;
        checked += 1;
        try {
          renderEmailTemplate(row[key], {}, { field: key, noEscape, quiet: true });
        } catch {
          invalid += 1;
          const { scope, tenant, name, language } = row;
          output.error(`Invalid email template field ${JSON.stringify({ scope, tenant, name, language, field: key })}`);
        }
      }
    }
    output.log(`Checked ${rows.length} stored email templates and ${checked} fields. Invalid fields: ${invalid}.`);
    return invalid ? 1 : 0;
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  if (!process.env.PGHOST || !process.env.PGDATABASE || !process.env.PGUSER) {
    console.error('Set PGHOST, PGDATABASE and PGUSER for the migrated PostgreSQL database.');
    return 1;
  }

  const client = new pg.Client({ connectionTimeoutMillis: 10000 });
  try {
    const { renderEmailTemplate } = await import('@alga-psa/email/renderEmailTemplate');
    await client.connect();
    return await validateStoredTemplates(client, renderEmailTemplate);
  } catch {
    console.error('Email template scan could not complete. Check the email workspace build, database connection, schema and role access to all template rows.');
    return 1;
  } finally {
    await client.end().catch(() => {
      // This script opens a single read-only connection.
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
