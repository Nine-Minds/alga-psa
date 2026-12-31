# Theme info surfaces and invoice preview readability: plan

Card: 8910a870-2d60-4dc4-a9b4-e50f153af607 · PSA ticket alga-2026-0003721
Branch: `codex/seattle-8910a870-2d60-4dc4-a9b4-e50f153af607`

## Problem

A user on a dark green theme sees purple info surfaces in several places, and an
unreadable invoice preview in the Contract Simulator:

1. **Responsive table banner** (`1 column hidden. Show all` / `Showing all columns… Show less`),
   for example a client's Tickets tab.
2. **Create New Contract → Purchase Order**: the PO enforcement note and the Contract Summary.
3. **Contract Line Configuration** for a fixed-fee line: the "About service rates below" notice.
4. **Contract Simulator → simulated invoice → Preview invoice layout**: company name, address,
   From block, Description header and service rows render with dark ink on the dark card.

## Root causes

### A. Cases 1–3: the custom theme never sets the info surface token

All three surfaces use the shared `Alert` `info` variant:

- `packages/ui/src/components/DataTable.tsx:849` (Show less state) and `:864` (Show all state)
- `packages/billing/src/components/billing-dashboard/contracts/wizard-steps/ContractBasicsStep.tsx:797`
  (PO note) and `:873` (Contract Summary)
- `packages/billing/src/components/billing-dashboard/contracts/ContractLines.tsx:2247`
  (fixed-fee service rate notice)

The variant is defined in `packages/ui/src/components/Alert.tsx:19-20`:

```
border-primary-500 text-[rgb(var(--color-text-800))] [&>svg]:text-primary-500 bg-alert-info-bg
```

Border, icon, text and the link inside the banner (`text-[rgb(var(--color-primary-600))]`,
`DataTable.tsx:858`/`:878`) all read theme ramp tokens. Only the fill reads a dedicated token,
`--color-alert-info-bg` (Tailwind alias in `server/tailwind.config.ts:176`).

That token is declared in `server/src/app/globals.css` for the default pair and for every shipped
pair. In almost every pair it equals that pair's `--color-primary-50`:

| Block | `--color-alert-info-bg` | `--color-primary-50` |
| --- | --- | --- |
| `html.dark` (default Alga, `globals.css:609`) | `49 32 92` (purple, tuned up for the lifted card) | `34 23 67` |
| `html.light` (`:805`) | `246 240 254` | `246 240 254` |
| `html.dark[data-theme-pair="forest"]` (`:1738`) | `18 48 33` | `18 48 33` |
| `html.light[data-theme-pair="forest"]` (`:1627`) | `232 245 236` | `232 245 236` |
| Ocean, Sky, Sunset, Cappuccino, Vice (both modes) | = `primary-50` | |
| Slate dark (`:1060`), High contrast (`:2074`, `:2214`) | hand-tuned exceptions | |

**Forest itself is correct.** In Forest dark mode the banner computes to `rgb(18 48 33)`.

The **custom** pair is different. Its CSS is generated at render time by
`modeBlock()` in `packages/tenancy/src/lib/customTheme.ts:566-655` and injected by
`server/src/app/layout.tsx:227-245` (and live by `AppearanceSettings.tsx:198`). The generated block
declares the background, card, border, text, primary/secondary/accent ramps, table rows, sidebar,
header and submenu. It **does not declare any `--color-alert-*-bg`**. Under
`html.dark[data-theme-pair="custom"]` the token falls through to the base `html.dark` block, so the
fill is the default purple `49 32 92` (`#31205c`). Under `html.light` the fill is the default light
lavender `246 240 254`. Meanwhile the border, icon and link follow the custom green primary. The
reported screenshot shows exactly this: a green 1px border and green "Show all" link on a `#31205c`
fill.

