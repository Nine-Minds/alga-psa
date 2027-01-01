import { describe, expect, it, vi } from 'vitest';
import { generateBrandingStyles, scopeBrandingToEdition } from './generateBrandingStyles';
import type { TenantBranding } from '../actions/tenant-actions/tenantBrandingActions';

const baseBranding: TenantBranding = {
  logoUrl: '',
  primaryColor: '#8B5CF6',
  secondaryColor: '#6366F1',
  clientName: 'Acme',
};

const SIDEBAR_SELECTOR = '[data-automation-id="client-portal-sidebar"]';

describe('generateBrandingStyles portal sidebar tint', () => {
  it('emits byte-identical CSS when no sidebar style is configured', () => {
    const baseline = generateBrandingStyles(baseBranding);

    expect(generateBrandingStyles({ ...baseBranding, portalSidebarStyle: undefined })).toBe(baseline);
    expect(generateBrandingStyles({ ...baseBranding, portalSidebarStyle: 'default' })).toBe(baseline);
    expect(baseline).not.toContain('--color-sidebar-bg');
  });

  it('scopes primary sidebar overrides to the portal sidebar, never :root', () => {
    const css = generateBrandingStyles({ ...baseBranding, portalSidebarStyle: 'primary' });

    expect(css).toContain(`${SIDEBAR_SELECTOR} {`);
    expect(css).toContain(`html.dark ${SIDEBAR_SELECTOR} {`);
    expect(css).toContain('--color-sidebar-bg');
    expect(css).toContain('--color-sidebar-hover');
    expect(css).toContain('--color-sidebar-icon');

    const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf('html.dark {'));
    expect(rootBlock).not.toContain('--color-sidebar');
  });

  it('uses the secondary palette when the secondary option is chosen', () => {
    const primaryCss = generateBrandingStyles({ ...baseBranding, portalSidebarStyle: 'primary' });
    const secondaryCss = generateBrandingStyles({ ...baseBranding, portalSidebarStyle: 'secondary' });

    expect(secondaryCss).toContain(`${SIDEBAR_SELECTOR} {`);
    expect(secondaryCss).not.toBe(primaryCss);
    // secondary #6366F1 -> shade 800 is each channel at 50%
    expect(secondaryCss).toContain('--color-sidebar-bg: 50 51 121');
  });

  it('tints from an arbitrary color when the custom option is chosen', () => {
    const css = generateBrandingStyles({
      ...baseBranding,
      portalSidebarStyle: 'custom',
      portalSidebarColor: '#6366F1',
    });

    expect(css).toContain(`${SIDEBAR_SELECTOR} {`);
    // Same 800 shade the secondary palette would produce for the same hex.
    expect(css).toContain('--color-sidebar-bg: 50 51 121');
  });

  it('ignores the custom option until a color is picked', () => {
    const baseline = generateBrandingStyles(baseBranding);

    expect(generateBrandingStyles({ ...baseBranding, portalSidebarStyle: 'custom' })).toBe(baseline);
    expect(
      generateBrandingStyles({ ...baseBranding, portalSidebarStyle: 'custom', portalSidebarColor: '' }),
    ).toBe(baseline);
  });

  it('keeps returning nothing when the tenant has no colors at all', () => {
    expect(
      generateBrandingStyles({
        ...baseBranding,
        primaryColor: '',
        secondaryColor: '',
        portalSidebarStyle: 'primary',
      }),
    ).toBe('');
  });
});

describe('generateBrandingStyles portal theme opt-in', () => {
  it('leaves branding in charge of the portal by default', () => {
    const baseline = generateBrandingStyles(baseBranding);

    expect(baseline).not.toBe('');
    expect(generateBrandingStyles({ ...baseBranding, portalFollowsTheme: undefined })).toBe(baseline);
    expect(generateBrandingStyles({ ...baseBranding, portalFollowsTheme: false })).toBe(baseline);
  });

  it('drops the portal accents once the tenant follows the organization theme', () => {
    expect(
      generateBrandingStyles({
        ...baseBranding,
        portalSidebarStyle: 'primary',
        portalFollowsTheme: true,
      }),
    ).toBe('');
  });

  it('never leaks client-portal accents into the Enterprise MSP shell', () => {
    expect(generateBrandingStyles(baseBranding, { surface: 'msp' })).toBe('');
    expect(
      generateBrandingStyles({ ...baseBranding, portalFollowsTheme: true }, { surface: 'msp' }),
    ).toBe('');
  });
});

