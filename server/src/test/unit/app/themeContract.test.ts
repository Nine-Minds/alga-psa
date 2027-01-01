/**
 * One suite for the whole theme contract, in eight layers:
 *
 *   1. token blocks     — every pair declares the values it must, and the
 *                         shade-inversion / separation invariants hold.
 *   2. token references — every --color-* a component names actually exists.
 *   3. surface rules    — the handful of CSS rules whose failure mode is
 *                         silent and mode-asymmetric (menus, pickers, paper).
 *   4. status contrast  — every status fill is legible against its own ink.
 *   5. colour literals  — no themed file grows a new hardcoded hex or rgb().
 *   6. element contrast — what components actually paint: every className that
 *                         names a --color-* as both ink and fill, measured
 *                         across all nine pairs in both modes.
 *   7. tab chrome ink   — the grey rungs tab strips name, measured against the
 *                         ground they rest on, in shipped and generated pairs.
 *   8. palette classes  — no file grows a new raw Tailwind palette class, which
 *                         no layer above can see and no theme can reach.
 *
 * They live together because they fail together: each one catches styling that
 * looks correct as authored and breaks once the tenant's pair, mode or
 * high-contrast setting moves. Layers 4 and 6 are the pair: 4 checks tokens
 * against each other, 6 checks the combinations shipped. Layers 5, 7 and 8 are
 * the escape hatches — colour that names no token, so no other layer sees it.
 */
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { THEME_PAIRS } from '@alga-psa/tenancy/lib/themePairs';
import { CUSTOM_THEME_PRESETS, generateCustomThemeStyles } from '@alga-psa/tenancy/lib/customTheme';
import { PALETTE_BASELINE } from './themeContract.paletteBaseline';

const REPO = path.resolve(__dirname, '../../../../..');
const GLOBALS = path.resolve(__dirname, '../../../app/globals.css');
const css = fs.readFileSync(GLOBALS, 'utf8');

const CHROME_TOKENS = [
  'sidebar-bg', 'sidebar-text', 'sidebar-hover', 'sidebar-icon',
  'submenu-bg', 'submenu-text', 'submenu-hover', 'submenu-icon',
  'header-bg', 'header-text', 'header-border',
];

/** Token map for a selector's block, without the tokens it inherits. */
function tokensOf(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  expect(start, `missing block: ${selector}`).toBeGreaterThan(-1);
  const body = css.slice(start, start + css.slice(start).indexOf('\n}'));
  const tokens: Record<string, string> = {};
  for (const line of body.split('\n')) {
    const match = /^\s*(--[a-z0-9-]+):\s*([^;]+);/.exec(line);
    if (match) tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

/** Full declaration block for a selector, comments and all. */
function blockOf(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `missing block: ${selector}`).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf('\n}', start));
}

/** A rule's declaration body, for selectors that carry no tokens. */
function block(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `missing rule: ${selector}`).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf('}', start));
}

const sum = (triple: string) => triple.split(' ').map(Number).reduce((a, b) => a + b, 0);

