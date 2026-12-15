import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const sidebarSource = fs.readFileSync(
  path.resolve(__dirname, './ClientPortalSidebar.tsx'),
  'utf8',
);

describe('ClientPortalSidebar persistence + skeleton contract', () => {
  it('uses the dedicated client-portal cookie key (not the MSP one)', () => {
    expect(sidebarSource).toContain('client_portal_sidebar_collapsed');
    // The MSP cookie key must not be reused, otherwise both portals fight for the
    // same preference and toggling one collapses the other.
    expect(sidebarSource).not.toMatch(/['"]sidebar_collapsed['"]/);
  });

  it('persists state via the shared cookie+localStorage helpers', () => {
    expect(sidebarSource).toContain("from '@alga-psa/ui/lib/cookies'");
    expect(sidebarSource).toContain('savePreference(');
    expect(sidebarSource).toContain('getPreferenceWithFallback(');
  });

  it('accepts an initialCollapsed prop so the server can set first paint', () => {
    expect(sidebarSource).toContain('initialCollapsed');
  });

  it('renders a skeleton placeholder while permissions are loading', () => {
    expect(sidebarSource).toContain('permissionsLoaded');
    expect(sidebarSource).toContain('Skeleton');
  });

  it('still exposes the request-services link', () => {
    expect(sidebarSource).toMatch(/['"]\/client-portal\/request-services['"]/);
  });

  it('wears the wide wordmark instead of repeating the company name', () => {
    // The panel colour is admin-configurable, so the variant follows the paint.
    expect(sidebarSource).toContain("useSurfaceIsLight(panelRef, '--color-sidebar-bg')");
    expect(sidebarSource).toContain(
      'pickLogoForSurface(branding?.logoWideUrl, branding?.logoWideDarkUrl, panelIsLight)',
    );
    // The 4rem collapsed panel has no room for a wordmark; the square mark wins.
    expect(sidebarSource).toContain('const showWideLogo = sidebarOpen && !!wideLogoUrl');
    // The name is inside the image, so neither the brand row nor the
    // organization row prints it a second time.
    const wideBranch = sidebarSource.indexOf('{showWideLogo && wideLogoUrl ? (');
    const nameSpan = sidebarSource.indexOf('{brandLabel}');
    expect(wideBranch).toBeGreaterThan(-1);
    expect(wideBranch).toBeLessThan(nameSpan);
    expect(sidebarSource).toContain('{sidebarOpen && !showWideLogo && branding?.clientName && (');
    expect(sidebarSource).toContain('onError={() => setFailedWideLogoUrl(wideLogoUrl)}');
    // Muted panel chrome has to survive a light side panel too.
    expect(sidebarSource).not.toContain('text-gray-400');
    expect(sidebarSource).not.toContain('bg-gray-700');
  });

  it('gates the projects and documents links on their read permissions', () => {
    // A portal role with project/document access unchecked must not even be
    // offered the link; the routes enforce the same permissions server-side.
    expect(sidebarSource).toContain('hasProjectAccess: boolean;');
    expect(sidebarSource).toContain('hasDocumentAccess: boolean;');
    expect(sidebarSource).toMatch(
      /permissions\.hasProjectAccess[\s\S]{0,120}'\/client-portal\/projects'/,
    );
    expect(sidebarSource).toMatch(
      /permissions\.hasDocumentAccess[\s\S]{0,120}'\/client-portal\/documents'/,
    );
  });

  it('gates the reports link on the portal report permission and switch', () => {
    // hasServiceSummaryReportAccess is client_report:read AND a report the MSP switched on;
    // /client-portal/reports enforces both again server-side.
    expect(sidebarSource).toContain('hasServiceSummaryReportAccess?: boolean;');
    expect(sidebarSource).toMatch(
      /permissions\.hasServiceSummaryReportAccess[\s\S]{0,160}'\/client-portal\/reports'/,
    );
  });

  it('falls back to the icon rail on a phone-sized viewport', () => {
    // A 16rem panel on a 390px screen leaves a request form field a few characters
    // wide, so below the breakpoint the rail is the only shape on offer.
    expect(sidebarSource).toContain("const NARROW_VIEWPORT_QUERY = '(max-width: 767px)'");
    expect(sidebarSource).toContain('const sidebarOpen = !collapsed && !narrowViewport;');
    // The stored preference is read, never rewritten, by the viewport check.
    expect(sidebarSource).toMatch(/useNarrowViewport\(\)[\s\S]{0,400}removeEventListener\('change', sync\)/);
    expect(sidebarSource).toContain('{narrowViewport ? null : (');
    // Icon-only links still have to say what they are.
    expect(sidebarSource).toContain('aria-label={sidebarOpen ? undefined : item.label}');
  });

  it('closes the panel with the support contact footer, on every portal variant', () => {
    // Between the nav and the collapse toggle, so it sits at the foot of the
    // panel instead of scrolling away with the links — and outside the
    // AlgaDesk gate, because every portal needs the MSP's number.
    const navEnd = sidebarSource.indexOf('</nav>');
    const footer = sidebarSource.indexOf('<ClientPortalSupportContact sidebarOpen={sidebarOpen} />');
    const toggle = sidebarSource.indexOf('<CollapseToggleButton');
    expect(navEnd).toBeGreaterThan(-1);
    expect(footer).toBeGreaterThan(navEnd);
    expect(footer).toBeLessThan(toggle);
    expect(sidebarSource).not.toMatch(/isAlgaDeskPortal[^\n]*ClientPortalSupportContact/);
  });

  it('contains explicit AlgaDesk portal navigation gating', () => {
    expect(sidebarSource).toContain('const isAlgaDeskPortal = productCode === \'algadesk\'');
    expect(sidebarSource).toContain('/client-portal/knowledge-base');
    expect(sidebarSource).toContain('/client-portal/profile');
    expect(sidebarSource).toContain('!isAlgaDeskPortal && <ClientPortalExtensionsNav');
  });
});

describe('ClientPortalSidebar Client Settings link', () => {
  it('is gated only on the shared surfaces resolver', () => {
    expect(sidebarSource).toContain('resolveClientPortalSettingsSurfaces(permissions).canOpenSettings');
    expect(sidebarSource).not.toContain('hasClientSettingsAccess');
  });
});
