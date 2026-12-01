# Normal merge resolution: cadence and main

All merges are **committed**. This record supersedes the earlier "awaiting a host
commit" handoff.

## Recorded ancestry

```text
06127ad4bf  f569cd1bda  7ead18eb06   # normal merge of pinned main (2026-11-25)
012e32ba7f  06127ad4bf  6c7799c049   # merge of the then-current origin/main
9955675204  a7d82d2f49  4074d85bf4   # third merge (see below)
d0d1bd284e  23fac2f3a3  402bad55ed   # fourth merge (see below)
```

Both are real two-parent merges: `git merge-base --is-ancestor` holds for
`7ead18eb06` and for `6c7799c049`. The branch was never aborted, reset, rebuilt
or flattened into a single-parent snapshot.

## Resolved boundaries

All 13 conflicted paths were inspected against both parents. Their previously
reviewed HEAD versions already integrate main's changes, so those versions were
restored. This also removed the simulator test block duplicated by the automatic
merge outside its conflict markers.

- `ScenarioPanel.tsx` and its test retain main's per-line pricing schedules and
  currency behavior together with effective client-cycle labels and controls.
- `ContractDialog.tsx`, its date/save tests and singleton-guard wiring retain the
  atomic `saveQuickAddContract` path, local dates and duplicate-submit guards,
  with explicit preset-frequency approvals before writes and client-cycle loading guards.
- `contractLinePresetActions.ts`, `contractLinePresetActionErrors.ts` and
  `contractLinePresetCopyService.ts` retain main's transactional copy core and
  cadence choice validation, resolutions and localized action errors.
- `quoteToContractLines.ts`, both quote converters and the conversion integration
  test retain PR #4522's shared builder, quoted-rate handling and the shared
  `resolveConvertedRecurringLineCadence` decision.

The second merge was conflict-free: main's new work in this card's area was
confined to `creditActions.ts`, `invoiceModification.ts` and
`recordExternalPayment.ts`, none of which this card touches. Both sides were
verified rather than inferred from the clean merge — no file present in
`6c7799c049` is missing from the merged tree, and every file differing from it
was authored by this branch.

## Third merge: `4074d85bf4`

`origin/main` had advanced to `4074d85bf4`, 94 commits and 223 changed paths
past the second merge base. An earlier round could not fetch (sandbox network
policy); this round could, so the merge was taken rather than deferred —
`9955675204`, parents `a7d82d2f49` and `4074d85bf4`. `HEAD..origin/main` is now
empty.

Checked before taking it, not inferred from the clean merge:

- The intersection with this card's changed files is **eight generated
  artifacts and nothing else** — no hand-written file overlaps:

  ```text
  sdk/docs/openapi/alga-openapi{,.ce,.ee}.{json,yaml}   # 6
  server/src/lib/mcp/registry.generated.ts
  ee/server/src/chat/registry/apiRegistry.generated.ts
  ```

- None of the 94 commits adds a writer of `billing_frequency` or
  `cadence_owner`, so the policy still covers every authoring door. (This is
  the check that matters for this card: a new writer on main would bypass it
  silently, text conflict or no.)
- No OpenAPI path is lost from either side, and the card's
  `divergent_frequency_resolution` survives in all eight artifacts.

The eight were re-derived rather than accepted as text: `npm run
generate:openapi` and `npm run mcp:registry:generate` produce output
**byte-identical** to git's auto-merge (`git diff` empty afterwards), which is
the only meaningful correctness check for generated files. `alga-openapi.json`
/`.yaml` stay byte-identical to the `.ce` pair, as before (CE 888 paths /1262
routes, EE 925/1306).

## Fourth merge: `402bad55ed`

`origin/main` had advanced another 161 commits (454 changed paths) — tickets,
ITIL priority matrix and SLA work. `git merge-tree --write-tree --name-only`
reported no conflicted path before the merge was taken, and the merge itself
was clean: `d0d1bd284e`, parents `23fac2f3a3` and `402bad55ed`.
`HEAD..origin/main` is empty again.

Checked rather than inferred from the clean merge:

- The intersection with this card's changed files is the same eight generated
  artifacts plus `server/src/test/unit/product/support/readCoveragePinned.ts`,
  where the two sides edit disjoint regions (this card removed a
  `getContractTemplateLinesForClientWizard` pin, main removed a
  `boardActions.updateBoard` pin and added two activity-priority pins).
  `readAuthorizationCoverage.contract.test.ts` passes on the merged list
  (5/5), which is the only check that tells whether that resolution is right.
- The eight generated artifacts were re-derived again: `npm run
  generate:openapi` and `npm run mcp:registry:generate` leave `git status`
  clean, so the auto-merge equals the generator output (CE 1262 routes / 895
  registry entries, EE 1306 / 894; plain `alga-openapi.{json,yaml}` still
  byte-identical to the `.ce` pair).
- None of main's new commits adds a writer of `billing_frequency` or
  `cadence_owner` — the grep covers every file type, not only `.ts`/`.tsx` —
  so the authoring policy still covers every door.
- The branch's own diff against main lists the identical 253 paths before and
  after the merge: nothing of main's leaked in, nothing of the card's dropped.
- `packages/billing` typechecks (`tsc --noEmit`, plus the tooling-test
  project) against the merged tree.

## Scope

`git diff origin/main...HEAD --stat` lists this card's files only — 253 paths
against the merge base `402bad55ed`, with no main-owned file among them.
Engine source,
migrations, the REST client update, account mapping and client merge remain
identical to main. `contractMonthlyValue.ts` still changes only cadence
normalization and its query inputs; rate resolution is untouched.
`git diff --check` is clean. Unrelated untracked evidence at
`docs/evidence/alga-2026-0003120-draft/` is left alone.

Do not push or merge the PR; Mission Control owns subsequent publication.
