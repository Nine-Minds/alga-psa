# RMM alert rules: bound the cost of tenant message patterns

Ticket: alga-2026-0003788. Source: security review of PR #4340, finding f3 (`shared/rmm/alerts/ruleEvaluator.ts#evaluateAlertRules`).
Read against main at `0e32eb5133`. Plan only; no product code has changed.

## Confirmation: the finding is real

1. `updateRmmAlertRule` and `createRmmAlertRule` (`packages/integrations/src/actions/integrations/rmmAlertRuleActions.ts`) require `system_settings:update` and parse conditions with `rmmAlertRuleConditionsSchema`.
2. That schema (`shared/rmm/alerts/contracts.ts`) accepts `legacyMessagePattern`, or the older `messagePattern`, if `new RegExp()` compiles it. There is no length or complexity limit. The settings UI can only show or remove a pattern, but a direct server action call can submit one.
3. `processRmmAlertEvent.ts:252` evaluates every active rule for each new alert. `ruleEvaluator.ts:42` runs `new RegExp(regex).test(record.text)` synchronously. `text` is the alert message plus details, with no length limit.

Native timings for `^(a+)+$` on this guest double with each character: 24 `a`s plus `!` took 0.8 s, 26 took 3.2 s, and 30 hit a 3 s kill.

Other paths checked:

- The two actions are the only product code that writes rule conditions. No import or API path does.
- All tenant-pattern `RegExp` calls under `shared/rmm/` are in `contracts.ts` and `ruleEvaluator.ts`.
- The predicate evaluator does not compile tenant regexes.

## Engine choice: `re2js`, plus a work budget

No safe regex engine is in the repo. `safe-regex-test` in the lockfiles is an unrelated transitive package.

| Option | Verdict |
| --- | --- |
| **`re2js` 2.13.1** | **Use.** Pure JavaScript, MIT, no dependencies or install script, Node 20 and later. About 71 KB gzipped. |
| `re2` 1.27.3 | Reject. Native addon with an install script. The temporal-worker image installs with `--ignore-scripts`, images mix Alpine and Debian, and its `engines` range excludes the email-service's Node 20. |
| `re2-wasm` 1.0.2 | Reject. Last published in 2022, and adds a WASM asset to every bundle. |
| `safe-regex2` | Reject. A heuristic that still runs the native engine. |
| Worker thread with a timeout | Reject. Bounds the damage but adds worker lifecycle and packaging to every ingest process. |

**Swapping the engine alone does not fix this.** RE2 is linear in the input, but the multiplier is the compiled program size, which a short pattern can inflate. Measured with `re2js`:

| Pattern | Input | Time |
| --- | --- | --- |
| `^(a+)+$` | 100,000 chars | 28 ms |
| 28 alternatives of `[ab]{0,1000}` (366 chars) | 4 KB | 8.5 s |
| same | 16 KB | 35 s |

Cost tracks `programSize() × text length`, at roughly 15 to 26 ns per unit for larger programs. The limits use that product, so results do not depend on machine speed:

- **Pattern length:** at most 512 characters.
- **Program size:** at most 600 instructions. Ordinary patterns measured 9 to 46; `.{0,255}offline` is 519.
- **Per alert:** at most 5,000,000 units across all rules, an estimated 75 to 130 ms on this guest. Each regex rule also costs a fixed 25,000 units, which caps an alert at 200 regex rules.
- **Text is never truncated.** Truncation could make `$` match in the wrong place. A 20-instruction pattern still fits a 100,000-character alert.

## Design

**New `shared/rmm/alerts/legacyMessagePattern.ts`**, the only file that imports `re2js`:

- `compileLegacyMessagePattern(pattern)` returns a matcher and its size, or a reason: `invalid`, `unsupported` or `too_complex`.
- It checks length, then `new RegExp(pattern)` for syntax only, then `RE2JS.compile(RE2JS.translateRegExp(pattern))`, then program size. Requiring both parsers rejects RE2-only syntax such as `(?i)`.
- A small bounded cache holds results, including rejections. Compiling the oversized pattern above took about 150 ms, so it must not repeat for every alert.

**Save path.** Move `rmmAlertRuleConditionsSchema` out of `contracts.ts` into a new `conditionsInput.ts` that uses the compiler, and export it from `index.ts`. `contracts.ts` is imported by the client component `RmmAlertAutomationSettings.tsx`, so this keeps `re2js` out of the browser bundle.

