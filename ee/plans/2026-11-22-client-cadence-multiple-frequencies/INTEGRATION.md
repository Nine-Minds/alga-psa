# Host handoff: cadence review and main ancestry

This file supersedes prior integration instructions. Do not recreate the branch,
reset, clean or push. Preserve unrelated untracked evidence.

- Reviewed starting HEAD: `8e5b4a3cbd2a21c0b0b3c0ce852da21e8e3e17b4`.
- Exact main already reconciled in the file tree: `7ead18eb06fd7e4704e5caece1798688af21dcc7`.
- Current recorded merge base: `8fec593158ba1c9478b7a93e6f19e69ff965496d`.
- There are **68** paths from that main absent from the index. All exist locally
  and were checked byte-for-byte against the pinned commit. They are main's
  documentation/evidence, not new card changes. Leaving them untracked makes
  them appear as unrelated deletions after ancestry repair.

The remaining tip-to-main modifications were reviewed by path: they belong to
cadence authoring, reporting, simulation, localization, generated API artifacts
and their integration tests. The small inbound-email type change adopts the
shared localized action-message parameter type used by cadence errors; it is
not a new email behavior change. The enormous three-dot diff still includes
main's unrelated commits until ancestry is recorded.

## Revalidation on 2026-11-25

- `git fetch origin main` succeeded; `origin/main` remains the pinned main above.
- All 68 omitted main files still exist locally and match that commit byte-for-byte.
- The current three-dot diff still contains **1,060 paths**. The tip-to-main diff
  has **231 changed paths**, excluding the 68 omitted main files. Adding this
  handoff makes the expected final review boundary **232 paths**.
- Engine code, server/EE migrations, REST `ClientService`, account mapping and
  client merge match pinned main. Their unrelated historical changes disappear
  from the review boundary only after main becomes an ancestor.
- Both quote converters still use the shared builder from merged PR #4522 and
  retain the shared cadence decision. `contractMonthlyValue.ts` changes only
  normalization and the query inputs needed for effective cadence.
- `git diff --check origin/main HEAD` passed. No runtime source changed in this
  round; prior automated and browser evidence is retained, not rerun or claimed
  as new verification. No external resources were created.
- Staging the 68 verified files failed on the parent worktree's `index.lock`.
  Nothing was staged, committed or merged. No Git metadata write was retried.

The previous functional corrections are already committed in `8e5b4a3cbd`.
This round updates only this handoff and `PR_BODY.md`. The remaining work is a
host Git operation, not another functional implementation round. A generic
commit of tracked modifications **does not complete this handoff**: the host
must include the 68 files and this currently untracked document, record the
pinned main parent, and inspect the resulting three-dot diff.

## Previously committed review corrections

- The alternate mapping attachment action/model now validates destination cadence
  before writing and carries either explicit copy resolution in the caller's transaction.
- Preset approvals are bound to destination identity/cycle in both dialogs, and
  changing context invalidates them before a save can use them. Explicit contract
  cadence is honored even for a matching cycle.
- Tests now call `saveContractLineEdit` itself for legacy mismatches, covering its
  draft filtering, real policy, version checks, transaction and returned errors.
- PR_BODY.md describes the resulting behavior, compatibility, retained evidence
  and deferred cycle writers without the older contradictory integration history.

194 tests across 16 focused suites passed; billing/tooling TypeScript passed.
Existing six-window engine/MRR and browser evidence is reused. No schema changed,
so no new artifact regeneration was needed. No external resources were created.

## Git permission result

The requested staging/commit attempt stopped at `git add` with:

```text
fatal: Unable to create '/Users/natalliabukhtsik/Desktop/projects/alga-psa/.git/worktrees/alga-psa-mc12/index.lock': Operation not permitted
```

The commit command was never reached. No metadata retry, ancestry merge, broader
access request or push followed. HEAD and the old merge base remain unchanged.
Mission Control must perform the preservation commit and pinned ancestry repair below.
The handoff itself must be tracked in that content commit.

## Host operations

Stage only this round's tracked changes, this handoff, and the verified missing
main paths. Do not stage unrelated untracked files, especially
`docs/evidence/alga-2026-0003120-draft/`.

