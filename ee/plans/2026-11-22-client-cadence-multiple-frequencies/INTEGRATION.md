# Normal merge resolution: cadence and main

This record supersedes the earlier ancestry-only handoff. The host preserved all
68 main-owned documents in `f569cd1bda` and started a **normal merge** of
`7ead18eb06fd7e4704e5caece1798688af21dcc7`. Keep that merge and its `MERGE_HEAD`;
do not abort it, replace it with an ours-strategy merge, reset or rebuild the branch.

## Resolved boundaries

All 13 conflicted paths were inspected against both parents. Their previously
reviewed HEAD versions already integrate main's changes, so those versions were
restored in the worktree. This also removes the simulator test block duplicated
by the automatic merge outside its conflict markers.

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

No new runtime behavior was introduced. Before this documentation update, the
resolved worktree was byte-identical to HEAD. Unrelated untracked evidence at
`docs/evidence/alga-2026-0003120-draft/` remains untouched.

## Verification on 2026-11-25

- **182 tests passed across 14 focused suites**: 134 billing tests (nine suites),
  19 shared quote-builder tests (two suites), and 29 simulator tests (three suites).
  Coverage includes client-cadence policy and legacy editability, authoring UI,
  preset approvals, Quick Add dates/save guards, quote rate/cadence construction,
  simulator schedule selection/currency and prepaid-block normalization.
- Billing TypeScript and tooling-test TypeScript passed.
- The 68 preserved main documents match main byte-for-byte in both HEAD and the worktree.
- The prospective merge review scope is **232 paths** against the incoming main.
  Engine source, migrations, REST client update, account mapping and client merge
  remain identical to main. `contractMonthlyValue.ts` still changes only cadence
  normalization and its query inputs; rate resolution remains intact.
- Prior six-window engine/MRR and browser evidence is retained. No browser run,
  database, container, production access, full-suite run or CI polling was needed.

## Sandbox Git result

The single staging attempt failed before commit:

```text
fatal: Unable to create '/Users/natalliabukhtsik/Desktop/projects/alga-psa/.git/worktrees/alga-psa-mc12/index.lock': Operation not permitted
```

No retry, broader permission request or push was made. The worktree files are
resolved, but the index still lists 13 unmerged paths because staging could not
run. `MERGE_HEAD` is intact. Mission Control must stage these resolutions and
commit the existing normal merge from the host. Actual post-commit ancestry and
three-dot checks remain host work; the 232-path scope above is a precommit check.

## Finish the existing merge

Stage the 13 resolved conflict paths plus this record and `PR_BODY.md`, leaving
unrelated untracked evidence alone. Commit the existing merge with:

```text
Merge main while preserving billing cadence

Resolve the normal main merge with the reviewed cadence implementation,
retaining per-line pricing, atomic saves and the shared quote builder.
Record focused validation and the preserved main documents.

Two Wonderland paths share one billing clock. 🐇 🕰️
```

Then verify the actual committed scope (the precommit comparison alone does not
prove recorded ancestry):

```sh
git rev-list --parents -n 1 HEAD
git merge-base --is-ancestor 7ead18eb06fd7e4704e5caece1798688af21dcc7 HEAD
git diff --check 7ead18eb06fd7e4704e5caece1798688af21dcc7...HEAD
git diff --stat 7ead18eb06fd7e4704e5caece1798688af21dcc7...HEAD
```

Expect two parents (the prior HEAD and pinned main), 232 changed paths and no
unrelated deletions. All 68 preserved documents must still match pinned main.
Do not push or merge the PR; Mission Control owns subsequent publication.
