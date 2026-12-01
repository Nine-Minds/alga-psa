# Normal merge resolution: cadence and main

Both merges are **committed**. This record supersedes the earlier "awaiting a host
commit" handoff.

## Recorded ancestry

```text
06127ad4bf  f569cd1bda  7ead18eb06   # normal merge of pinned main (2026-11-25)
012e32ba7f  06127ad4bf  6c7799c049   # merge of the then-current origin/main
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

## origin/main after the second merge

`origin/main` has since advanced to `4074d85bf4` (223 changed paths since
`6c7799c049`, re-fetched and re-checked in this round). The intersection with
this card's changed files is **eight generated artifacts and nothing else**:

```text
sdk/docs/openapi/alga-openapi{,.ce,.ee}.{json,yaml}   # 6
server/src/lib/mcp/registry.generated.ts
ee/server/src/chat/registry/apiRegistry.generated.ts
```

No hand-written file overlaps, so no third merge was taken: the eight are
regenerated from the schemas, so whoever merges last reruns
`npm run generate:openapi` and `npm run mcp:registry:generate` instead of
resolving them by hand. Chasing a moving branch would only churn the ancestry
the operator asked to be recorded once.

## Scope

`git diff origin/main...HEAD --stat` lists this card's files only (171 source,
55 locale, 6 OpenAPI artifacts, plus this round's additions). Engine source,
migrations, the REST client update, account mapping and client merge remain
identical to main. `contractMonthlyValue.ts` still changes only cadence
normalization and its query inputs; rate resolution is untouched.
`git diff --check` is clean. Unrelated untracked evidence at
`docs/evidence/alga-2026-0003120-draft/` is left alone.

Do not push or merge the PR; Mission Control owns subsequent publication.
