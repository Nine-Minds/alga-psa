import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const source = readFileSync(resolve(__dirname, 'emailBrandingActions.ts'), 'utf8');
// The decorator is shared with the send-time resolver, so it lives in the email package.
const decoratorSource = readFileSync(resolve(__dirname, '../../../../email/src/branding/brandDecorator.ts'), 'utf8');

describe('email branding actions contract', () => {
  it('reads and writes every table through tenant-scoped builders', () => {
    expect(source).toContain('function tenantScopedTable');
    expect(source).toContain('tenantDb(conn, tenant).table(table)');
    expect(source).toContain("tenantScopedTable(trx, 'tenant_settings', tenant)");
    expect(source).toContain('tenantScopedTable(trx, "system_email_templates as t", tenant)');
    expect(source).toContain('tenantScopedTable(trx, "tenant_email_templates", tenant)');
    expect(source).toContain('tenantScopedTable(trx, "system_email_templates", tenant).where({ name })');

    // No raw table access that could reach another tenant's rows.
    expect(source).not.toMatch(/\btrx\(["'](tenant_email_templates|system_email_templates|tenant_settings)/);
    expect(source).not.toContain('createTenantScopedQuery');
  });

  it('gates every write on settings:update', () => {
    expect(source).toContain("hasPermission(user, 'settings', 'update', trx)");
    expect(source).toContain("throw new Error('Permission denied: Cannot update settings')");

    for (const action of ['saveEmailBrandingAction', 'applyEmailBrandingAction', 'removeEmailBrandingAction']) {
      const body = source.slice(source.indexOf(`export const ${action}`));
      expect(body.slice(0, body.indexOf('});'))).toContain('requireSettingsUpdate(user, trx)');
    }
  });

  it('writes templates in batches inside a transaction per language', () => {
    const apply = source.slice(source.indexOf('export const applyEmailBrandingAction'));

    expect(apply).toContain('for (const language of scope.languages)');
    expect(apply).toContain('await withTransaction(knex, async (trx: Knex.Transaction) => {');
    expect(apply).toContain('chunked(inserts, INSERT_BATCH_SIZE)');
    // Citus rejects column references in the SET clause of a distributed table.
    expect(apply).toContain('html_content: update.html,');
    expect(apply).toContain('updated_at: now,');
    expect(apply).not.toMatch(/\.update\([^)]*knex\.raw/);
    // Subject and plain text move only when the planner asked for an overwrite.
    // A row stamped as derived is stored whole, so its hash covers exactly what is in the table.
    expect(apply).toContain('...(update.subject !== undefined || derived ? { subject: update.subject ?? existing?.subject } : {})');
    expect(apply).toContain('...(update.text !== undefined || derived ? { text_content: update.text ?? existing?.text_content } : {})');
    expect(apply).toContain('derived_snapshot_hash: provenance.derived_snapshot_hash,');
  });

  it('runs every action under withAuth so the tenant comes from the session', () => {
    const exported = [...source.matchAll(/export const (\w+) = withAuth\(/g)].map((match) => match[1]);
    expect(exported).toContain('saveEmailBrandingAction');
    expect(exported).toContain('getEmailBrandingStatusAction');
    expect(exported).toContain('applyEmailBrandingAction');
    expect(exported).toContain('removeEmailBrandingAction');
    expect(exported).toContain('previewEmailBrandingApplyAction');

    // A tenant argument would let a caller name someone else's tenant.
    expect(source).not.toMatch(/export const \w+ = async \(\s*tenant: string/);
  });

  it('enforces the Enterprise-only fields server side', () => {
    expect(source).toContain('normalizeEmailBrandingInput(input, isEnterprise)');
  });
});

describe('apply preview', () => {
  const preview = source.slice(source.indexOf('export const previewEmailBrandingApplyAction'));
  const body = preview.slice(0, preview.indexOf('\n});'));

  it('reads a single template through tenant-scoped builders', () => {
    expect(body).toContain('loadTemplateRowsForName(trx, tenant, name)');

    const loader = source.slice(source.indexOf('async function loadTemplateRowsForName'));
    const loaderBody = loader.slice(0, loader.indexOf('\n}\n'));
    expect(loaderBody).toContain('tenantScopedTable(trx, "system_email_templates", tenant).where({ name })');
    expect(loaderBody).toContain('tenantScopedTable(trx, "tenant_email_templates", tenant).where({ name })');
  });

  it('writes nothing at all', () => {
    expect(body).not.toMatch(/\.(insert|update|del)\(/);
    expect(body).not.toContain('updateTenantSettings');
    expect(body).not.toContain('revalidatePath');
    expect(body).not.toContain('requireSettingsUpdate');
  });

  it('previews through the same planner and decorator as the apply', () => {
    expect(body).toContain('previewEmailBrandingApply({');
    expect(body).toContain('const target = resolveEmailPalette(context.palette)');
    expect(body).toContain('appliedPalette: context.palette.appliedPalette ?? null');
    expect(body).toContain(
      'decorate: decoratorFor(resolveBrandDecoration(context.palette, context.settings.branding, isEnterprise, target))',
    );
  });
});

describe('enterprise brand assets', () => {
  it('builds the decorator only on Enterprise', () => {
    const decorator = decoratorSource.slice(decoratorSource.indexOf('export function resolveBrandDecoration'));
    const body = decorator.slice(0, decorator.indexOf('\n}\n'));

    expect(body).toContain('if (!enterprise) return undefined;');
    expect(body).toContain("{ variant, alt: branding?.clientName ?? '' }");
    expect(body).toContain('hideAttribution: palette.hideAttribution === true');
    // The planner passes the strip options; decoratorFor must forward them, or
    // a ticked customized row loses the words beside its attribution.
    const forwarder = decoratorSource.slice(decoratorSource.indexOf('export function decoratorFor'));
    expect(forwarder.slice(0, forwarder.indexOf('\n}\n'))).toContain('decorateBrandedHtml(html, { ...decoration, ...options })');
    // The row references the logo by content-id; no URL is ever written into it.
    expect(body).not.toContain('url:');
  });

  it('writes the variant that reads on the header the palette paints', () => {
    const decorator = decoratorSource.slice(decoratorSource.indexOf('export function resolveBrandDecoration'));
    const body = decorator.slice(0, decorator.indexOf('\n}\n'));

    // One shared chooser, so the settings preview cannot disagree with it.
    expect(body).toContain('pickBrandLogoVariant(palette.logo.variant, isDarkEmailHeader(target), {');
    for (const url of ['logoUrl', 'logoDarkUrl', 'logoWideUrl', 'logoWideDarkUrl']) {
      expect(body).toContain(`${url}: branding?.${url} || undefined`);
    }
  });

  it('offers the dark artwork to the panel, Enterprise-gated like the wordmark', () => {
    const status = source.slice(source.indexOf('logoOptions: {'));
    const body = status.slice(0, status.indexOf('},'));

    expect(body).toContain('logoUrl: settings.branding?.logoUrl || undefined');
    for (const url of ['logoDarkUrl', 'logoWideUrl', 'logoWideDarkUrl']) {
      expect(body).toContain(`${url}: isEnterprise ? settings.branding?.${url} || undefined : undefined`);
    }
  });

  it('runs the decorator over everything the apply writes', () => {
    const apply = source.slice(source.indexOf('export const applyEmailBrandingAction'));
    // One decision feeds the plan, the provenance check and the recorded decoration, so a stamped row is exactly what is stored.
    expect(apply).toContain(
      'const decoration = resolveBrandDecoration(context.palette, context.settings.branding, isEnterprise, target);',
    );
    expect(apply).toContain('const decorate = decoratorFor(decoration);');
    expect(apply).toContain('    decorate,\n');
    expect(apply).toContain('stampDerivedTemplate(content, systemRow, target, decoration)');
  });
});
