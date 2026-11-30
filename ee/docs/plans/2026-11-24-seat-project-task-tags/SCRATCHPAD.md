# Investigation

The seat role grants `project_task:update`. In the sponsoring MSP workspace, the seat project surface closes `project_manage`. The writable fields in `packages/projects/src/lib/projectSurface.ts` omit tags, and `TaskForm.tsx` disables the tag picker even with eligible tags. The separately hosted cross-tenant shared-project screen uses its own data source.

Inspect `packages/tags/src/actions/tagActions.ts` and the last-use removal flow in `TagManager.tsx`. A tag mapping belongs to a record. Its definition belongs to the MSP and can outlive the last mapping. Verify the seat can detach an MSP-applied tag where it can update the record.

## Implementation notes (alga-2026-0003430)

- Server (`packages/tags/src/lib/tagWriteScope.ts`, used by `tagActions.ts`): `createTag`, `deleteTag` and `bulkApplyTagsToEntities` ask the kernel
  (only for a subject a built-in resolver governs, so MSP tagging is unchanged) whether the caller may update the target ticket
  (`authorizeTicketRecordAccess`) or project task (`assertWorkItemParentAllowed`, resolver `tagged_entity`). `createTag` and bulk apply also
  require the existing definition to be visible under `resolveTagReadScope`.
- Definition management (`updateTag`, `updateTagColor`, `updateTagText`, `deleteAllTagsByText`, `deleteTag(id, true)`) asks the resolver's closed
  baseline (`isResolverGovernedActionAllowed`, new, generalizes `isResolverGovernedCreateAllowed`); a seat holds `tag:read` only there, though its
  role holds `tag:update`. Before this, a seat could rename/recolor definitions and the last-use dialog could delete one.
- Detaching an MSP-applied mapping: `deleteTag` required `tag:delete` for mappings created by someone else. A governed caller whose record write was
  verified skips that rule (the record scope governs); everyone else keeps it.
- `checkTagPermissions` gains `canDeleteDefinition`; `TagManager` skips the last-use "delete definition" prompt when it is false and accepts
  `emptyChoicesMessage`. `MANAGE_CLOSED_WRITABLE_TASK_FIELDS` (and the server list) now include `tags`; `TaskForm` passes `readOnly={frozen('tags')}`.
- (Superseded by review round 2, below: a governed seat is now offered definitions with no mapping left.)
- Tests: `server/src/test/integration/coManagedSeatTags.db.test.ts` (T001/T002), `packages/projects/.../TaskFormTags.test.tsx` (T003).

## Review round 2 (PR #4515)

### 1. Ordinary MSP users keep today's tagging
`checkTagPermissions` now returns `resolverGoverned` (true only when a built-in resolver governs the caller: `isTagWriteGoverned` in `tagWriteScope.ts`, which asks `isResolverGovernedUser`), carried through `TagContext`'s `TagPermissions`. `TagManager` keys `existingOnly`, the empty state and the last-use "delete definition" prompt on it, not on `canCreateNew`. `canDeleteDefinition` is still returned and still honoured. No new UI prop.
Tests: `TagManager.existingOnly.test.tsx` (MSP without tag:create keeps "+" with all applied / none at all and never sees the empty text, still gets the last-use prompt; seat gets no "+", the empty state and no prompt), `TaskFormTags.test.tsx` (same through the task dialog), `tagActions.checkTagPermissions.test.ts`, DB `flags only the seat as resolver-governed`.

### 2. A seat keeps sight of an MSP tag after removing its last use
For a governed seat, `findAllTagsByType` lists the definitions it can see (`applyUsableDefinitionScope`: a mapping on a record in scope, OR no mapping at all) and `TagManager` builds the picker from it (refetched after each removal). `isTagDefinitionVisible`/`isTagTextUsable` use the same rule, so the seat can re-apply to the same `tag_id`. Any other narrowed caller keeps the plain scope; MSP output is unchanged.
Tests: DB `still offers the seat a definition whose last use it removed, and re-applies it to the same tag_id`, `leaves the MSP's picker list as it was`; component `a seat is offered a definition the global mapping list no longer carries`, `a seat removing a last use ... still offered it afterwards`.
Caveat: "visible today" cannot be reconstructed for an unmapped definition (no history), so a definition nothing is mapped to is treated as visible to a seat. A never-used MSP definition of the record's type is therefore offered too. "Unavailable with reason" has no case here: the only visible-but-unapplicable definition is one already on the record, which shows as an applied chip.