The editor seeds custom themes from the predefined pairs (`customTheme.ts:44-50`: "choose Forest,
tweak two greens"). So "a dark green theme" is most likely a custom pair seeded from Forest. A
quick probe confirms it: generating the Forest preset gives a dark `--color-primary-50` of
`7 49 22` (green) and no `--color-alert-info-bg`.

The theme contract test can't see the gap. `themeTokens()` in
`server/src/test/unit/app/themeContract.test.ts:572-580` measures custom presets by spreading the
generated tokens **over the base `html.<mode>` block**, so the inherited purple looks like a declared
value. Its contrast is still fine, so nothing fails. Layer 6 (element contrast, `:768`) only matches
`bg-[rgb(var(--color-…))]` literals, so it never sees the `bg-alert-info-bg` alias used by `Alert`.

There's a secondary leak of the same kind on the client portal:
`packages/tenancy/src/lib/generateBrandingStyles.ts:85-96, 266-289`. Portal branding overrides
`--color-primary-*` (with `!important`) but not `--color-alert-info-bg`. A branded portal therefore
keeps the pair's info fill under the brand's border and link. This wasn't reported, but it's the
same defect.

### B. Case 4: the simulator renders the invoice fragment without its paper

`ee/server/src/components/billing/simulator/SimulatedInvoiceDetail.tsx:292-295` (Preview invoice
layout) and `:364-367` (Preview issued invoice) render
`<TemplateRenderer template invoiceData />` directly inside the themed card.

`TemplateRenderer` (`packages/billing/src/components/billing-dashboard/TemplateRenderer.tsx:180-187`)
returns the server fragment as `<style>{css}</style><div dangerouslySetInnerHTML>`. The fragment
comes from the same seam the PDF uses (`packages/billing/src/actions/invoiceTemplates.ts:483`,
`renderEvaluatedTemplateAst`). Its base CSS
(`packages/billing/src/lib/invoice-template-ast/react-renderer.tsx:650-656`) fixes ink for print:
`.invoice-template-root { color: #111827 }`, with light table rules (`#e5e7eb`, `#f3f4f6`) and
template class colours. Section backgrounds are transparent (`react-renderer.tsx:206-228`). The
document assumes a white sheet.

Every other caller supplies that sheet. `InvoicePreviewPanel.tsx:1387-1404` uses
`fallbackWrapper` → `PaperInvoice`, `InvoiceTemplateManager.tsx:93-95` uses `PaperInvoice`,
`ClientInvoicePreview.tsx:159` uses `PaperInvoice`, and the paginated path uses the
`PreviewSheetFrame` iframe. `PaperInvoice.module.css:13` paints `.paper { background-color: white }`.
The simulator is the only caller without a sheet, so near-black ink lands on Forest's
`rgb(18 31 23)` card. Light mode looks acceptable only because the card happens to be white.

This isn't a print or export problem. PDF and print render the same HTML in their own document,
with no app theme around it.

## Design

### Principle

Fix the token at the theme layer, once, so every `Alert info` (and any future consumer of
`--color-alert-info-bg`) follows the active pair. Don't touch the three screens, the `Alert`
variant, or the default pair's hand-tuned values. For the invoice, keep the template's colours
exactly as authored and give the preview the paper it was designed for. Don't recolour the
document to match the app.

### Change 1: the custom theme generator emits alert fills (primary fix for cases 1–3)

File: `packages/tenancy/src/lib/customTheme.ts`, `modeBlock()`.

- Emit `--color-alert-info-bg: <primaryRamp[50]>` in both modes. This is the convention every shipped
  pair follows, and the generated `primary-50` already tracks the shipped value for each preset
  (Forest dark: generated `7 49 22` vs shipped `18 48 33`; Ocean/Sky/Vice dark identical).
- Guard the dark mode, the case the default pair had to hand-tune ("stays legible on the lifted
  card"). If the fill is not distinguishable from `card` (brightness delta below a small threshold;
  mirror the `brightness()` helper already in `modeBlock`), use `mix(card, primary, ~0.18)` instead.
  Light mode needs no guard because `primary-50` is always a tint below white. The High-contrast
  seed is the case that trips it: its `primary-50` is grey `35 35 35` on a black card. Grey is
  acceptable there because the HC pair already relies on the border.
- Also emit `--color-alert-success-bg`, `--color-alert-warning-bg` and `--color-alert-destructive-bg`
  as `mix(card, status colour, k)` (dark ≈ 0.18, light ≈ 0.08). This keeps them sitting on the
  custom card instead of the default-purple pair's tuned tints. It's optional but recommended: same
  defect class, same function. If the reviewer wants a minimal diff, ship info-only and note the rest.
- Keep `--color-alert-default-bg` as is. The base declares `var(--color-border-50)`, which already
  resolves against the custom ramp on the same `html` element.

The generated CSS is rebuilt from stored tokens on every render (`layout.tsx:224-229`,
`tenantTheme.ts:50-54` never trusts the cached copy). Saved custom themes pick the fix up with **no
data migration**. Live theme switching already works because the editor re-injects the generated
`<style>` and flips `data-theme-pair`. All alert parts are CSS variables, so they repaint together.

### Change 2: portal branding carries the info fill with its primary

File: `packages/tenancy/src/lib/generateBrandingStyles.ts`, `paletteVars('primary', …)` call sites.

When a primary brand colour is present, add `--color-alert-info-bg` (same `!important`) to the
`:root` body using `shades[50]`, and to the `html.dark` body using the inverted `shades[50]`
(= `shades[900]`). Secondary-only branding leaves it alone. MSP output stays `''` (`surface: 'msp'`
early return is unchanged).

### Change 3: the simulator previews sit on paper (case 4)

File: `ee/server/src/components/billing/simulator/SimulatedInvoiceDetail.tsx`.

Wrap both `TemplateRenderer` uses (`:292` and `:364`) in `PaperInvoice` from
`@alga-psa/billing/components`, passing `templateAst={template.templateAst ?? null}` so the sheet
takes the template's page size and margins. That's what `InvoiceTemplateManager` already does.

- `PaperInvoice` paints a fixed white `.paper` (a CSS module class, so the `.dark .bg-white`
  remap in `globals.css:197` doesn't reach it). The template's own ink, borders and class colours
  render exactly as in the PDF.
- The sheet is page-width (Letter ≈ 816 px) and the simulator column is narrower.
  `.paperContainer` already has `overflow-x: auto`, so the sheet scrolls horizontally inside the
  `<details>`. If design prefers fit-to-width, add a wrapper with `zoom` computed from the container
  width, as `InvoicePreviewPanel` does with `scale`. Don't pick the `paginated` /
  `PreviewSheetFrame` route here: it costs a headless chunking pass per expand, and a simulation can
  expand many periods.
- Don't change `TemplateRenderer`, `react-renderer.tsx` base CSS, `PaperInvoice.module.css`, or any
  PDF/print path. The fix is purely the missing frame at this one call site.

### What NOT to change

- `Alert.tsx` variant classes, `DataTable.tsx`, `ContractBasicsStep.tsx`, `ContractLines.tsx`. They
  are correct; per-screen `className` overrides would fork the info surface.
- Shipped pair blocks in `globals.css`, including the default dark `49 32 92`, Slate dark
  `20 30 60` and High contrast. They are intended and pinned by tests (for example, "slate dark
  restores the pre-purple dark palette verbatim").
- Invoice template CSS, the AST renderer, PDF generation, print styles. The template's look is the
  customer's document.
- Show all / Show less behaviour and the persisted `showAllColumns` state (`DataTable.tsx:420`).
  This is visual only.
- The duplicate icon in the DataTable banner (Alert's `Info` plus the inline lightning SVG) is
  unrelated. Leave it.

## Edge cases

- **Dialogs and drawers.** The client Tickets tab in the report is inside a drawer, and Create
  Contract is a dialog. Tokens live on `html` and cascade into portals, so no per-dialog work is
  needed. Verify computed `background-color` inside the dialog anyway, since the card asks for it.
- **Nested panels.** The fixed-fee notice sits inside the expanded line editor on `card`/`border-50`
  wells. In dark mode `primary-50` must stay distinguishable from both, which the guard in Change 1
  handles. Check visually on Forest-custom and Vice-custom.
- **Both banner states.** "N columns hidden. Show all" and "Showing all columns… Show less" are two
  separate `Alert` instances, so check both after toggling, plus the 1 vs N column plural.
- **High contrast custom seed.** The fill may be grey or black. The border carries the shape. Run the
  contrast check.
- **Branded client portal** (Change 2) in light and dark, with and without `portalFollowsTheme`.
- **Simulator light mode.** Paper on a white card: the sheet's shadow and container tint still
  separate it, and nothing regresses.
- **Template with its own background colours** (section or class `backgroundColor`). They render on
  white exactly as in the PDF.

## Tests

Automated (vitest):

1. `packages/tenancy/src/lib/customTheme.test.ts` → `generateCustomThemeStyles`:
   - Every preset, in both modes, declares `--color-alert-info-bg` (and the other alert fills if
     Change 1's optional part ships).
   - Light mode: `alert-info-bg === primary-50`. Dark mode: equals `primary-50`, or the guarded mix,
     and its brightness differs from `card`.
   - Forest preset dark: the info fill is green-dominant (`g > r && g > b`). That's a regression pin
     for this card.
2. `server/src/test/unit/app/themeContract.test.ts`:
   - Layer 1: every shipped pair block declares `--color-alert-info-bg`, and the custom generator
     declares it **in its own block**. Assert against `tokensIn(generated, …)` before the base
     spread, so inheritance can't hide a gap again.
   - Layer 4/6 style: across `MEASURED_PAIRS` × modes, `text-800` on `alert-info-bg` ≥ 4.5:1, and
     `primary-600` (banner link) on `alert-info-bg` ≥ 4.5:1 (≥ 3:1 if a pair is already below; check
     and report before choosing). Add `bg-alert-*-bg` as a known alias so the element layer measures
     `Alert`.
3. `packages/tenancy/src/lib/generateBrandingStyles.test.ts`: primary branding emits
   `--color-alert-info-bg` in `:root` and `html.dark`. Secondary-only and `surface: 'msp'` don't.
4. `ee/server/src/__tests__/unit/contractSimulator.resultsComponents.test.tsx` (or a sibling):
   rendering `SimulatedInvoiceDetail` with a template places the preview inside
   `[data-automation-id="paper-invoice-sheet"]` for both the simulated and issued previews.

Run: `npx vitest run packages/tenancy/src/lib/customTheme.test.ts packages/tenancy/src/lib/generateBrandingStyles.test.ts`
plus `cd server && npx vitest run src/test/unit/app/themeContract.test.ts`, the EE simulator unit tests
and existing `PaperInvoice` / `InvoicePreviewPanel` tests.

## Manual verification (review stack, Forest first)

Run `~/.local/bin/alga-workspace-source check` and record the verified revision.

1. **Reproduce "before" on main.** Set Settings → General → Appearance to a **custom** theme seeded
   from Forest, in dark mode. First confirm stock Forest dark already shows a green banner
   (computed `rgb(18, 48, 33)`) and record that. On the custom pair, capture:
   - the client Tickets tab narrowed until a column hides (Show all state);
   - the same table after Show all (Show less state);
   - a second responsive table (for example the Contracts list or the Invoices table);
   - Create New Contract (client, name, start date) → Purchase Order note and Contract Summary;
   - Contract Line Configuration, fixed-fee line with services → "About service rates below";
   - Contract Simulator → simulated invoice with a template → Preview invoice layout (and Preview
     issued invoice if a replay is available).
   In DevTools record `getComputedStyle(el).backgroundColor` and
   `getComputedStyle(document.documentElement).getPropertyValue('--color-alert-info-bg')` for each
   banner, plus `document.documentElement.dataset.themePair`.
2. **After.** Repeat on the branch and capture the same views and values. The fill should be the
   custom `primary-50` (green), with border, icon, text and link unchanged.
3. **Switch with views open.** Without reloading, change mode (light/dark/system) and pair (Alga
   default, Forest, Vice, High contrast, custom). Background, border, icon, text and link should
   change together. Default Alga dark should still compute `rgb(49, 32, 92)`, and default light
   `rgb(246, 240, 254)`.
4. **Show all / Show less** toggles in both directions on both tables. The persisted state survives
   reload.
5. **Contrast.** Spot-check the text and link on the fill with a contrast checker in each pair and
   mode, and record the worst ratio.
6. **Invoice.** In dark and light, the preview shows the white sheet with legible company name,
   address, From block, Description header and line items. It should match the template as seen in
   Billing → Invoice Templates.
7. **Print/export regression.** For the same template and an existing invoice, download the PDF and
   use the invoice print view before and after the change. Compare visually, or with `pdftotext` plus
   a pixel diff of page 1. There should be no differences. Changes 1–3 touch no file in the PDF path.
8. **Portal (Change 2).** Branded client portal, Billing → invoice preview or any info alert, in
   light and dark.

Attach before/after screenshots for all four reported examples to the card, with the revision.

## Rollout and risks

- **Scope of visual change.** Only tenants on the custom pair, and on branded portals, see different
  alert fills. Shipped pairs are byte-identical. No migration and no feature flag are needed, because
  generated CSS is rebuilt from tokens on render.
- **Dark guard threshold.** A badly chosen threshold could make the info fill indistinguishable from
  the card for an exotic custom palette. The unit test across presets plus the contrast assertion
  bounds this. Tenants can still adjust their primary.
- **Paper width in the simulator.** A page-width sheet in a narrow column scrolls horizontally.
  That's acceptable and matches the template manager. Fit-to-width zoom is an optional follow-up.
- **Theme contract snapshot/baselines.** Adding alias awareness to layer 6 may surface other
  `bg-alert-*` sites that fail contrast in some pair. Triage them; don't baseline silently.
- **Open question.** Confirm with the reporter that their tenant is on a custom pair
  (`html[data-theme-pair]`). If they are on stock Forest and still see purple, a stale cached
  stylesheet or a different build is involved. Capture `--color-alert-info-bg` from their browser
  before closing.

## Files to change (summary)

| File | Change |
| --- | --- |
| `packages/tenancy/src/lib/customTheme.ts` | `modeBlock()` emits `--color-alert-info-bg` (+ optional success/warning/destructive fills) |
| `packages/tenancy/src/lib/generateBrandingStyles.ts` | primary palette also sets `--color-alert-info-bg` (light and dark) |
| `ee/server/src/components/billing/simulator/SimulatedInvoiceDetail.tsx` | wrap both `TemplateRenderer` previews in `PaperInvoice` |
| `packages/tenancy/src/lib/customTheme.test.ts` | alert token presence, value and Forest pin |
| `packages/tenancy/src/lib/generateBrandingStyles.test.ts` | branded info fill |
| `server/src/test/unit/app/themeContract.test.ts` | own-block declaration check; alert fill contrast; `bg-alert-*` alias |
| `ee/server/src/__tests__/unit/contractSimulator.*.test.tsx` | preview sits in the paper sheet |
