import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(process.cwd(), '..');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

// Recognises every form a route uses to declare title metadata, including the
// `export { default, generateMetadata } from '...'` re-export used by extensions.
const METADATA_EXPORT_RE = /export const metadata|export async function generateMetadata|export function generateMetadata|export \{ default, metadata \}|export \{ default, generateMetadata \}/;

function hasMetadataExport(content: string): boolean {
  return METADATA_EXPORT_RE.test(content);
}

// A page whose entire body is a redirect answers with a 307 and never renders a
// document, so it has no browser title to cover. Deliberately narrow: it only matches
// a default export whose single statement is `redirect('<literal>')`.
const REDIRECT_ONLY_PAGE_RE = /export default (?:async )?function \w*\s*\([^)]*\)\s*\{\s*redirect\(\s*(['"`])[^'"`]*\1\s*\)\s*;?\s*\}/;

function isRedirectOnlyPage(content: string): boolean {
  return REDIRECT_ONLY_PAGE_RE.test(content);
}

// For routes that translate their title via generateMetadata and pass the English
// string as the i18n `defaultValue` instead of a literal `title: '...'`.
function expectTranslatedTitle(relativePath: string, defaultValue: string): void {
  const content = read(relativePath);
  expect(content).toMatch(/generateMetadata/);
  expect(content).toContain(`defaultValue: '${defaultValue}'`);
}

function pageHasMetadata(relativePath: string): boolean {
  const pageContent = read(relativePath);
  if (hasMetadataExport(pageContent)) {
    return true;
  }

  const layoutPath = path.join(path.dirname(relativePath), 'layout.tsx');
  if (!fs.existsSync(path.join(repoRoot, layoutPath))) {
    return false;
  }

  const layoutContent = read(layoutPath);
  return hasMetadataExport(layoutContent);
}

function collectPages(rootRelativePath: string): string[] {
  const rootPath = path.join(repoRoot, rootRelativePath);
  const pagePaths: string[] = [];

  function walk(currentPath: string): void {
    const entries = fs.readdirSync(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
        continue;
      }

      if (entry.name === 'page.tsx') {
        pagePaths.push(path.relative(repoRoot, entryPath));
      }
    }
  }

  walk(rootPath);
  // Parallel-slot pages (@modal, @surface, ...) render beside the routed page and never own the document
  // title; the routed page's own metadata does.
  return pagePaths
    .filter((relativePath) => !/\/@[^/]+\//.test(relativePath))
    .sort();
}

describe('route title metadata coverage', () => {
  it('T001: root layout returns title template metadata', () => {
    const content = read('server/src/app/layout.tsx');
    expect(content).toContain("template: '%s | AlgaPSA'");
    expect(content).toContain("default: 'AlgaPSA'");
  });

  it('T002: MSP layout exports the AlgaPSA title template', () => {
    const content = read('server/src/app/msp/layout.tsx');
    expect(content).toContain("template: '%s | AlgaPSA'");
    expect(content).toContain("defaultValue: 'Dashboard | AlgaPSA'");
  });

  it('T003: Client Portal layout exports the client portal title template', () => {
    const content = read('server/src/app/client-portal/layout.tsx');
    expect(content).toContain("defaultValue: '%s | Client portal'");
    expect(content).toContain("defaultValue: 'Dashboard | Client portal'");
  });

  it('T004: Auth layout exports the AlgaPSA auth title template', () => {
    const content = read('server/src/app/auth/layout.tsx');
    expect(content).toContain("template: '%s | AlgaPSA'");
    expect(content).toContain("defaultValue: 'Sign in | AlgaPSA'");
  });

  it('T005: Static layout translates the AlgaPSA default title', () => {
    expectTranslatedTitle('server/src/app/static/layout.tsx', 'AlgaPSA');
  });

  it('T006: static MSP routes export the expected titles', () => {
    const staticMspRoutes = [
      ['server/src/app/msp/dashboard/page.tsx', 'Dashboard'],
      ['server/src/app/msp/account/layout.tsx', 'Account'],
      ['server/src/app/msp/add-ons/layout.tsx', 'Add-ons'],
      ['server/src/app/msp/profile/layout.tsx', 'Profile'],
      ['server/src/app/msp/tickets/page.tsx', 'Tickets'],
      ['server/src/app/msp/tickets/recurring/layout.tsx', 'Recurring tickets'],
      ['server/src/app/msp/clients/page.tsx', 'Clients'],
      ['server/src/app/msp/contacts/page.tsx', 'Contacts'],
      ['server/src/app/msp/interactions/page.tsx', 'Interactions'],
      ['server/src/app/msp/projects/page.tsx', 'Projects'],
      ['server/src/app/msp/projects/templates/layout.tsx', 'Project templates'],
      ['server/src/app/msp/assets/page.tsx', 'Assets'],
      ['server/src/app/msp/assets/automation/page.tsx', 'Asset automation'],
      ['server/src/app/msp/assets/imports/page.tsx', 'Asset imports'],
      ['server/src/app/msp/assets/integrations/page.tsx', 'Asset integrations'],
      ['server/src/app/msp/assets/maintenance/page.tsx', 'Asset maintenance'],
      ['server/src/app/msp/assets/policies/page.tsx', 'Asset policies'],
      ['server/src/app/msp/billing/credits/page.tsx', 'Credits'],
      ['server/src/app/msp/time-entry/page.tsx', 'Time entry'],
      ['server/src/app/msp/time-sheet-approvals/page.tsx', 'Timesheet approvals'],
      ['server/src/app/msp/chat/page.tsx', 'Chat'],
      ['server/src/app/msp/email-logs/page.tsx', 'Email logs'],
      ['server/src/app/msp/schedule/page.tsx', 'Schedule'],
      ['server/src/app/msp/jobs/page.tsx', 'Jobs'],
      ['server/src/app/msp/technician-dispatch/page.tsx', 'Technician dispatch'],
      ['server/src/app/msp/surveys/page.tsx', 'Surveys'],
      ['server/src/app/msp/surveys/dashboard/page.tsx', 'Survey dashboard'],
      ['server/src/app/msp/surveys/analytics/page.tsx', 'Survey analytics'],
      ['server/src/app/msp/surveys/responses/page.tsx', 'Survey responses'],
      ['server/src/app/msp/surveys/settings/page.tsx', 'Survey settings'],
      ['server/src/app/msp/workflow-editor/page.tsx', 'Workflow editor'],
      ['server/src/app/msp/workflow-editor/new/page.tsx', 'New workflow'],
      ['server/src/app/msp/workflow-control/page.tsx', 'Workflow control'],
      ['server/src/app/msp/workflows/page.tsx', 'Workflows'],
      ['server/src/app/msp/settings/extensions/layout.tsx', 'Extension settings'],
      ['server/src/app/msp/settings/notifications/layout.tsx', 'Notification settings'],
      ['server/src/app/msp/settings/sla/layout.tsx', 'SLA settings'],
      ['server/src/app/msp/security-settings/page.tsx', 'Security settings'],
      ['server/src/app/msp/extensions/layout.tsx', 'Extensions'],
      ['server/src/app/msp/reports/page.tsx', 'Reports'],
      ['server/src/app/msp/user-activities/page.tsx', 'User activities'],
      ['server/src/app/msp/onboarding/layout.tsx', 'Onboarding'],
      ['server/src/app/msp/share_document/page.tsx', 'Share document'],
      ['server/src/app/msp/test/layout.tsx', 'Test'],
      ['server/src/app/msp/test/ui-kit/layout.tsx', 'UI kit'],
      ['server/src/app/msp/test/collab/page.tsx', 'Collaboration test'],
      ['server/src/app/msp/test/onboarding/layout.tsx', 'Onboarding test'],
    ] as const;

    for (const [relativePath, title] of staticMspRoutes) {
      expectTranslatedTitle(relativePath, title);
    }
  });

  it('T007: dynamic MSP routes with static fallback titles use generateMetadata', () => {
    const dynamicMspRoutes = [
      ['server/src/app/msp/tickets/[id]/page.tsx', 'Ticket details'],
      ['server/src/app/msp/clients/[id]/page.tsx', 'Client details'],
      ['server/src/app/msp/contacts/[id]/page.tsx', 'Contact details'],
      ['server/src/app/msp/contacts/[id]/activity/page.tsx', 'Contact activity'],
      ['server/src/app/msp/projects/[id]/page.tsx', 'Project details'],
      ['server/src/app/msp/assets/[asset_id]/page.tsx', 'Asset details'],
      // One URL per report; an inaccessible id falls back to the plain hub title rather than naming itself.
      ['server/src/app/msp/reports/[reportId]/page.tsx', 'Reports'],
    ] as const;

    for (const [relativePath, title] of dynamicMspRoutes) {
      expectTranslatedTitle(relativePath, title);
    }
  });

  it('T007b: dynamic MSP routes with static-only titles translate them via generateMetadata', () => {
    const staticDynamicRoutes = [
      ['server/src/app/msp/projects/templates/[templateId]/layout.tsx', 'Template details'],
      ['server/src/app/msp/time-entry/timesheet/[id]/page.tsx', 'Timesheet'],
      ['server/src/app/msp/surveys/responses/[id]/page.tsx', 'Response details'],
      ['server/src/app/msp/workflow-editor/[workflowId]/page.tsx', 'Edit workflow'],
      ['server/src/app/msp/workflows/runs/[runId]/layout.tsx', 'Workflow run'],
      ['server/src/app/msp/settings/extensions/[id]/layout.tsx', 'Extension settings'],
      ['server/src/app/msp/settings/extensions/[id]/settings/layout.tsx', 'Extension configuration'],
      ['server/src/app/msp/extensions/[id]/debug/layout.tsx', 'Extension debug'],
    ] as const;

    for (const [relativePath, title] of staticDynamicRoutes) {
      expectTranslatedTitle(relativePath, title);
    }
  });

  it('T007c: single-route tabbed pages derive a translated title from the ?tab= param', () => {
    // Billing and Settings are single routes whose sections are selected via the
    // `?tab=` query param. They use generateMetadata to mirror the active section
    // in the browser tab title, falling back to the page name.
    //
    // This assertion used to require the literal strings 'Billing', 'Invoicing',
    // 'Quotes' and 'Reports' in the page — which is exactly what an untranslated
    // hardcoded title map looks like, so the test passed *because* the bug was
    // there. Titles must now resolve through the tab strip's labelKey.
    const billing = read('server/src/app/msp/billing/page.tsx');
    expect(billing).toMatch(/generateMetadata/);
    expect(billing).toContain('searchParams');
    expect(billing).toContain('getServerTranslation');
    expect(billing).toContain('billingTabDefinitions');
    expect(billing).toContain('definition.labelKey');
    expect(billing).toContain("t('msp.billing.title'");
    // No second, untranslated copy of the section titles.
    expect(billing).not.toMatch(/BILLING_TAB_TITLES/);

    // Settings resolves the active section's label through the tab registry
    // rather than carrying its own copy of the titles.
    const settings = read('server/src/app/msp/settings/page.tsx');
    expect(settings).toMatch(/generateMetadata/);
    expect(settings).toContain('searchParams');
    expect(settings).toContain('settingsTabMetadata');
    expect(settings).toContain("'Settings'");

    const registry = read('server/src/components/settings/settingsTabsRegistry.ts');
    for (const title of ['Integrations', 'Users', 'Email']) {
      expect(registry).toContain(`title: '${title}'`);
    }
  });

  it('T007d: every billing tab title resolves in every shipped locale', () => {
    // The ?tab= titles are only as translated as the bundles behind them: a
    // labelKey missing from a locale silently falls back to its English
    // defaultValue, which is the failure this route just came out of.
    const config = read('packages/billing/src/components/billing-dashboard/billingTabsConfig.ts');
    const labelKeys = [...config.matchAll(/labelKey:\s*'([^']+)'/g)].map((match) => match[1]);
    expect(labelKeys.length).toBeGreaterThan(0);

    const localesDir = path.join(repoRoot, 'server/public/locales');
    const locales = fs
      .readdirSync(localesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    for (const locale of locales) {
      const bundle = JSON.parse(read(`server/public/locales/${locale}/msp/billing.json`));
      const metadata = JSON.parse(read(`server/public/locales/${locale}/metadata.json`));

      for (const key of labelKeys) {
        const resolved = key
          .split('.')
          .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], bundle);
        expect(typeof resolved, `${locale} is missing msp/billing:${key}`).toBe('string');
      }

      expect(typeof metadata?.msp?.billing?.title, `${locale} is missing msp.billing.title`).toBe(
        'string'
      );
    }
  });

  it('T008: static Client Portal routes export the expected titles', () => {
    const staticClientPortalRoutes = [
      ['server/src/app/client-portal/dashboard/page.tsx', 'Dashboard'],
      ['server/src/app/client-portal/account/layout.tsx', 'Account'],
      ['server/src/app/client-portal/profile/layout.tsx', 'Profile'],
      ['server/src/app/client-portal/appointments/layout.tsx', 'Appointments'],
      ['server/src/app/client-portal/billing/page.tsx', 'Billing'],
      ['server/src/app/client-portal/tickets/layout.tsx', 'Tickets'],
      ['server/src/app/client-portal/projects/page.tsx', 'Projects'],
    ] as const;

    for (const [relativePath, title] of staticClientPortalRoutes) {
      expectTranslatedTitle(relativePath, title);
    }
  });

  it('T009: dynamic Client Portal routes with data-driven titles use generateMetadata', () => {
    const dynamicClientPortalRoutes = [
      ['server/src/app/client-portal/tickets/[ticketId]/page.tsx', 'Ticket details'],
      ['server/src/app/client-portal/projects/[projectId]/page.tsx', 'Project details'],
    ] as const;

    for (const [relativePath, title] of dynamicClientPortalRoutes) {
      expectTranslatedTitle(relativePath, title);
    }
  });

  it('T009b: dynamic Client Portal routes with static-only titles translate them via generateMetadata', () => {
    const staticDynamicRoutes = [
      ['server/src/app/client-portal/appointments/[appointmentRequestId]/layout.tsx', 'Appointment details'],
      ['server/src/app/client-portal/billing/invoices/[invoiceId]/pay/page.tsx', 'Pay invoice'],
      ['server/src/app/client-portal/billing/invoices/[invoiceId]/payment-success/page.tsx', 'Payment success'],
      ['server/src/app/client-portal/billing/payment-methods/setup-complete/page.tsx', 'Card setup'],
      ['server/src/app/payment-methods/setup-complete/page.tsx', 'Card setup'],
      ['server/src/app/pay/[token]/page.tsx', 'Pay invoice'],
    ] as const;

    for (const [relativePath, title] of staticDynamicRoutes) {
      expectTranslatedTitle(relativePath, title);
    }
  });

  it('T010: auth routes export the expected titles', () => {
    const authRoutes = [
      ['server/src/app/auth/signin/page.tsx', 'Sign in'],
      ['server/src/app/auth/register/layout.tsx', 'Register'],
      ['server/src/app/auth/verify-email/layout.tsx', 'Verify email'],
      ['server/src/app/auth/check-email/layout.tsx', 'Check email'],
      ['server/src/app/auth/portal/setup/layout.tsx', 'Portal setup'],
      ['server/src/app/auth/msp/signin/page.tsx', 'MSP sign in'],
      ['server/src/app/auth/msp/forgot-password/layout.tsx', 'Forgot password'],
      ['server/src/app/auth/client-portal/signin/page.tsx', 'Client portal sign in'],
      ['server/src/app/auth/client-portal/forgot-password/layout.tsx', 'Forgot password'],
      ['server/src/app/auth/client-portal/handoff/page.tsx', 'Signing in'],
      ['server/src/app/auth/password-reset/confirmation/layout.tsx', 'Password reset'],
      ['server/src/app/auth/password-reset/set-new-password/layout.tsx', 'Set new password'],
    ] as const;

    for (const [relativePath, title] of authRoutes) {
      expectTranslatedTitle(relativePath, title);
    }
  });

  it('T011: static and public routes export the expected titles', () => {
    expectTranslatedTitle('server/src/app/static/master_terms/layout.tsx', 'Master terms');
    expectTranslatedTitle('server/src/app/static/privacy_policy/layout.tsx', 'Privacy policy');
  });

  it('T012: existing asset edit metadata stays template-compatible', () => {
    expectTranslatedTitle('server/src/app/msp/assets/[asset_id]/edit/page.tsx', 'Edit asset');
  });

  it('T013: auth verify layout metadata stays template-compatible', () => {
    expectTranslatedTitle('server/src/app/auth/verify/layout.tsx', 'Verify email');
  });

  it('T014: client settings page metadata stays template-compatible', () => {
    expectTranslatedTitle('server/src/app/client-portal/client-settings/page.tsx', 'Company settings');
  });

  it('T015: MSP extension re-export remains metadata-compatible', () => {
    expect(read('server/src/app/msp/extensions/[id]/page.tsx')).toContain("export { default, generateMetadata } from '@product/extensions/entry';");
    expect(read('packages/product-extensions/oss/entry.tsx')).toContain("defaultValue: 'Extensions - Pro feature'");
    expect(read('packages/product-extensions/ee/entry.tsx')).toContain('export async function generateMetadata()');
    expect(read('packages/product-extensions/ee/entry.tsx')).toContain("defaultValue: 'Extension'");
  });

  it('T016: Client Portal extension re-export remains metadata-compatible', () => {
    expect(read('server/src/app/client-portal/extensions/[id]/page.tsx')).toContain("export { default, generateMetadata } from '@product/extensions/entry';");
    expect(read('packages/product-extensions/oss/entry.tsx')).toContain("defaultValue: 'Extensions - Pro feature'");
    expect(read('packages/product-extensions/ee/entry.tsx')).toContain('export async function generateMetadata()');
    expect(read('packages/product-extensions/ee/entry.tsx')).toContain("defaultValue: 'Extension'");
  });

  it('T017: survey response metadata returns a string title for the root template', () => {
    const content = read('server/src/app/surveys/respond/[token]/page.tsx');
    expect(content).toMatch(/generateMetadata/);
    expect(content).toContain("title: t('surveys.response.pageTitle', 'Customer satisfaction survey')");
  });

  it('T020: page routes do not use client-side document.title mutations', () => {
    for (const rootRelativePath of ['server/src/app', 'ee/server/src/app']) {
      for (const relativePath of collectPages(rootRelativePath)) {
        expect(read(relativePath)).not.toContain('document.title');
      }
    }
  });

  it('T021: layout defaults cover pages without page-level metadata', () => {
    expect(read('server/src/app/msp/layout.tsx')).toContain("defaultValue: 'Dashboard | AlgaPSA'");
    expect(read('server/src/app/client-portal/layout.tsx')).toContain("defaultValue: 'Dashboard | Client portal'");
    expect(read('server/src/app/auth/layout.tsx')).toContain("defaultValue: 'Sign in | AlgaPSA'");

    expect(read('server/src/app/auth/verify/page.tsx')).not.toMatch(/export const metadata|generateMetadata/);
    expect(read('server/src/app/msp/account/page.tsx')).not.toMatch(/export const metadata|generateMetadata/);

    expectTranslatedTitle('server/src/app/auth/verify/layout.tsx', 'Verify email');
    expectTranslatedTitle('server/src/app/msp/account/layout.tsx', 'Account');
  });

  it('T022: added uncovered community routes export the expected titles', () => {
    expectTranslatedTitle('server/src/app/msp/documents/page.tsx', 'Documents');
  });

  it('T023: EE layouts export the expected title templates', () => {
    const eeRootLayout = read('ee/server/src/app/layout.tsx');
    expect(eeRootLayout).toContain("template: '%s | AlgaPSA'");
    expect(eeRootLayout).toContain("default: 'AlgaPSA'");

    const eeMspLayout = read('ee/server/src/app/msp/layout.tsx');
    expect(eeMspLayout).toContain("template: '%s | AlgaPSA'");
    expect(eeMspLayout).toContain("defaultValue: 'Dashboard | AlgaPSA'");

    const eeClientPortalLayout = read('ee/server/src/app/client-portal/layout.tsx');
    expect(eeClientPortalLayout).toContain("defaultValue: '%s | Client portal'");
    expect(eeClientPortalLayout).toContain("defaultValue: 'Dashboard | Client portal'");
  });

  it('T024: EE MSP routes export the expected titles', () => {
    expectTranslatedTitle('ee/server/src/app/msp/chat/page.tsx', 'Chat');
    expectTranslatedTitle('ee/server/src/app/msp/settings/page.tsx', 'Settings');
  });

  it('T024b: license purchase layouts translate their title via generateMetadata', () => {
    // CE and EE share the same license purchase layouts, which localize the browser
    // title through getServerTranslation and pass the English copy as `defaultValue`.
    expectTranslatedTitle('server/src/app/msp/licenses/purchase/layout.tsx', 'Purchase licenses');
    expectTranslatedTitle('server/src/app/msp/licenses/purchase/success/layout.tsx', 'Purchase success');
    expectTranslatedTitle('ee/server/src/app/msp/licenses/purchase/layout.tsx', 'Purchase licenses');
    expectTranslatedTitle('ee/server/src/app/msp/licenses/purchase/success/layout.tsx', 'Purchase success');
  });

  it('T025: EE Client Portal extension route translates its title', () => {
    expectTranslatedTitle('ee/server/src/app/client-portal/extensions/[id]/page.tsx', 'Extension');
  });

  it('T027: newly covered routes export the expected titles', () => {
    const newStaticRoutes = [
      // MSP
      ['server/src/app/msp/knowledge-base/page.tsx', 'Knowledge base'],
      ['server/src/app/msp/knowledge-base/review/page.tsx', 'Knowledge base review'],
      ['server/src/app/msp/platform-updates/[notificationId]/page.tsx', 'Platform update'],
      ['server/src/app/msp/search/page.tsx', 'Search'],
      // Teams (CE + EE)
      ['server/src/app/teams/tab/page.tsx', 'Teams'],
      ['server/src/app/teams/auth/popup-complete/page.tsx', 'Teams authentication'],
      ['ee/server/src/app/teams/tab/page.tsx', 'Teams'],
      ['ee/server/src/app/teams/auth/popup-complete/page.tsx', 'Teams authentication'],
      // Client Portal
      ['server/src/app/client-portal/documents/page.tsx', 'Documents'],
      ['server/src/app/client-portal/request-services/page.tsx', 'Request services'],
      ['server/src/app/client-portal/request-services/[definitionId]/page.tsx', 'Service request'],
      ['server/src/app/client-portal/request-services/my-requests/page.tsx', 'My requests'],
      ['server/src/app/client-portal/request-services/my-requests/[submissionId]/page.tsx', 'Request details'],
      // Client components covered via a sibling layout
      ['server/src/app/client-portal/knowledge-base/layout.tsx', 'Knowledge base'],
      ['server/src/app/share/[token]/layout.tsx', 'Shared document'],
    ] as const;

    for (const [relativePath, title] of newStaticRoutes) {
      expectTranslatedTitle(relativePath, title);
    }
  });

  it('T026: every CE and EE page route has metadata coverage', () => {
    for (const rootRelativePath of ['server/src/app', 'ee/server/src/app']) {
      for (const relativePath of collectPages(rootRelativePath)) {
        if (isRedirectOnlyPage(read(relativePath))) {
          // e.g. the plain /msp/tickets/bulk-* routes, which exist only so a hard load of
          // an intercepted modal URL bounces back to the list.
          continue;
        }
        expect(pageHasMetadata(relativePath), `${relativePath} has no title metadata`).toBe(true);
      }
    }
  });
});