### 3. Write paths
| Path | Outcome | Test |
| --- | --- | --- |
| `createTag` visibility | Guarded: every definition with the text must be visible (`isTagTextUsable`; also used by `bulkApplyTagsToEntities`). Note `tag_definitions` is unique on (tenant, text, type), so a same-text twin is unreachable today; the test drops the constraint to prove the guard does not rely on it. | DB `createTag refuses text when any same-text definition is one the seat cannot see` |
| `createTagsForEntityWithTransaction` | Guarded: `assertTagTargetWritable` before any write, and a tag it cannot use is refused. | DB `createTagsForEntityWithTransaction (imports, quick-add) is held to the seat guard`; unit `refuses the whole call...`, `refuses a tag text the caller cannot use...` |
| Ticket importer (`ticketImportActions.ts`) | Guarded transitively: a seat holds `ticket:create`, so it can reach the importer, and its tags go through the guarded function. | same DB test |
| Phase/task importer, contact import | Pinned: need `project:update` / `contact:create`, which the seat role does not hold; and they call the guarded function. | DB `the importers, the contact import and the REST API are not open to a seat...` |
| REST `TagService` | Pinned: needs an API key; a seat cannot hold one (`mayHoldApiCredentials` is false for the real seat user; the key gate in `ApiKeyService`/`apiKeyServiceForApi` calls it). | same DB test |
| Sync: inbound webhook `addTagToEntityByExternalIdAction` | No user principal at all (webhook slug + secret); a seat session cannot invoke it. Not changed. | - (by construction: no `withAuth`, no session) |
| Sync: `clientMergeEngine.moveTagMappings` | Client-merge admin operation on `client` tags; a seat has no client write grants. Not changed. | - |
Not changed and not reachable with seat input: `createTicketWithSideEffects` tags come from ticket templates the MSP authors.

### 4. Permissive direct-load default
Answer: it was product behaviour, not a dev artifact. Before this round `TagManager` initialised `permissions` to all-true (`canCreateNew`, `canAddExisting`, `canEditColors`, `canDelete`) and only replaced them when `TagContext.getPermissions` resolved, so a permission check that never settled left "+" and the remove control showing; `TagList` also got `onRemoveTag` regardless of `canDelete`. The server refused the write anyway (`createTag`/`deleteTag` check `ticket:update` / `project_task:update` and the seat guard), so this misled and never granted.
Fix: the initial and error permissions are all-false (`TagManager.tsx`, `useState(passedPermissions || {...})`), and the remove control needs `permissions.canDelete`. Tests: `TagManager.existingOnly.test.tsx` `offers no write affordance while the permission check has not settled`, `stays non-writable when the permission check fails`.

### 5. Read-only task display state
A seat in the sponsoring workspace never gets a read-only task: `projectScreenForSurface` leaves `readOnly` false and keeps `tags` writable. The cross-tenant shared-project screen (route `/msp/co-management/projects/[customerTenant]/[relationshipId]/[projectId]`, `CoManagedSharedProject.tsx`, `server/src/lib/co-managed/sharedProjectDataSource.ts`) does not display tags at all: its data source is not native, and `TaskForm` renders no tags section in shared mode (`sharedMode || hidden('tags') ? null`, pre-existing). Observed live on 2026-11-30 (Prepare Human Review): a tagged task of the White Rabbit IT shared project opened from Oz shows no Tags section and no frozen `tags` fieldset. So no live screen produces the display-only tags field today; `readOnly={frozen('tags')}` is defensive, for a native screen that freezes tags or is read-only, and is covered by component tests only.
Tests: `TaskFormTags.test.tsx` `shows applied tags with no way to change them on a read-only task` and `shows tags display-only when a native project screen freezes the tags field`.
