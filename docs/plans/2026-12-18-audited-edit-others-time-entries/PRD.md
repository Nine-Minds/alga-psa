# Time Entry: audited edits to other users' entries

## Problem

Authorized staff need to correct another user's time entry from a ticket or the Time Entry Approval section. The ability to approve a sheet should not itself authorize a correction, and the reason for a correction must be recorded.

## Required behavior

1. Register `time_entry:edit_others` in the permission catalog and seed/migration wiring, localized as "Edit Others Entries". Do not grant it by default or infer it from existing Update, Approve, or wide read permissions.
2. Offer a correction from the ticket's other-user entries and from entries in the approval detail view. Use the existing edit form where possible, with a required, trimmed reason for another user's entry. The form must not offer changing the owner or approval state.
3. Enforce the special action in addition to the existing mutation and scope checks for these routes. Resolve ownership and lock state from the persisted tenant-scoped row. Keep existing ticket, approval, tenant, and delegated scope limits. Permit otherwise editable open or submitted entries; reject approved or invoiced entries. Do not extend permissions to creating, deleting, approving, or moving entries.
4. Require the reason on the server as well as in the dialog. Reuse normal time-entry persistence and billing reconciliation. In that transaction, record the actor, owner, entry ID, reason, and changed fields through the audit helper. If auditing fails, roll back the edit. Do not expose reasons on tickets or to client users.
5. Leave self-editing, existing approval transitions, and integrations unchanged. The ordinary delegated timesheet can still create or delete entries under its existing rules; editing an existing entry goes through the audited correction action on tickets or in Time Entry Approval.

## Acceptance criteria

- Grant and revoke via the role matrix; Approve or Update alone does not let a user correct another person's entries through either surface.
- Edit eligible open/submitted entries from both surfaces; confirm the reason is required and the resulting audit record identifies the actor and original owner.
- Reject blank reasons, invisible or out-of-scope entries, and approved/invoiced entries at the server boundary. Verify failed audits leave the entry unchanged.
- Check that existing self-edit, time-sheet approval, and time-entry billing tests still pass.

See [features](features.json), [test cases](tests.json), and [implementation notes](SCRATCHPAD.md).
