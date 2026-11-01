# Spec — authorize document associations and ownership on block-document creation

Card: `b048af0e-6324-5dfc-b5ed-d54ce1a82ca3` · finding from the security review of PR #4035
(merge `f7ab5d4df016`, review card `225ea84d`) · severity **high** · category **authz**
PSA ticket `alga-2026-0003024`

## 1. The finding, at the mechanism

`createBlockDocument` (`packages/documents/src/actions/documentBlockContentActions.ts:77`)
checks exactly one thing — `document:create` — and then trusts its input for two things it
must not:

1. **Ownership** (`:98-103`): `user_id: input.user_id || user.user_id` and
   `created_by: input.user_id || user.user_id`. A caller can name any user in the tenant as
   the document's owner and author.
2. **The association target** (`:124-132`): when `entityId`/`entityType` are supplied the
   code inserts a `DocumentAssociation` row with no authorization of the target at all.

The repository already has an explicit association policy, expressed as per-entity
permissions on the dedicated associate actions:

| action | required besides `document:create` |
| --- | --- |
| `associateDocumentWithClient` (`documentActions.ts:949-960`) | `client:update` |
| `associateDocumentWithContract` (`documentActions.ts:1098-1110`) | `billing:update` |

`createBlockDocument` is a **second door to the same rows** that skips that policy entirely.
Consequences (all reachable today):

- an MSP technician with `document:create` but not `billing:update` can attach a document to
  any contract;
- the same technician can attach to a client they cannot modify;
- the note surfaces call this with the entity they are attached to
  (`assetNoteActions.ts:150`, `contactNoteActions.ts:204`, `clientNoteActions.ts:204`,
  `TaskDocumentsSimple.tsx:302`), so the association is not a rare path — but nothing binds
  that call to the caller's authority over that entity;
- a client-portal principal can name another user as owner/author.

## 2. Decision: one policy module, one call site, two fixes

### 2.1 Ownership comes from the session, never from input

`user_id` and `created_by` are the authenticated principal. `CreateBlockDocumentInput.user_id`
is removed from the public input type (or kept only as a validated no-op: if supplied and not
equal to `user.user_id`, the action returns a permission error rather than silently ignoring
it — silence is how the current bug stayed invisible in review). Every existing caller already
passes `user.user_id`, so this changes no caller's behaviour.

### 2.2 A single association-authorization helper

New module `packages/documents/src/lib/entityAssociationPolicy.ts`:

```ts
export type AssociationEntityType =
  | 'client' | 'contact' | 'asset' | 'project_task' | 'ticket' | 'contract' | 'opportunity';

/** Permission each association target requires, on top of document:create. */
export const ASSOCIATION_POLICY: Record<AssociationEntityType, EntityPolicy>;

export async function assertEntityAssociationAllowed(input: {
  trx: Knex.Transaction; tenant: string; user: IUser;
  entityType: AssociationEntityType; entityId: string;
}): Promise<void>;   // throws DocumentAssociationDenied (mapped to permissionError)
```

The policy table is the single source: it names, per entity type, the permission the
repository already uses on the corresponding surface **and** the record-level check where one
exists (tickets: `authorizeTicketRecordAccess({ action: 'update' })` from
`packages/tickets/src/lib/ticketRecordAuthorization.ts`; clients/contacts/assets/project tasks:
their existing record-scope helpers). Where no record-level helper exists for a type, the
permission plus the tenant scope is the floor — but the table entry must say so explicitly in
a comment, so a future type cannot be added by guessing.

Three callers use it:

- `createBlockDocument` — immediately after `document:create`, **before** the transaction
  opens and before any row is inserted (deny early, no partial document). The association
  insert then stays where it is; the helper is the guard.
- `associateDocumentWithClient` and `associateDocumentWithContract` — refactored onto the
  same table. Their observable behaviour must not change: same permission, same error codes
  (`documents:errors.permissions.modifyClientDocuments` /
  `modifyContractDocuments`). Tests pin that (see §4.4), so the refactor is provably neutral.

Why a table and not seven `if` branches in `createBlockDocument`: the policy already exists in
the codebase in two places and is about to exist in a third. One table means the next entity
type is a row, not another door.

### 2.3 Tenant scoping of the target

The target must be resolved inside the tenant before it is trusted: `assertEntityAssociationAllowed`
looks the entity up with `tenantScopedTable(trx, <table>, tenant).where(<pk>, entityId).first()`
and treats a miss as a denial (`Permission denied: Cannot associate documents`), never as a
pass. This closes the "associate with an id from another tenant" variant, which the finding
does not name but the same code allows.

## 3. What we are deliberately NOT doing

- **Not porting the whole documents permission model.** `authorizeAndRedactDocuments` and the
  product read scope are untouched; this card only refuses associations the caller may not
  create.
- **Not changing the two associate actions' contracts** beyond routing through the table.
- **Not adding UI gating.** The refusal must come from the action layer so the note surfaces,
  the generic upload dialog, and any future caller inherit it.
- **Not backfilling existing associations.** A data audit of rows created before this fix is a
  separate card; guessing intent for historical rows here would be worse than a clean
  boundary.
- **Not touching `publishEvent`/workflow payloads** — they fire after the association is
  legitimately created.

## 4. Tests

1. **The finding, reproduced.** A user with `document:create` and without `billing:update`
   calls `createBlockDocument({ entityType: 'contract', entityId: <contract> })` → permission
   error, **no** document row, **no** block content row, **no** association row.
2. **Client equivalent** without `client:update` → denied, same row assertions.
3. **Allowed path still works.** With both permissions → document, content and association are
   created; the existing note-surface behaviour is unchanged.
4. **Refactor neutrality.** `associateDocumentWithClient` / `associateDocumentWithContract`
   keep their exact permission requirements and error codes (contract test over the two
   functions, comparing behaviour before/after by outcome, not by implementation).
5. **Ownership.** `input.user_id` naming another user → permission error (or ignored, per
   §2.1's chosen variant — the test pins whichever is implemented); with it omitted,
   `user_id === created_by === user.user_id`.
6. **Cross-tenant target.** An `entityId` that does not exist in this tenant → permission
   error, no rows.
7. **Every remaining entity type** in the table has a test that a caller without its policy
   permission is denied — including `asset` and `project_task`, whose note surfaces route
   through this action.

## 5. Risks

- **Note surfaces regress** if their actions relied on `document:create` alone and their
  callers lack the entity permission. Test 3 plus a smoke walk of one asset note and one task
  document reference covers it; if a note surface legitimately lacks the entity permission,
  the fix belongs in that action's own permission check, not in a bypass here.
- **The two associate actions drift** during the refactor: pin them with test 4 before
  touching them.
- **An entity type with no record-level helper gets a weak check.** Each such table row must
  carry a comment naming the missing helper and the permission floor, so the weakness is
  visible in review rather than discovered later.

## 6. Order of work

1. `entityAssociationPolicy.ts` with the table, the tenant-scoped target resolution, and the
   two existing types wired to their current permissions.
2. Refactor the two associate actions onto it (behaviour-neutral, test 4 green).
3. Guard `createBlockDocument` + ownership fix.
4. Fill the remaining entity types with their permissions and note-surface tests.
5. PR body quotes the finding's contract example and the two-door argument.
