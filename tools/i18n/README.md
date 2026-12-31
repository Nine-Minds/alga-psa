# Translation QA tooling

This directory contains locale-agnostic QA tools for the supported translated locales: `de`, `es`, `fr`, `it`, `nl`, `pl`, and `pt`. English is the source of truth; the `xx` and `yy` pseudo-locales are intentionally excluded. Every locale uses a directory matching its language code.

`locales.registry.json` maps each locale to its QA directory, glossary, review ledger, and BCP 47 dialect. `lib/translation-utils.cjs` contains shared helpers and `lib/glossary.schema.json` documents the common glossary shape. Each locale directory owns its review state, optional baseline, glossary, and generated `reports/` files.

Run the tools from the repository root, substituting any registered locale:

```sh
node tools/i18n/audit.cjs --locale de
node tools/i18n/audit.cjs --locale de --namespace common --no-write-report
node tools/i18n/audit.cjs --locale de --baseline --no-write-report
node tools/i18n/audit.cjs --locale de --write-baseline --no-write-report
node tools/i18n/export-review.cjs --locale de --format both
node tools/i18n/check-template-parity.cjs --locale de
```

`reports/`, `review-state.json` and `baseline.json` are local working state and are gitignored — the checks read only the glossaries. Audit reports are written to `<locale-dir>/reports/audit.json` and `audit.md`. `--baseline` compares untranslated, forbidden, unreviewed, and structural counts with `<locale-dir>/baseline.json`; a missing baseline is reported and does not fail. `--write-baseline` records the current counts. If a locale glossary is not present yet, glossary-dependent work is skipped with a clear message. Template parity still checks coverage and placeholders without a glossary, but skips forbidden-term checks. It exits nonzero when templates exist and parity violations are found; a locale with no templates is reported as uncovered and exits successfully.

To add a locale, add its exact configuration to `locales.registry.json`, create `<locale-dir>/review-state.json` with an empty `reviewed` object and a `reports/` directory, then add a glossary conforming to the shared schema. Locale JSON must live under `server/public/locales/<code>/` with matching English namespaces.

## Hardcoded-English sweep

`find-untranslated-ui.cjs` is the source-side counterpart to the locale audits: it looks for English that never reached a locale file. It walks five roots — `server/src/components`, `server/src/app`, `ee/server/src/components`, `ee/server/src/app` and all of `packages` — because the shared `@alga-psa/*` packages render most of the product now, and copy there reaches the UI exactly like copy in `server/src`. Build output and dependencies (`dist`, `build`, `out`, `.next`, `coverage`, `node_modules`, `__tests__`) are skipped so a compiled copy of a file never doubles its findings.

```sh
node tools/i18n/find-untranslated-ui.cjs                 # ranked report
node tools/i18n/find-untranslated-ui.cjs --severity=high # only files with no i18n at all
node tools/i18n/find-untranslated-ui.cjs --file=PATH     # every literal in one file
node tools/i18n/find-untranslated-ui.cjs --fail-on-high  # the CI gate (add --file=PATH for one file)
```

The top section lists files that render JSX yet never import `useTranslation` or call `t()`. Rank those by the fact that they appear, not by their literal count — the count only reflects the shapes the heuristics recognize, so a file with one hit and no i18n import is a whole-file translation pass, while a file with eight hits and a hundred `t()` calls is a cleanup.

`--fail-on-high` is the check CI runs (`.github/workflows/validate-translations.yml`, and `npm run test:i18n` locally). It fails on page text (`jsx-text`) or a label (`jsx-prop`: title, placeholder, aria-label, alt and the like) in any component, whether or not the component already translates the rest, and on a component with no i18n wiring at all. There is no list of accepted files. The other shapes — option tables, fallbacks, returned values — stay a report, because they also carry stored values and automation labels.

If a literal has to stay as written, say why next to it, on the same line or the line above:

```tsx
// i18n-literal: RMM product name
loading: () => <ProviderLoading title="Level" />,

{/* i18n-literal: unused screen */}
Save Workflow
```

One comment covers one literal, and a comment without a reason covers none. A product, brand or key name that appears in several places belongs in the `names` list of `sentence-case-names.json` instead; the sweep skips a literal that is exactly one of those names. Names there also keep their capitals in every translation, so do not add an ordinary word.