describe('generateBrandingStyles sanitization', () => {
  it('T003 never emits an invalid stored color', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const css = generateBrandingStyles({
      ...baseBranding,
      primaryColor: 'red;}</style><script>',
      secondaryColor: '#112233',
    });

    expect(css).not.toContain('script');
    expect(css).not.toContain('red;}');
    expect(css).toContain('--color-secondary-500');

    expect(
      generateBrandingStyles({ ...baseBranding, primaryColor: 'not-a-color', secondaryColor: '' }),
    ).toBe('');

    spy.mockRestore();
  });
});

describe('scopeBrandingToEdition', () => {
  it('preserves Enterprise theme-follow branding', () => {
    const branding = { ...baseBranding, portalFollowsTheme: true };

    expect(scopeBrandingToEdition(branding, true)).toEqual({ ...branding, computedStyles: '' });
  });

  it('rebuilds Enterprise CSS cached by an older build so new variables apply without a re-save', () => {
    const staleCss = ':root { --color-primary-500: 139 92 246 !important; }';
    const branding: TenantBranding = { ...baseBranding, computedStyles: staleCss };

    const scoped = scopeBrandingToEdition(branding, true);

    expect(scoped?.computedStyles).not.toBe(staleCss);
    expect(scoped?.computedStyles).toBe(generateBrandingStyles(branding));
    expect(scoped?.computedStyles).toContain('--color-alert-info-bg');
    expect(scoped?.primaryColor).toBe('#8B5CF6');
  });

  it('keeps CE sidebar branding but removes organization-theme access', () => {
    const branding: TenantBranding = {
      ...baseBranding,
      logoDarkUrl: '/dark-logo.png',
      portalSidebarStyle: 'custom',
      portalSidebarColor: '#123456',
      portalFollowsTheme: true,
      computedStyles: '',
    };

    const scoped = scopeBrandingToEdition(branding, false);

    expect(scoped).toMatchObject({
      logoDarkUrl: '/dark-logo.png',
      portalSidebarStyle: 'custom',
      portalSidebarColor: '#123456',
      portalFollowsTheme: false,
    });
    expect(scoped?.computedStyles).toContain('--color-sidebar-bg');
    expect(scoped?.computedStyles).toContain('--color-primary-500');
  });

  it('drops the Enterprise-only wordmark and favicon on Community', () => {
    const branding: TenantBranding = {
      ...baseBranding,
      logoUrl: '/mark.png',
      logoWideUrl: '/wide.png',
      logoWideDarkUrl: '/wide-dark.png',
      faviconUrl: '/favicon.png',
    };

    const scoped = scopeBrandingToEdition(branding, false);

    expect(scoped?.logoUrl).toBe('/mark.png');
    expect(scoped?.logoWideUrl).toBeUndefined();
    expect(scoped?.logoWideDarkUrl).toBeUndefined();
    expect(scoped?.faviconUrl).toBeUndefined();
    // Enterprise keeps everything it uploaded.
    expect(scopeBrandingToEdition(branding, true)).toMatchObject({
      logoWideUrl: '/wide.png',
      logoWideDarkUrl: '/wide-dark.png',
      faviconUrl: '/favicon.png',
    });
  });
});

describe('generateBrandingStyles alert info fill', () => {
  const blockOf = (css: string, selector: string) => {
    const start = css.indexOf(selector);
    return css.slice(start, css.indexOf('}', start));
  };

  it('emits the info fill in :root and html.dark when primary branding is set', () => {
    const css = generateBrandingStyles(baseBranding);
    const root = blockOf(css, ':root {');
    const dark = blockOf(css, 'html.dark {');
    expect(root).toMatch(/--color-alert-info-bg: \d+ \d+ \d+ !important;/);
    expect(dark).toMatch(/--color-alert-info-bg: \d+ \d+ \d+ !important;/);
    expect(root).not.toBe(dark);
  });

  it('uses primary-50 of the light palette and the inverted palette in dark', () => {
    const css = generateBrandingStyles(baseBranding);
    const fill = (block: string) => /--color-alert-info-bg: ([^;]+?) !important/.exec(block)![1];
    const shade = (block: string, n: number) => new RegExp(`--color-primary-${n}: ([^;]+?) !important`).exec(block)![1];
    const root = blockOf(css, ':root {');
    const dark = blockOf(css, 'html.dark {');
    expect(fill(root)).toBe(shade(root, 50));
    expect(fill(dark)).toBe(shade(dark, 50));
  });

  it('does not emit it for secondary-only branding', () => {
    const css = generateBrandingStyles({ ...baseBranding, primaryColor: '' });
    expect(css).toContain('--color-secondary-50');
    expect(css).not.toContain('--color-alert-info-bg');
  });

  it('does not emit it on the msp surface', () => {
    expect(generateBrandingStyles(baseBranding, { surface: 'msp' })).toBe('');
  });
});