```python
import pathlib
import subprocess

main = '7ead18eb06fd7e4704e5caece1798688af21dcc7'
head = '8e5b4a3cbd2a21c0b0b3c0ce852da21e8e3e17b4'
subprocess.check_call(['git', 'fetch', 'origin', 'main'])
assert subprocess.check_output(['git', 'rev-parse', 'origin/main'], text=True).strip() == main
assert subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip() == head
assert not subprocess.check_output(['git', 'diff', '--cached', '--name-only'])
missing = subprocess.check_output(
    ['git', 'diff', '--name-only', '--diff-filter=D', main, 'HEAD'], text=True,
).splitlines()
assert len(missing) == 68
for name in missing:
    assert pathlib.Path(name).read_bytes() == subprocess.check_output(
        ['git', 'show', f'{main}:{name}'],
    ), name
changed = subprocess.check_output(['git', 'diff', '--name-only'], text=True).splitlines()
folder = 'ee/plans/2026-11-22-client-cadence-multiple-frequencies/'
handoff = folder + 'INTEGRATION.md'
assert set(changed) == {folder + 'PR_BODY.md'}, changed
subprocess.check_call(['git', 'add', '--', *changed, *missing, handoff])
# Check the card delta against main, not whitespace inherited in restored evidence.
subprocess.check_call(['git', 'diff', '--cached', '--check', main])
```

Commit the content with this message:

```text
Preserve main evidence for cadence integration

Track the 68 unchanged main documents and the integration record so the
ancestry repair preserves evidence and isolates the cadence review.

The White Rabbit keeps all 68 pages beside the billing clock. 🐇 🕰️
```

Then record ancestry of ONLY the pinned main already reconciled in the tree:

```sh
git merge --no-commit --no-ff -s ours 7ead18eb06fd7e4704e5caece1798688af21dcc7
```

Commit the merge with:

```text
Record reconciled main ancestry

Record the main parent whose contents are already integrated, retaining
the cadence fixes and explicit preset frequency approvals.

Two Wonderland paths meet at the same billing clock. 🐇 🕰️
```

Do not apply an ancestry-only merge to a later main revision. Verify:

```sh
git merge-base --is-ancestor 7ead18eb06fd7e4704e5caece1798688af21dcc7 HEAD
git diff --check 7ead18eb06fd7e4704e5caece1798688af21dcc7...HEAD
git diff --stat 7ead18eb06fd7e4704e5caece1798688af21dcc7...HEAD
```

After the merge commit, verify the preserved files and scope:

```python
import subprocess

main = '7ead18eb06fd7e4704e5caece1798688af21dcc7'
original = '8e5b4a3cbd2a21c0b0b3c0ce852da21e8e3e17b4'
missing = subprocess.check_output(
    ['git', 'diff', '--name-only', '--diff-filter=D', main, original], text=True,
).splitlines()
for name in missing:
    assert subprocess.check_output(['git', 'show', f'HEAD:{name}']) == subprocess.check_output(
        ['git', 'show', f'{main}:{name}'],
    ), name
assert not subprocess.check_output(['git', 'diff', '--name-only', '--diff-filter=D', main, 'HEAD'])
expected = set(subprocess.check_output(
    ['git', 'diff', '--name-only', main, original], text=True,
).splitlines()) - set(missing)
expected.add('ee/plans/2026-11-22-client-cadence-multiple-frequencies/INTEGRATION.md')
actual = set(subprocess.check_output(
    ['git', 'diff', '--name-only', f'{main}...HEAD'], text=True,
).splitlines())
assert actual == expected, (actual - expected, expected - actual)
assert len(actual) == 232
print('Verified: all 68 main files preserved; 232 paths in the final three-dot diff.')
```

These checks describe the required final state; they have **not** run against a
repaired branch in this sandbox. If a pinned revision assertion fails, stop and
reassess the new state instead of applying the ancestry-only merge to a later main.
Inspect the final three-dot diff before approval. The content commit and ancestry
commit are local branch operations only; do not merge the PR. Mission Control owns
any later push.