Know what it cannot see. Copy that reaches the UI from outside the scanned roots — server actions, workflow templates, seeded database rows, the billing document templates — is out of range, and a clean report is not evidence that a file is translated. It flags positions it understands (JSX text, props, object values, ternaries, fallbacks, returns, call arguments), so copy assembled at runtime or held in a shape it does not model passes silently. In the other direction the residual false positives are: brand names and enum-like values (`'Google'`, `'Pro'`, `'MSP'`, keyboard key names, grouping keys compared elsewhere), English kept deliberately as the `defaultValue` source for a key (a `FIELD_METADATA_DEFAULTS`-style map read through `t(key, { defaultValue })`) and format tokens (`'MMM d, yyyy'`). Skim before filing work.

The fallback of a translate call is not reported, whatever the function is called. The sweep follows `const { t: tCommon } = useTranslation(…)`, `getFixedT(…)`, a parameter typed `TFunction`, and a local helper that passes its first parameter on as the key (``const linkT = (key, fallback) => t(`links.${key}`, fallback)``). Names count for the whole file, not per scope, and a helper whose key is not its first parameter is not followed.

## Page-chrome labels

`check-chrome-labels.cjs` keeps Save, Cancel and Back wording in `common.json`. It counts the matching English values in every other namespace and compares them with `chrome-labels-baseline.json`: a count above the ceiling fails, and so does one below it, until the ceiling is lowered. A namespace that is not listed has a ceiling of zero.

```sh
node tools/i18n/check-chrome-labels.cjs                   # the CI gate
node tools/i18n/check-chrome-labels.cjs --write-baseline  # record the current counts
```

CI runs it in `.github/workflows/ext-v2-guard.yml`, which is a required check, and `npm run test:i18n` runs it locally. `--write-baseline` also raises ceilings, so review the diff. The wording rules are in [Page chrome](../../docs/ui/design_guidelines.md#page-chrome).

## Sentence case

Use [Capitalisation](../../docs/ui/design_guidelines.md#capitalisation) for labels in every language.

```sh
node tools/i18n/sentence-case.cjs --check
node tools/i18n/sentence-case.cjs --report [language] [namespace…]
node tools/i18n/sentence-case.cjs --write [language] <namespace…>
node tools/i18n/sentence-case.cjs --write-defaults [namespace…]
node tools/i18n/sentence-case.cjs --locales es,pt,it,fr
```

Omitting the language selects English. Use `--report es features/tickets` to preview Spanish and `--write es features/tickets` to change only that file. German needs human review because nouns and nominalised verbs keep capitals. The tool excludes German from the gate and rejects it for report and write. The read-only `--locales` command counts shared keys where both texts have capitals under the English heuristic. This rough count includes proper names and German nouns.

`--check` fails on any title-case finding in English, Afrikaans, Spanish, French, Italian, Dutch, Polish, Portuguese or Swedish. It also fails when a code default differs from the English label in wording or case. It scans `server/src`, `packages`, `ee/server/src` and `ee/packages`. There is no baseline. The printed `documents` labels keep their customer-facing format. The screen labels in `features/documents` follow the UI rule.

`--write-defaults` copies current English labels into code without editing locale files. Omit namespaces to cover all of them. `--write` recases locale values first and also copies the resulting labels for English. Both commands leave mismatched variables and ambiguous plural forms for manual review. Read the review list for sentences, standalone “A”s, differences in wording and unresolved defaults. Check tests, menu comparisons and names saved to records. After English edits run `npm run generate:pseudo-locales`. Validate every pass with `node scripts/validate-translations.cjs` and `node tools/i18n/audit-all.cjs`.

In `sentence-case-names.json`, `names` applies everywhere. `localizedNames` adds terms by language, with `all` for all translations. Phrases match whole words in exact case, longest first. For a single namespace and key or `prefix.*`, use `keep` for English, `translationKeep` for every translation, or `localizedKeep` for a language-specific override. Give the phrases to preserve, or `"*"` for a whole value such as a CSV example. A stale key or phrase fails the check.

## Customer document labels

The `documents` namespace holds the chrome of the documents clients receive — invoices, quotes, sales order confirmations, packing slips and pick lists. Those strings are template content in `packages/billing`, not UI copy, so the hardcoded-English sweep cannot see them and the audits are the only gate that does. They render in the recipient's locale, and the glossaries carry the document-specific decisions (rate versus unit price, neutral tax wording, fulfillment and pick-list terms). See [`docs/billing/document-template-translation.md`](../../docs/billing/document-template-translation.md) before adding or re-wording one.

Run all shared tests with:

```sh
node --test tools/i18n/tests/*.test.mjs
```

Glossary and baseline cases skip individually until their corresponding files exist.