**Read path.** `normalizeRmmAlertConditions` checks only that the pattern is a non-empty string. Today it throws on a bad pattern, and the settings page calls it while rendering. Without this change, a stored pattern the UI cannot validate could break the page where an admin would fix it.

**Evaluation.** `evaluateAlertRules` compiles through the same function, checks the predicate first, charges the budget, then matches. No native `.test()` runs on a tenant pattern.

## Existing stored patterns

**Skip the rule, keep the row, tell the admin.** No data migration.

- A rejected or over-budget pattern skips only its own rule, with a warning naming the rule and reason. Later rules still run, as they do now for an invalid regex. The pattern is never ignored, since that would widen the rule.
- `listRmmAlertRules` returns a computed `patternIssue`, and the settings list shows a badge. This matters because a skipped rule can mean no ticket.
- Saving a rule with a rejected pattern returns a localized error. The admin can remove the pattern and use "contains" conditions. The active toggle does not validate conditions, which is safe because evaluation still skips the rule.
- An automatic rewrite is unsafe because lookarounds and backreferences have no general equivalent. Disabling rows would lose the admin's intent.

Before deployment, run a read-only count of rules with either key and pass the patterns through the compiler. This guest has no rules, so **the production impact is unknown**.

## Compatibility

- **Rejected:** lookahead, lookbehind, backreferences, `[\b]`, repeat counts above 1,000, and anything over the limits.
- **`^(a+)+$` stays valid.** It is safe under the new engine.
- **Small matching differences remain after translation:** `.` also matches `\r`, U+2028 and U+2029; an emoji counts as one character; `[[:alpha:]]` and `\pL` become character classes; `\A` and `\z` become anchors instead of literal letters. The audit should flag patterns using these.

## Files

| File | Change |
| --- | --- |
| `shared/rmm/alerts/legacyMessagePattern.ts`, `conditionsInput.ts` | New |
| `shared/rmm/alerts/contracts.ts`, `ruleEvaluator.ts`, `index.ts` | Changed as above |
| `packages/integrations/src/actions/integrations/rmmAlertRuleActions.ts` | `patternIssue` on list |
| `packages/integrations/src/components/settings/integrations/RmmAlertAutomationSettings.tsx` | Badge |
| `server/public/locales/*/msp/integrations.json` | Error and badge text |
| `shared/package.json` and lockfiles | Pin `re2js`; refresh root, `shared` and `ee/temporal-workflows` lockfiles as needed |
| `server/src/test/unit/rmmalerts/*`, integration tests | Tests below |

**No overlap with sibling cards.** A lockfile conflict is possible if another card adds a dependency.

## Tests, written first

Fail on current main:

1. **Backtracking:** a stored `^(a+)+$` against 26 `a`s plus `!` finishes in under 500 ms and does not match. It takes about 3.2 s today, so it fails without hanging the runner. Add the 100,000-character case only after the fix.
2. **Program size:** the 28-alternative pattern is rejected on save, and skipped with a warning when already stored.
3. **Save validation:** `(?=x)`, `(a)\1` and a 513-character pattern are rejected through both keys and through the create and update actions.
4. **Stored unsupported pattern:** the rule is skipped with one warning, the next rule matches, and `normalizeRmmAlertConditions` returns the row without throwing.
5. **Budget:** many valid regex rules on a long alert stop at the budget, while later rules without a regex still run.
6. **Settings:** a rule with an unsupported pattern renders with its badge, and the pattern can be removed.

Must keep passing: the existing contract and evaluator suites (46 tests, green on this commit). Add a check that `contracts.ts` does not import `re2js`, and a pipeline integration test that stores the hostile rule and processes an alert.

Before review: typecheck, a production build, and a load check of `re2js` in the server and temporal-worker images.

## Not covered

This plan covers the evaluation cost of RMM alert message patterns only. Other work is tracked separately on the internal board.

## Open decisions

1. **Limits:** are 512 characters, 600 instructions and 5,000,000 units acceptable? Recommended: yes, then adjust if the audit finds a legitimate pattern above them.
2. **Audit:** who runs the production count, and does a rejected active pattern block deployment? Recommended: contact affected tenants first, but do not hold the fix.
3. **Other work:** separate cards or this one? Recommended: separate cards.
