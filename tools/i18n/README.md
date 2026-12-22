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
node tools/i18n/find-untranslated-ui.cjs --fail-on-high  # the CI gate
```

The top section lists files that render JSX yet never import `useTranslation` or call `t()`. Rank those by the fact that they appear, not by their literal count — the count only reflects the shapes the heuristics recognize, so a file with one hit and no i18n import is a whole-file translation pass, while a file with eight hits and a hundred `t()` calls is a cleanup.

`--fail-on-high` is the ratchet CI runs (`.github/workflows/validate-translations.yml`, and `npm run test:i18n` locally). It fails on any *newly* unwired component and ignores the known debt listed in `unwired-baseline.json` — the files that predate the scan being widened to `packages/`. Delete a line from that file when you wire a component up; the gate also prints baseline entries that are no longer unwired so they can be dropped with `--write-unwired-baseline`. Regenerate the baseline deliberately, never to make a build pass.

Know what it cannot see. Copy that reaches the UI from outside the scanned roots — server actions, workflow templates, seeded database rows, the billing document templates — is out of range, and a clean report is not evidence that a file is translated. It flags positions it understands (JSX text, props, object values, ternaries, fallbacks, returns, call arguments), so copy assembled at runtime or held in a shape it does not model passes silently. In the other direction the residual false positives are: brand names and enum-like values (`'Google'`, `'Pro'`, `'MSP'`, keyboard key names, grouping keys compared elsewhere), English kept deliberately as the `defaultValue` source for a key (a `FIELD_METADATA_DEFAULTS`-style map read through `t(key, { defaultValue })`), locally-named translate functions (`tDoc(…)`, `tProfile(…)`, `tTickets(…)` — only a call literally named `t` is suppressed), format tokens (`'MMM d, yyyy'`) and TypeScript generics the JSX tokenizer reads as text (`as Partial<Foo>`). Skim before filing work.

## Page-chrome labels

`check-chrome-labels.cjs` keeps Save, Cancel and Back wording in `common.json`. It counts the matching English values in every other namespace and compares them with `chrome-labels-baseline.json`: a count above the ceiling fails, and so does one below it, until the ceiling is lowered. A namespace that is not listed has a ceiling of zero.

```sh
node tools/i18n/check-chrome-labels.cjs                   # the CI gate
node tools/i18n/check-chrome-labels.cjs --write-baseline  # record the current counts
```

CI runs it in `.github/workflows/ext-v2-guard.yml`, which is a required check, and `npm run test:i18n` runs it locally. `--write-baseline` also raises ceilings, so review the diff. The wording rules are in [Page chrome](../../docs/ui/design_guidelines.md#page-chrome).

## Sentence case

`sentence-case.cjs` keeps English UI text in sentence case. The rule and its exceptions are in [Capitalisation](../../docs/ui/design_guidelines.md#capitalisation).

```sh
node tools/i18n/sentence-case.cjs --check                 # the CI gate
node tools/i18n/sentence-case.cjs --report [namespace…]   # dry run: what --write would change
node tools/i18n/sentence-case.cjs --write <namespace…>    # rewrite English values and their in-code defaults
node tools/i18n/sentence-case.cjs --write-baseline        # record the current counts
node tools/i18n/sentence-case.cjs --locales es,pt,it,fr   # count translations that copy English title case
```

`--check` compares two counts per namespace with `sentence-case-baseline.json`: `titleCase`, the English values in title case, and `defaults`, the `t('key', 'Default')` texts that differ from the English value of their key. A count above the ceiling fails, and so does one below it, until the ceiling is lowered. A namespace that is not listed has a ceiling of zero.

`--write` lower-cases letters and changes nothing else. A default with the same words as its value takes the value's case; a default with other words only has its own case changed. Afterwards it prints what a person has to read: long sentences, a standalone "A", defaults with other words, and defaults whose namespace the code does not say. Tests, menu labels compared by name and text saved into records are yours to check. Run `npm run generate:pseudo-locales` next; other languages are never edited.

`sentence-case-names.json` holds the capitals that stay. `names` lists phrases kept in every value, matched as whole words with their exact case; a phrase may carry context ("press Enter") so that the bare word is not exempt. `keep` maps a namespace and a key, or `prefix.*`, to the phrases kept in that text only, or to `"*"` for the whole text. An entry whose phrase has left the text fails the check.

## Customer document labels

The `documents` namespace holds the chrome of the documents clients receive — invoices, quotes, sales order confirmations, packing slips and pick lists. Those strings are template content in `packages/billing`, not UI copy, so the hardcoded-English sweep cannot see them and the audits are the only gate that does. They render in the recipient's locale, and the glossaries carry the document-specific decisions (rate versus unit price, neutral tax wording, fulfillment and pick-list terms). See [`docs/billing/document-template-translation.md`](../../docs/billing/document-template-translation.md) before adding or re-wording one.

Run all shared tests with:

```sh
node --test tools/i18n/tests/*.test.mjs
```

Glossary and baseline cases skip individually until their corresponding files exist.