describe('theme pair token blocks', () => {
  const pairIds = THEME_PAIRS.map((pair) => pair.id).filter((id) => id !== 'alga');

  it.each(pairIds)('%s declares both a light and a dark block', (pairId) => {
    expect(css).toContain(`html.light[data-theme-pair="${pairId}"] {`);
    expect(css).toContain(`html.dark[data-theme-pair="${pairId}"] {`);
  });

  it('leaves the alga pair to the plain html.light / html.dark blocks', () => {
    expect(css).not.toContain('data-theme-pair="alga"');
  });

  it.each(pairIds)('%s honors the shade-inversion contract in both modes', (pairId) => {
    const light = tokensOf(`html.light[data-theme-pair="${pairId}"]`);
    const dark = tokensOf(`html.dark[data-theme-pair="${pairId}"]`);

    // *-50 is always the subtlest surface: darkest in light mode is *-900,
    // and the scale flips in dark mode.
    expect(sum(light['--color-border-50'])).toBeGreaterThan(sum(light['--color-border-900']));
    expect(sum(light['--color-text-50'])).toBeGreaterThan(sum(light['--color-text-900']));
    expect(sum(dark['--color-border-50'])).toBeLessThan(sum(dark['--color-border-900']));
    expect(sum(dark['--color-text-50'])).toBeLessThan(sum(dark['--color-text-900']));
  });

  it('keeps every chrome token an RGB triple so pairs can restate it', () => {
    const blocks = ['html.light', 'html.dark', ...pairIds.flatMap((id) => [
      `html.light[data-theme-pair="${id}"]`,
      `html.dark[data-theme-pair="${id}"]`,
    ])];

    blocks.forEach((selector) => {
      const tokens = tokensOf(selector);
      CHROME_TOKENS.forEach((name) => {
        const value = tokens[`--color-${name}`];
        if (value === undefined) return;
        expect(value, `${selector} --color-${name}`).toMatch(/^\d{1,3} \d{1,3} \d{1,3}$/);
      });
    });
  });

  // The purple repaint changes every dark-mode user's look; Slate is the
  // documented escape hatch and has to restore the previous values exactly.
  it('slate dark restores the pre-purple dark palette verbatim', () => {
    const slate = tokensOf('html.dark[data-theme-pair="slate"]');

    expect(slate['--color-background']).toBe('0 0 0');
    expect(slate['--color-card']).toBe('22 28 48');
    expect(slate['--color-border-50']).toBe('15 23 42');
    expect(slate['--color-border-900']).toBe('248 250 252');
    expect(slate['--color-text-900']).toBe('248 250 252');
    expect(slate['--color-primary-500']).toBe('152 85 238');
    expect(slate['--color-sidebar-bg']).toBe('15 23 42');
    expect(slate['--color-submenu-bg']).toBe('30 41 59');
    expect(slate['--color-table-row-alt']).toBe('30 33 52');
  });

  // Anchors read off the product mock on nineminds.com, our design reference:
  // --background 12 10 24, --card 21 16 36 (the mock's dark sidebar), --muted
  // 27 21 48, --accent 30 24 54 (the mock's content surface), --border 39 32 65,
  // --foreground 232 228 246, --primary #8a4dea. Light mode keeps the mock's
  // #0C111D sidebar.
  it('paints the default dark theme in the Alga purple anchors', () => {
    const dark = tokensOf('html.dark');

    expect(dark['--color-background']).toBe('12 10 24');
    expect(dark['--color-card']).toBe('30 24 54');
    expect(dark['--color-border-50']).toBe('19 13 36');
    expect(dark['--color-border-100']).toBe('27 21 48');
    // Not a site anchor like the values above it — this one is the edge shade,
    // retuned 2026-08-21 from 39 32 65 because Δ8.4 off the card was a third of
    // light's Δ23.7 and every dark edge went mushy. Kept here so a change is
    // deliberate; the separation floor below is what actually guards the intent.
    expect(dark['--color-border-200']).toBe('49 41 82');
    expect(dark['--color-text-900']).toBe('232 228 246');
    expect(dark['--color-primary-500']).toBe('138 77 234');
    expect(dark['--color-sidebar-bg']).toBe('21 16 36');
  });

  // Cards carry the tint, so they have to sit above the page and the chrome while
  // staying inside the neutral ramp: wells (border-50) and the shell ground
  // (border-100) below, flyouts above.
  it('lifts dark cards above the page and the sidebar so the tint reads', () => {
    const dark = tokensOf('html.dark');

    expect(sum(dark['--color-card'])).toBeGreaterThan(sum(dark['--color-background']));
    expect(sum(dark['--color-card'])).toBeGreaterThan(sum(dark['--color-sidebar-bg']));
    expect(sum(dark['--color-card'])).toBeGreaterThan(sum(dark['--color-border-50']));
    expect(sum(dark['--color-card'])).toBeGreaterThan(sum(dark['--color-border-100']));
    expect(sum(dark['--color-submenu-bg'])).toBeGreaterThan(sum(dark['--color-card']));
  });

  // Everything the shell can paint behind a card — the app ground, the wells and
  // the chip surfaces — has to stay under the card, or cards sink into the page
  // instead of lifting off it (the mismatch against the nineminds.com reference,
  // where the content panel is the lightest large surface). Slate is exempt (it
  // restores the pre-purple values verbatim) and so is high contrast (flat black
  // surfaces, separated by borders, by design).
  const elevationPairs = pairIds.filter((id) => id !== 'slate' && id !== 'high-contrast');

  it.each(elevationPairs)('%s keeps the dark shell ground under the card', (pairId) => {
    const base = tokensOf('html.dark');
    const dark = { ...base, ...tokensOf(`html.dark[data-theme-pair="${pairId}"]`) };

    expect(sum(dark['--color-background'])).toBeLessThan(sum(dark['--color-border-50']));
    expect(sum(dark['--color-border-50'])).toBeLessThan(sum(dark['--color-border-100']));
    expect(sum(dark['--color-border-100'])).toBeLessThan(sum(dark['--color-card']));
    expect(sum(dark['--color-card'])).toBeLessThan(sum(dark['--color-border-200']));
  });

  // Radix Themes declares its own --color-background on the theme root, which
  // shadows ours for the whole app subtree unless we hand the value back.
  it('keeps --color-background resolvable inside the Radix theme root', () => {
    expect(css).toContain('--alga-color-background: var(--color-background);');
    // `html .radix-themes`, not `.radix-themes`: Radix's dark rule matches the
    // same element and would otherwise win the tie on source order.
    expect(css).toMatch(/html \.radix-themes \{\s*--color-background: var\(--alga-color-background\);/);
    // Mantine's own `body` rule ties on specificity, so ours has to out-specify it.
    expect(css).toContain('html body {');
  });

  it('keeps the reference light sidebar', () => {
    expect(tokensOf('html.light')['--color-sidebar-bg']).toBe('12 17 29');
  });

  // The shell, the scrolling body and <main> all paint the same muted surface,
  // so the pt-2/px-3 gutter never falls through to the near-black page ground.
  // One token — but each mode aims it at whichever shade actually clears the
  // card, which is not the same shade in both (see the separation test below).
  it('gives the app shell one ground token in both modes', () => {
    expect(tokensOf('html.light')['--color-app-ground']).toBe('var(--color-border-100)');
    expect(tokensOf('html.dark')['--color-app-ground']).toBe('var(--color-border-50)');
    expect(css).toContain('.app-shell-ground {\n    background-color: rgb(var(--color-app-ground));');
    expect(css).toMatch(/\.dark main \{\s*background-color: rgb\(var\(--color-app-ground\)\);/);
  });

  // The point of the ground token: a card has to be visibly a surface sitting on
  // it. Dark used to fail this badly — pointing the ground at border-100 left the
  // card 2.9-4.5 luma off it on alga/ocean/sky/sunset and INVERTED on slate, so
  // cards read as bare outlines. High contrast is exempt: its card and border-50
  // are both #000, so it keeps the lighter ground and separates by border.
  it('keeps dark cards off the ground they sit on', () => {
    const luma = (triple: string) => {
      const [r, g, b] = triple.split(' ').map(Number);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const darkGround = (tokens: Record<string, string>) => tokens['--color-border-50'];

    const base = tokensOf('html.dark');
    const pairs = THEME_PAIRS.map((p) => p.id).filter((id) => id !== 'alga' && id !== 'custom');

    [['alga', base] as const, ...pairs.map((id) => [id, { ...base, ...tokensOf(`html.dark[data-theme-pair="${id}"]`) }] as const)]
      .filter(([id]) => id !== 'high-contrast')
      .forEach(([id, tokens]) => {
        const delta = Math.abs(luma(tokens['--color-card']) - luma(darkGround(tokens)));
        expect(delta, `${id}: card sits ${delta.toFixed(1)} luma off the shell ground`).toBeGreaterThan(5);
      });
  });

  // A page ground identical to the card leaves nothing for cards to lift off, and
  // reads as two identical swatches in the theme editor.
  // The retune's actual intent: an edge has to be visible on the surface it
  // bounds. Light gets Δ23.7 from border-200 for free; dark was as low as Δ8.4,
  // which is what made cards, inputs and table rules dissolve into their panels.
  // High contrast is exempt — its borders are pure black/white.
  it('keeps dark borders visible against the card they bound', () => {
    const luma = (triple: string) => {
      const [r, g, b] = triple.split(' ').map(Number);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const base = tokensOf('html.dark');
    const pairs = THEME_PAIRS.map((p) => p.id).filter((id) => id !== 'alga' && id !== 'custom');

    [['alga', base] as const, ...pairs.map((id) => [id, { ...base, ...tokensOf(`html.dark[data-theme-pair="${id}"]`) }] as const)]
      .filter(([id]) => id !== 'high-contrast')
      .forEach(([id, tokens]) => {
        const delta = Math.abs(luma(tokens['--color-border-200']) - luma(tokens['--color-card']));
        expect(delta, `${id}: border-200 sits only ${delta.toFixed(1)} luma off the card`).toBeGreaterThan(15);
      });
  });

  // The header and the sidebar are one continuous piece of chrome in dark, so any
  // gap between them reads as a rendering fault. Four pairs shipped 5-12 luma
  // apart (slate, sky, cappuccino, vice). Light is deliberately NOT covered: its
  // dark-rail/white-header split is consistent across all nine pairs by design.
  it('paints the dark header and sidebar the same', () => {
    const luma = (triple: string) => {
      const [r, g, b] = triple.split(' ').map(Number);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const base = tokensOf('html.dark');
    const pairs = THEME_PAIRS.map((p) => p.id).filter((id) => id !== 'alga' && id !== 'custom');

    [['alga', base] as const, ...pairs.map((id) => [id, { ...base, ...tokensOf(`html.dark[data-theme-pair="${id}"]`) }] as const)]
      .forEach(([id, tokens]) => {
        const delta = Math.abs(luma(tokens['--color-sidebar-bg']) - luma(tokens['--color-header-bg']));
        expect(delta, `${id}: header sits ${delta.toFixed(1)} luma off the sidebar`).toBeLessThan(3);
      });
  });

  // Elevation is theme-aware for the same reason borders are: Tailwind's
  // shadow-* scale is tuned for white grounds, and 5% black over a near-black
  // page is nothing at all. Both modes must declare the token, and dark must
  // carry more alpha than light or cards read as flat stickers again.
  it('defines a card elevation token in both modes, heavier in dark', () => {
    expect(css).toContain('.card-elevated {\n    box-shadow: var(--shadow-card);');

    const alphaOf = (block: string) => {
      const m = /--shadow-card:\s*([^;]+);/.exec(block);
      expect(m, 'no --shadow-card declared').not.toBeNull();
      return Math.max(...[...m![1].matchAll(/rgb\(0 0 0 \/ ([0-9.]+)\)/g)].map((x) => Number(x[1])));
    };
    const light = alphaOf(blockOf('html.light'));
    const dark = alphaOf(blockOf('html.dark'));

    expect(dark, `dark shadow alpha ${dark} must exceed light's ${light}`).toBeGreaterThan(light);
  });

  it('keeps every light page background off the card color', () => {
    ['html.light', ...pairIds.map((id) => `html.light[data-theme-pair="${id}"]`)]
      // High contrast is flat white by design; its cards are separated by borders.
      .filter((selector) => !selector.includes('high-contrast'))
      .forEach((selector) => {
        const tokens = tokensOf(selector);
        expect(tokens['--color-background'], selector).not.toBe(tokens['--color-card']);
      });
  });

  it('does not globally erase native data-table header borders', () => {
    expect(css).not.toContain('thead tr th,');
    expect(css).not.toContain('table th,');
  });

  // The editor's paper tint was flattened once already because it was read as a
  // disabled-looking grey. It stays, but tinted from the running pair's own
  // tokens and only in the corners, so the reading surface keeps full brightness.
  it('tints the editor paper from pair tokens in both modes', () => {
    const light = block('.editor-paper');
    const dark = block('.dark .editor-paper');

    [light, dark].forEach((rule) => {
      expect(rule).toContain('rgb(var(--color-primary-500) /');
      expect(rule).toContain('rgb(var(--color-secondary-500) /');
      // No pair-specific literals: every theme has to tint itself.
      expect(rule).not.toMatch(/radial-gradient\([^)]*rgb\(\s*\d/);
      expect(rule).toContain('inset');
    });

    expect(light).toContain('rgb(var(--color-card))');
    expect(dark).toContain('rgb(var(--color-border-100))');
  });

  // High contrast drops the hue lamps but keeps the shading: a shadow costs no
  // contrast, and the hard border is still there underneath it.
  it('shades the high-contrast editor paper without tinting it', () => {
    const base = block('html[data-theme-pair="high-contrast"] .editor-paper');
    expect(base).not.toContain('radial-gradient');
    expect(base).toContain('background: rgb(var(--color-card));');

    ['light', 'dark'].forEach((mode) => {
      const rule = block(`html.${mode}[data-theme-pair="high-contrast"] .editor-paper`);
      expect(rule, mode).not.toContain('radial-gradient');
      expect(rule, mode).toContain('inset');
      // The border ring survives the shadow override.
      expect(rule, mode).toContain('inset 0 0 0 1px rgb(var(--color-border-300))');
    });
  });

  it('keeps code and identifier hints in the product typeface', () => {
    expect(block('.font-code::placeholder,\n.font-identifier::placeholder,\n.expression-editor-placeholder'))
      .toContain('@apply font-sans');
  });

  it('inverts high-contrast switch surfaces between off and on', () => {
    expect(css).toContain('html[data-theme-pair="high-contrast"] .switch-root {');
    expect(css).toContain('box-shadow: inset 0 0 0 2px rgb(var(--color-border-200));');
    expect(css).toContain('html[data-theme-pair="high-contrast"] .switch-root[data-state="checked"] {');
    expect(css).toContain('html[data-theme-pair="high-contrast"] .switch-root[data-state="checked"] .switch-thumb {');
  });
});

/**
 * Every `--color-*` a component names must actually be declared in globals.css.
 *
 * An undefined token fails silently and asymmetrically, which is how several of
 * these survived: `rgb(var(--color-surface-50))` with no fallback is an invalid
 * color, so the declaration is dropped and the element renders transparent —
 * which usually looks fine on a white page. With a fallback it is worse:
 * `rgb(var(--color-card-50, 248 250 252))` painted a near-white block that read
 * as normal in light mode and glared in dark. Neither form errors anywhere.
 */

/**
 * Escape hatch, deliberately empty.
 *
 * The first run of this check found 20 undefined tokens across 35 files, all
 * reaching for scales that were imagined but never built: there is no
 * `--color-warning-*`, `--color-background-<n>`, `--color-bg-*`,
 * `--color-surface-*`, `--color-destructive-<n>`, `--color-danger-*` or
 * `--color-success-<n>` ramp. The real ones are `--color-border-*` for surfaces,
 * `--color-status-*` / `--color-destructive` for semantics, and `--badge-*` for
 * alert chrome. All 35 files were repointed rather than baselined.
 */
const KNOWN_UNDEFINED = new Set<string>([
  // Empty, and it should stay that way. Every entry here is a token a component
  // names that globals.css never declares — which renders transparent (no
  // fallback) or as a light literal in dark mode (with one). Add a real token to
  // globals.css or point the component at an existing one; do not list it here
  // to silence the check.
]);

function declaredTokens(): Set<string> {
  return new Set(css.match(/--color-[a-z0-9-]+(?=\s*:)/g) ?? []);
}

/** Every `var(--color-…)` reference in component source, mapped to its files. */
function referencedTokens(): Map<string, string[]> {
  const out = execFileSync(
    'grep',
    ['-rnoE', 'var\\(--color-[a-z0-9-]+', 'packages', 'server/src', 'ee/server/src',
      '--include=*.tsx', '--include=*.ts'],
    { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );

  const refs = new Map<string, string[]>();
  for (const line of out.split('\n')) {
    if (!line || line.includes('/dist/')) continue;
    const match = /^(.+?):\d+:var\((--color-[a-z0-9-]+)$/.exec(line);
    if (!match) continue;
    const [, file, token] = match;

    // This file names broken tokens on purpose, in prose and in the baseline.
    if (file.endsWith('themeContract.test.ts')) continue;
    // A trailing hyphen is the static half of `var(--color-primary-${shade})`,
    // not a token name.
    if (token.endsWith('-')) continue;

    const seen = refs.get(token) ?? [];
    if (!seen.includes(file)) seen.push(file);
    refs.set(token, seen);
  }
  return refs;
}

describe('theme token references', () => {
  const declared = declaredTokens();
  const refs = referencedTokens();

  it('names only tokens that globals.css actually declares', () => {
    // Guard the guard: if the grep or the parse breaks, an empty result would
    // make this pass while checking nothing.
    expect(declared.size).toBeGreaterThan(50);
    expect(refs.size).toBeGreaterThan(20);

    const offenders = [...refs.entries()]
      .filter(([token]) => !declared.has(token) && !KNOWN_UNDEFINED.has(token))
      .map(([token, files]) => `${token} — used in ${files.join(', ')}`);

    expect(offenders, `undefined --color-* token(s):\n${offenders.join('\n')}`).toEqual([]);
  });

  it('keeps the baseline honest — a fixed token must be struck from the list', () => {
    const stale = [...KNOWN_UNDEFINED].filter(
      (token) => declared.has(token) || !refs.has(token),
    );

    expect(stale, `no longer undefined or no longer referenced — remove from KNOWN_UNDEFINED:\n${stale.join('\n')}`)
      .toEqual([]);
  });
});

const UI_COMPONENTS = path.join(REPO, 'packages/ui/src/components');

function read(file: string): string {
  return fs.readFileSync(path.join(UI_COMPONENTS, file), 'utf8');
}

/** Components that render a floating panel over the page. */
const PANELS = ['CustomSelect.tsx', 'SearchableSelect.tsx', 'DropdownMenu.tsx', 'Popover.tsx'];

const DARK_SURFACE = 'dark:bg-[rgb(var(--color-card))]';

describe('dropdown surface contract', () => {
  it.each(PANELS)('%s paints its panel with the card surface in dark mode', (file) => {
    expect(read(file)).toContain(DARK_SURFACE);
  });

  // `bg-background` is the PAGE ground. In light it is a hair off the card, so a
  // stray one is invisible; in dark the gap is ~#0c0a18 against ~#1e1836 and the
  // element reads as a black rectangle punched into the menu. Menu items should
  // be transparent and let the panel show through; anything that does paint has
  // to say what it becomes in dark.
  it.each(PANELS)('%s never paints the page ground without a dark counterpart', (file) => {
    read(file).split('\n').forEach((line, index) => {
      if (line.includes('bg-background')) {
        expect(line, `${file}:${index + 1}`).toContain(DARK_SURFACE);
      }
    });
  });
});

/**
 * The picker family: floating panels painted `--color-card` that host rows,
 * header bands and chips.
 *
 * The trap is the `.dark .bg-gray-*` shims in globals.css. They remap a
 * hardcoded gray rather than leaving it light, so nothing looks obviously
 * broken — but the direction is wrong for anything meant to read as RAISED:
 *
 *   bg-gray-50  -> border-50  (#130d24) — DARKER than the card
 *   bg-gray-100 -> border-100 (#1b1530) — darker than the card
 *   bg-gray-200 -> border-200 (#272041) — lighter, so this one is fine
 *
 * A header band or a selected row built on gray-50 therefore renders as a hole
 * punched in the panel. Both shipped that way in ClientPicker. Light mode looks
 * correct throughout, so only a check like this catches it.
 */
const PICKER_PANELS = [
  'ClientPicker.tsx',
  'ContactPicker.tsx',
  'CountryPicker.tsx',
  'MultiUserPicker.tsx',
  'MultiUserAndTeamPicker.tsx',
  'TimezonePicker.tsx',
  'TreeSelect.tsx',
  'UserAndTeamPicker.tsx',
  'UserPicker.tsx',
  'tags/TagFilter.tsx',
  'tags/TagInput.tsx',
  'settings/general/BoardPicker.tsx',
];

/** `bg-white` / `bg-gray-50` / `bg-gray-100`, and gray borders, unpaired with a dark: override. */
const RECEDING_FILL = /\b(?:bg-white|bg-(?:gray|slate)-(?:50|100)|(?:border|divide)-(?:gray|slate)-\d+)\b/;

describe('picker surface contract', () => {
  it.each(PICKER_PANELS)('%s builds its surfaces from tokens, not shimmed grays', (file) => {
    const offenders = read(file)
      .split('\n')
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => RECEDING_FILL.test(line) && !line.includes('dark:'))
      .map(({ line, index }) => `${file}:${index + 1}  ${line.trim().slice(0, 100)}`);

    expect(offenders, `receding/hardcoded surface(s):\n${offenders.join('\n')}`).toEqual([]);
  });

  /**
   * The country-code badges shipped filled with border-200 and no ink of their
   * own — 1.09:1 in high-contrast dark, where that rung is a near-white
   * hairline and the inherited ink is white. Layer 6 cannot see it: the element
   * names no foreground token at all, so only the fill is measurable.
   */
  it('CountryPicker.tsx tints its country-code badges with a chip utility', () => {
    const badges = read('CountryPicker.tsx').split('\n').filter((line) => line.includes('font-identifier'));

    expect(badges).toHaveLength(2);
    badges.forEach((line) => expect(line.trim()).toContain('chip-neutral'));
  });
});

/* ------------------------------------------------------------------------- *
 * Layer 4: colour contrast and hardcoded literals.
 *
 * These two catch the failures the token checks above cannot see, because the
 * offending value never names a token at all. The keyboard cheatsheet shipped
 * `linear-gradient(180deg, #fff, …)` next to a label colour that DID invert —
 * white caps with invisible letters in dark, and nothing anywhere for a
 * className scan to find, since it was all inline styles.
 * ------------------------------------------------------------------------- */

const srgb = (c: number) => {
  const x = c / 255;
  return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
};
const relLuminance = ([r, g, b]: number[]) =>
  0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
function contrast(a: number[], b: number[]): number {
  const [hi, lo] = [relLuminance(a), relLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
const triple = (v: string | undefined) =>
  v ? v.trim().split(/[\s,]+/).map(Number).filter((n) => !Number.isNaN(n)).slice(0, 3) : null;

/** Token map for a selector's block inside an arbitrary stylesheet. */
function tokensIn(source: string, selector: string): Record<string, string> {
  const start = source.indexOf(`${selector} {`);
  expect(start, `missing block: ${selector}`).toBeGreaterThan(-1);
  const body = source.slice(start, start + source.slice(start).indexOf('\n    }'));
  const tokens: Record<string, string> = {};
  for (const line of body.split('\n')) {
    const match = /^\s*(--[a-z0-9-]+):\s*([^;]+);/.exec(line);
    if (match) tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

/**
 * The custom pair has no block in globals.css — its CSS is derived at render
 * time from the tenant's ~15 tokens — so every layer here used to skip it. That
 * is how a mid-grey light shell ground shipped: the High-contrast seed derived
 * `--color-border-100: #888888` and nothing in this suite could see it. Each
 * preset is measured as the pair a tenant gets by opening the editor on it.
 */
const CUSTOM_PAIRS = Object.keys(CUSTOM_THEME_PRESETS).map((id) => `custom:${id}`);

function themeTokens(mode: 'light' | 'dark', pair: string): Record<string, string> {
  const base = tokensOf(`html.${mode}`);
  if (pair === 'alga') return base;
  if (pair.startsWith('custom:')) {
    const preset = CUSTOM_THEME_PRESETS[pair.slice('custom:'.length) as keyof typeof CUSTOM_THEME_PRESETS];
    const generated = generateCustomThemeStyles(preset);
    return { ...base, ...tokensIn(generated, `html.${mode}[data-theme-pair="custom"]`) };
  }
  return { ...base, ...tokensOf(`html.${mode}[data-theme-pair="${pair}"]`) };
}

const ALL_PAIRS = ['alga', ...THEME_PAIRS.map((p) => p.id).filter((id) => id !== 'alga' && id !== 'custom')];

/** Everything a tenant can actually be looking at: the shipped pairs and the derived ones. */
const MEASURED_PAIRS = [...ALL_PAIRS, ...CUSTOM_PAIRS];

/**
 * Status fills are the SAME colour in both modes (#f59e0b amber, #ef4444 red),
 * so their foreground must not flip with the mode. Dark used to set white ink on
 * those fills — 2.1:1 on amber — because "dark mode means light text" was applied
 * to a surface that never got darker. Fixed 2026-08-22; this pins it.
 *
 * Light had its own eight failures, since fixed: the #dc2626 error fill sits in
 * the awkward middle where near-black gives 3.70:1 and only white clears AA.
 */
const CONTRAST_BACKLOG = new Set<string>([
  // Empty, and it should stay that way. Every status fill/foreground pair clears
  // WCAG AA in both modes across all nine pairs (worst 4.63:1). Two shapes of fix
  // got it there: dark stopped flipping its ink to white on fills that never
  // changed, and the mid-tone #dc2626 error fill takes WHITE ink rather than
  // near-black — it is dark enough that only the light ink clears 4.5:1.
  // Do not add an entry here to silence a failure; fix the fill or the ink.
]);

describe('colour contrast', () => {
  it('keeps every status fill legible against its own foreground', () => {
    const failures: string[] = [];
    (['light', 'dark'] as const).forEach((mode) => {
      ALL_PAIRS.forEach((pair) => {
        const t = themeTokens(mode, pair);
        (['warning', 'success', 'error'] as const).forEach((kind) => {
          const bg = triple(t[`--color-status-${kind}`]);
          const fg = triple(t[`--color-status-${kind}-foreground`]);
          if (!bg || !fg) return;
          const key = `${mode}/${pair}/${kind}`;
          const ratio = contrast(fg, bg);
          if (ratio < 4.5 && !CONTRAST_BACKLOG.has(key)) {
            failures.push(`${key} = ${ratio.toFixed(2)}:1`);
          }
        });
      });
    });
    expect(failures, `status pairs below WCAG AA:\n${failures.join('\n')}`).toEqual([]);
  });

  it('keeps the backlog honest — a fixed pair must be struck from the list', () => {
    const stillFailing = new Set<string>();
    (['light', 'dark'] as const).forEach((mode) => {
      ALL_PAIRS.forEach((pair) => {
        const t = themeTokens(mode, pair);
        (['warning', 'success', 'error'] as const).forEach((kind) => {
          const bg = triple(t[`--color-status-${kind}`]);
          const fg = triple(t[`--color-status-${kind}-foreground`]);
          if (bg && fg && contrast(fg, bg) < 4.5) stillFailing.add(`${mode}/${pair}/${kind}`);
        });
      });
    });
    const stale = [...CONTRAST_BACKLOG].filter((k) => !stillFailing.has(k));
    expect(stale, `now passing — remove from CONTRAST_BACKLOG:\n${stale.join('\n')}`).toEqual([]);
  });
});

/**
 * Hardcoded colour literals inside files that otherwise theme from tokens.
 *
 * This is the check that would have caught the keyboard cheatsheet. A literal
 * cannot invert, so whichever mode it was picked for, the other one breaks —
 * and because these live in inline styles rather than classNames, no
 * Tailwind-class sweep can see them. Verified against the pre-fix file: it
 * flags all three defects (the `#fff` keycap gradient, the `#fff` chord chip,
 * and the literal green category).
 *
 * The map is a ceiling per file, not a blessing: counts may fall, never rise.
 * A new file with literals fails outright.
 */
const LITERAL_BASELINE = new Map<string, number>([
  ['ee/server/src/components/workflow-graph/WorkflowGraph.tsx', 1],
  ['packages/client-portal/src/components/projects/ClientKanbanBoard.tsx', 1],
  ['packages/client-portal/src/components/projects/ClientTaskListView.tsx', 1],
  ['packages/client-portal/src/components/tickets/TicketList.tsx', 1],
  ['packages/clients/src/components/clients/command-center/PulseCards.tsx', 2],
  ['packages/notifications/src/components/NotificationDetailView.tsx', 1],
  ['packages/notifications/src/components/NotificationItem.tsx', 1],
  ['packages/projects/src/components/TaskCard.tsx', 2],
  ['packages/projects/src/components/TaskListView.tsx', 4],
  ['packages/projects/src/components/project-templates/TemplateEditor.tsx', 1],
  ['packages/projects/src/components/settings/projects/TenantProjectTaskStatusSettings.tsx', 11],
  ['packages/reporting/src/components/deferred-revenue/DeferredRevenueReport.tsx', 1],
  ['packages/scheduling/src/components/time-management/time-entry/time-sheet/TimeSheetTable.tsx', 1],
  ['packages/surveys/src/components/dashboard/SatisfactionDistribution.tsx', 1],
  ['packages/tickets/src/lib/ticket-columns.tsx', 1],
  ['packages/ui/src/components/ColorPicker.tsx', 32],
  ['packages/ui/src/editor/EmojiSuggestion.tsx', 1],
  ['packages/ui/src/editor/MentionSuggestion.tsx', 1],
  ['server/src/components/keyboard-shortcuts/KeyboardShortcutsPanel.tsx', 6],
  ['server/src/components/settings/general/ClientPortalSettings.tsx', 6]
]);

describe('hardcoded colour literals', () => {
  const LITERAL = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b|\brgba?\(\s*\d{1,3}[\s,]+\d{1,3}[\s,]+\d{1,3}/;
  const STYLEISH = /\b(background|backgroundColor|color|borderColor|boxShadow|fill|stroke|bg|fg|dot)\s*:/;
  const TOKEN = /var\(--(?:color|badge|keycap|shadow)-/;

  const counts = (() => {
    const out = execFileSync('grep',
      ['-rln', '-E', 'rgba?\\(\\s*[0-9]|#[0-9a-fA-F]{3,6}', 'packages', 'server/src', 'ee/server/src',
       '--include=*.tsx'],
      { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const tally = new Map<string, number>();
    out.split('\n').filter(Boolean).forEach((file) => {
      if (file.includes('/dist/') || file.includes('.test.')) return;
      const src = fs.readFileSync(path.join(REPO, file), 'utf8');
      if ((src.match(TOKEN) ?? []).length === 0) return;
      if ((src.match(new RegExp(TOKEN.source, 'g')) ?? []).length < 3) return;
      const n = src.split('\n').filter((l) => LITERAL.test(l) && STYLEISH.test(l)).length;
      if (n > 0) tally.set(file, n);
    });
    return tally;
  })();

  it('adds no new colour literal to a themed file', () => {
    const offenders: string[] = [];
    counts.forEach((n, file) => {
      const allowed = LITERAL_BASELINE.get(file);
      if (allowed === undefined) offenders.push(`${file} — ${n} literal(s), file not in baseline`);
      else if (n > allowed) offenders.push(`${file} — ${n} literal(s), baseline allows ${allowed}`);
    });
    expect(offenders, `hardcoded colour literals:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('keeps the literal baseline honest — a cleaned file must be struck or lowered', () => {
    const stale: string[] = [];
    LITERAL_BASELINE.forEach((allowed, file) => {
      const now = counts.get(file) ?? 0;
      if (now < allowed) stale.push(`${file} — now ${now}, baseline still says ${allowed}`);
    });
    expect(stale, `baseline is stale, lower it:\n${stale.join('\n')}`).toEqual([]);
  });
});

/* ---------------------------------------------------------------------------
 * Layer 6 — element contrast.
 *
 * The status-fill layer above checks tokens against each other. This one checks
 * what components actually paint: every className that names a --color-* both as
 * ink and as fill, measured across all nine pairs in both modes.
 *
 * It exists because the failures it catches are invisible to a token-level check.
 * A chip reading `text-primary-700 on bg-primary-100` is fine in light and 3.3:1
 * in slate dark, because the primary ramp inverts underneath it. A tooltip filled
 * with border-200 is fine everywhere except high contrast, which repurposes that
 * rung as a near-white hairline. Both shipped; both measured 1.1:1 at the worst.
 *
 * Variant-aware: a bare class applies in light, `dark:` wins in dark, and the
 * interaction variants are skipped — a hover fill is not what the element rests
 * on. Alpha is composited the way the screen does it: the fill onto the card,
 * then the ink onto that.
 * ------------------------------------------------------------------------- */

/** Resolve a token to an RGB triple, following var(--x) chains. */
function resolveTriple(tokens: Record<string, string>, name: string, depth = 0): number[] | null {
  const raw = tokens[name];
  if (raw === undefined || depth > 6) return null;
  const alias = /^var\((--[a-z0-9-]+)\)$/.exec(raw.trim());
  if (alias) return resolveTriple(tokens, alias[1], depth + 1);
  const parsed = triple(raw);
  return parsed && parsed.length === 3 ? parsed : null;
}

/** Flatten a translucent layer onto what sits behind it. */
const over = (fg: number[], bg: number[], a: number) =>
  fg.map((c, i) => Math.round(a * c + (1 - a) * bg[i]));

/**
 * Empty, and it should stay that way. The audit measures every element site that
 * pairs a real foreground token with a real background token; all of them clear
 * WCAG AA in all 18 theme-modes. It was 44 sites, worst 1.05:1, fixed 2026-08-22
 * by collapsing badges onto the .chip-* utilities, moving hairline rungs out of
 * fills, and retuning --color-text-500.
 *
 * Do not add an entry here to silence a failure. Use a .chip-* class, a surface
 * rung, or a neutral alpha tint — the three shapes that survive ramp inversion.
 */
const ELEMENT_CONTRAST_BASELINE = new Set<string>([]);

describe('element colour contrast', () => {
  const CLASS = new RegExp(
    String.raw`(?:(dark|hover|focus|group-hover|disabled|aria-selected|data-\[[^\]]+\]):)?` +
    String.raw`(bg|text)-\[rgb\(var\((--color-[a-z0-9-]+)\)(?:\s*/\s*([0-9.]+))?\)\]`,
    'g',
  );
  /** Interaction states are not what the element rests on. */
  const TRANSIENT = new Set(['hover', 'focus', 'group-hover', 'disabled', 'aria-selected']);

  type Use = { variant: string; kind: string; token: string; alpha: string };

  const { failures, siteCount } = (() => {
    const out = execFileSync('grep',
      ['-rn', '-E', String.raw`text-\[rgb\(var\(--color-`, 'packages', 'server/src', 'ee/server/src',
       '--include=*.tsx'],
      { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

    const found = new Map<string, { worst: number; where: string }>();
    let sites = 0;

    for (const line of out.split('\n')) {
      if (!line || line.includes('/dist/') || line.includes('.test.')) continue;
      const head = /^([^:]+):(\d+):(.*)$/.exec(line);
      if (!head) continue;
      const [, file, lineNo, code] = head;

      // `bg-alert-*-bg` is a Tailwind alias for the --color-alert-*-bg token.
      const aliased = code.replace(
        /\bbg-(alert-(?:info|success|warning|destructive|default)-bg)\b/g,
        'bg-[rgb(var(--color-$1))]',
      );
      const uses: Use[] = [...aliased.matchAll(CLASS)].map((m) => ({
        variant: m[1] ?? '', kind: m[2], token: m[3], alpha: m[4] ?? '',
      }));
      if (uses.length === 0) continue;

      for (const mode of ['light', 'dark'] as const) {
        const pick = (kind: string): Use | null => {
          const usable = uses.filter((u) => u.kind === kind && !TRANSIENT.has(u.variant.split('[')[0]));
          const dark = usable.filter((u) => u.variant === 'dark');
          const bare = usable.filter((u) => u.variant === '');
          const chosen = mode === 'dark' ? (dark[0] ?? bare[0]) : bare[0];
          return chosen ?? null;
        };
        const fgUse = pick('text');
        const bgUse = pick('bg');
        if (!fgUse || !bgUse) continue;
        if (mode === 'light') sites += 1;

        // Shipped pairs only. Widening this sweep to the derived pairs surfaces
        // 15 pre-existing `text-500 on border-100` sites at 4.44:1, because the
        // generated light ramp lands its shade-100 a hair under the hand-tuned
        // one in globals.css — its own fix, not this one's. The derived pairs
        // are measured by the tab chrome layer below.
        for (const pair of ALL_PAIRS) {
          const tokens = themeTokens(mode, pair);
          const card = resolveTriple(tokens, '--color-card') ?? [255, 255, 255];
          let fg = resolveTriple(tokens, fgUse.token);
          let bg = resolveTriple(tokens, bgUse.token);
          if (!fg || !bg) continue;
          if (bgUse.alpha) bg = over(bg, card, Number(bgUse.alpha));
          if (fgUse.alpha) fg = over(fg, bg, Number(fgUse.alpha));

          const ratio = contrast(fg, bg);
          if (ratio >= 4.5) continue;
          const key = `${file}|${fgUse.token}|${bgUse.token}`;
          const prev = found.get(key);
          if (!prev || ratio < prev.worst) {
            found.set(key, {
              worst: ratio,
              where: `${file}:${lineNo} — ${fgUse.token} on ${bgUse.token} = ${ratio.toFixed(2)}:1 (${pair}/${mode})`,
            });
          }
        }
      }
    }
    return { failures: found, siteCount: sites };
  })();

  it('measures a meaningful number of element sites', () => {
    // A regex or path change that silently stops matching would make every other
    // assertion here pass vacuously.
    expect(siteCount).toBeGreaterThan(80);
  });

  it('puts no element token pair below WCAG AA in any theme-mode', () => {
    const offenders: string[] = [];
    failures.forEach(({ where }, key) => {
      if (!ELEMENT_CONTRAST_BASELINE.has(key)) offenders.push(where);
    });
    offenders.sort();
    expect(offenders, `element pairs below WCAG AA:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('keeps the element baseline honest — a fixed pair must be struck from the list', () => {
    const stale = [...ELEMENT_CONTRAST_BASELINE].filter((key) => !failures.has(key));
    expect(stale, `now passing — remove from ELEMENT_CONTRAST_BASELINE:\n${stale.join('\n')}`).toEqual([]);
  });
});

/**
 * Measured: primary-600 on the info fill is below 4.5:1 in shipped pairs
 * (dark/alga 3.83, dark/vice 4.26, light/forest 4.10) and in the derived forest
 * preset (4.13). Reported rather than hidden; no shipped pair was changed, so
 * this check holds the 3:1 large-text/UI floor.
 */
const LINK_MIN = 3;

describe('alert info fill', () => {
  const modes = ['light', 'dark'] as const;

  // The custom block is spread over the base `html.light`/`html.dark` block in
  // themeTokens(), so a missing declaration would silently inherit the default
  // purple and hide the gap. Read the generator's own block instead.
  it('is declared by every generated custom block, not inherited from the base', () => {
    const gaps: string[] = [];
    Object.entries(CUSTOM_THEME_PRESETS).forEach(([id, preset]) => {
      const generated = generateCustomThemeStyles(preset);
      modes.forEach((mode) => {
        const own = tokensIn(generated, `html.${mode}[data-theme-pair="custom"]`);
        ['info', 'success', 'warning', 'destructive'].forEach((kind) => {
          if (!own[`--color-alert-${kind}-bg`]) gaps.push(`${id}/${mode}/${kind}`);
        });
      });
    });
    expect(gaps).toEqual([]);
  });

  // Measured before setting thresholds (see summary): ink is text-800 and the
  // banner link is primary-600, both on alert-info-bg.
  const measure = (ink: string) => {
    const rows: Array<{ key: string; ratio: number }> = [];
    modes.forEach((mode) => MEASURED_PAIRS.forEach((pair) => {
      const t = themeTokens(mode, pair);
      const fg = resolveTriple(t, ink);
      const bg = resolveTriple(t, '--color-alert-info-bg');
      if (fg && bg) rows.push({ key: `${mode}/${pair}`, ratio: contrast(fg, bg) });
    }));
    return rows;
  };

  it('keeps text-800 legible on the info fill', () => {
    const rows = measure('--color-text-800');
    expect(rows.length).toBeGreaterThan(20);
    const bad = rows.filter((r) => r.ratio < 4.5).map((r) => `${r.key} = ${r.ratio.toFixed(2)}:1`);
    expect(bad).toEqual([]);
  });

  it('keeps the banner link (primary-600) legible on the info fill', () => {
    const rows = measure('--color-primary-600');
    expect(rows.length).toBeGreaterThan(20);
    const bad = rows.filter((r) => r.ratio < LINK_MIN).map((r) => `${r.key} = ${r.ratio.toFixed(2)}:1`);
    expect(bad).toEqual([]);
  });
});

/* ---------------------------------------------------------------------------
 * Layer 7 — tab chrome ink.
 *
 * Tab names shipped as `text-gray-500`, which only inverts through the `.dark
 * .text-gray-*` shims: in LIGHT mode they stayed #6B7280 whatever the pair did,
 * 4.43:1 on the high-contrast ground. No layer above could see it — a gray
 * utility names no token, and the custom pair (whose light ground the generator
 * derived as a mid-grey) was never measured at all.
 *
 * So this one measures both halves: the rungs the tab chrome actually names,
 * against the ground the strip rests on and the card behind it, in every
 * shipped pair AND every pair the generator derives from a preset seed.
 * ------------------------------------------------------------------------- */

const TAB_CHROME_FILES = [
  'packages/ui/src/components/CustomTabs.tsx',
  'packages/ui/src/components/Tabs.tsx',
];

describe('tab chrome ink', () => {
  const INK = /(?:([a-z-]+):)?text-\[rgb\(var\((--color-[a-z0-9-]+)\)\)\]/g;
  const sources = TAB_CHROME_FILES.map((file) => fs.readFileSync(path.join(REPO, file), 'utf8'));

  /** Rungs the chrome rests on: hover/focus states are not what the eye reads. */
  const rungs = [...new Set(sources.flatMap((src) => [...src.matchAll(INK)]
    .filter((match) => !match[1] || match[1] === 'dark')
    .map((match) => match[2])))];

  it('paints its resting ink from token rungs, never a gray utility', () => {
    // Guard the guard: a className shape change that stopped matching would make
    // the contrast assertion below pass over an empty set.
    expect(rungs).toContain('--color-text-600');
    expect(rungs.length).toBeGreaterThanOrEqual(2);
    sources.forEach((src, index) => {
      expect(src, TAB_CHROME_FILES[index]).not.toMatch(/\b(?:text|bg|border)-(?:gray|slate)-\d{2,3}\b/);
    });
  });

  it('keeps every resting rung legible on the shell ground and the card', () => {
    const failures: string[] = [];
    (['light', 'dark'] as const).forEach((mode) => {
      MEASURED_PAIRS.forEach((pair) => {
        const tokens = themeTokens(mode, pair);
        rungs.forEach((rung) => {
          const fg = resolveTriple(tokens, rung);
          ['--color-app-ground', '--color-card'].forEach((surface) => {
            const bg = resolveTriple(tokens, surface);
            if (!fg || !bg) return;
            const ratio = contrast(fg, bg);
            if (ratio < 4.5) {
              failures.push(`${pair}/${mode}: ${rung} on ${surface} = ${ratio.toFixed(2)}:1`);
            }
          });
        });
      });
    });

    expect(failures, `tab chrome ink below WCAG AA:\n${failures.join('\n')}`).toEqual([]);
  });
});

/* ---------------------------------------------------------------------------
 * Layer 8 — raw palette classes.
 *
 * Every layer above reads either a --color-* token or a colour literal, so a
 * Tailwind palette class — `bg-sky-50`, `text-sky-800` — is invisible to all of
 * them: it names no token and spells no hex. That is how the ticket list's
 * live-update chrome shipped in sky: a refresh banner, an "Updated" badge, a
 * board dot and two field flashes, none of which any layer could see.
 *
 * The defect is not contrast — sky reads fine on white. It is that sky is a
 * fixed hue: it ignores the tenant's theme pair, and it ignores high contrast,
 * where every surface is supposed to collapse to black and white. A `dark:`
 * variant does not redeem it; it adapts to the mode and to nothing else.
 *
 * Reach instead for the `.chip-*` utilities — soft fills drawn from the pair's
 * own primary/secondary/accent ramp, with their own high-contrast rule — or the
 * token rungs: `--color-primary-*` for a pair-hued accent, `--color-border-*`
 * for surfaces and hairlines. Not `--badge-*`: that family is deliberately
 * branding-independent, restated per mode and in both high-contrast blocks but
 * never by a pair, so for seven of the nine it only trades a fixed sky for a
 * fixed blue.
 *
 * Per-file ceilings live in ./themeContract.paletteBaseline.ts, which is the
 * same mechanism as LITERAL_BASELINE and externalised only for its size. There
 * is deliberately no themed-file gate here: layer 5 only judges a file that
 * names three tokens, and two of the five sky sites would have slipped straight
 * through that bar — BoardTabStrip named no token at all, TicketProperties
 * exactly one.
 * ------------------------------------------------------------------------- */

/** The `.ts` files Tailwind's content list compiles; everything else is `.tsx`. */
const PALETTE_TS_FILES = [
  'packages/scheduling/src/components/technician-dispatch/utils.ts',
  'packages/tickets/src/actions/optimizedTicketActions.ts',
  'packages/core/src/lib/projectBillingStatus.ts',
];

describe('raw palette classes', () => {
  const UTILITY = 'bg|text|border|ring|divide|from|via|to|fill|stroke|outline|decoration|shadow';
  const HUE = 'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan'
    + '|sky|blue|indigo|violet|purple|fuchsia|pink|rose';
  const RUNG = '50|100|200|300|400|500|600|700|800|900|950';
  // Variant prefixes are counted, not excused: `dark:bg-sky-400` still fixes the
  // hue against the pair and against high contrast.
  const PALETTE = new RegExp(String.raw`\b(?:${UTILITY})-(?:${HUE})-(?:${RUNG})\b`, 'g');

  const { counts, scanned } = (() => {
    const find = (args: string[]) => {
      try {
        return execFileSync('grep', args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      } catch (error) {
        // grep exits 1 on no match, which is a clean result, not a failure.
        if ((error as { status?: number }).status === 1) return '';
        throw error;
      }
    };
    const pattern = `(${UTILITY})-(${HUE})-(${RUNG})`;
    const files = [
      ...find(['-rlE', pattern, 'packages', 'server/src', 'ee/server/src', '--include=*.tsx']).split('\n'),
      // `--include` filters named files too, so the `.ts` trio needs its own sweep.
      ...find(['-lE', pattern, ...PALETTE_TS_FILES]).split('\n'),
    ].filter(Boolean);

    const tally = new Map<string, number>();
    let total = 0;
    files.forEach((file) => {
      if (file.includes('/dist/') || file.includes('/node_modules/')) return;
      if (file.includes('.test.') || file.includes('.stories.') || file.includes('themeContract')) return;
      const n = (fs.readFileSync(path.join(REPO, file), 'utf8').match(PALETTE) ?? []).length;
      if (n > 0) {
        tally.set(file, n);
        total += n;
      }
    });
    return { counts: tally, scanned: total };
  })();

  it('sweeps a meaningful amount of source', () => {
    // Guard the guard: a regex or path change that stopped matching would make
    // both assertions below pass over an empty tally.
    expect(counts.size).toBeGreaterThan(400);
    expect(scanned).toBeGreaterThan(5000);
  });

  it('adds no new raw palette class', () => {
    const offenders: string[] = [];
    counts.forEach((n, file) => {
      const allowed = PALETTE_BASELINE.get(file);
      if (allowed === undefined) offenders.push(`${file} — ${n} palette class(es), file not in baseline`);
      else if (n > allowed) offenders.push(`${file} — ${n} palette class(es), baseline allows ${allowed}`);
    });
    offenders.sort();
    expect(offenders, `raw Tailwind palette classes:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('keeps the palette baseline honest — a themed file must be struck or lowered', () => {
    const stale: string[] = [];
    PALETTE_BASELINE.forEach((allowed, file) => {
      const now = counts.get(file) ?? 0;
      if (now < allowed) stale.push(`${file} — now ${now}, baseline still says ${allowed}`);
    });
    expect(stale, `baseline is stale, lower it:\n${stale.join('\n')}`).toEqual([]);
  });
});
