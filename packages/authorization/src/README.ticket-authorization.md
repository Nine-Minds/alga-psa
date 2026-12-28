# Ticket mutation authorization

Call `authorizeTicketRecordMutation` inside the transaction that will write the ticket or its association. It locks the tenant-qualified ticket with `FOR UPDATE` first, then reads and retains the principal and authorization rows with `FOR SHARE`. Reuse the returned row for validation, update comparisons and child cleanup. Keep network and storage operations out of this transaction. Preflight is suitable for early denial. Always decide again in the write transaction. Bulk operations should process each ticket in its own transaction to preserve per-ticket results.

The stored row must pass read and the requested update or delete action. Delete independently requires `ticket:delete` RBAC. Where the caller supplies a separate kernel, its decision further restricts the canonical decision on the freshly resolved subject. Effective and acting service principals must each pass, with their own membership, bundle and visibility context. A request-local or preflight snapshot must never supply the locked decision.

Client, board and primary-assignee changes are evaluated against the resulting ticket using read, update and candidate create policy. This applies even to an actor who can update the current placement. Dedicated team commands check the stored and resulting team and assignee under read and update scope. They retain the same locked ticket and do not require create scope. Co-managed placement and billing-profile restrictions apply independently. The resulting record must remain in scope when a restricted actor moves or hands off a ticket.

`authorizeTicketRecordCandidate` takes the same transaction as the insert and evaluates create scope using the candidate's client, board, contact, billing profile, team, assignee and entering user. Asset-originated creation resolves these values and checks the resulting candidate before issuing a ticket number, inserting the ticket or writing its associations. An inherited billing profile is resolved by the server and must belong to the ticket client. The insert also verifies contact ownership under a retained contact-row share lock.

Auto-close supplies a server-only symbol. Shared co-managed edits supply the collaboration authority and retain their domain-specific field and side-effect restrictions. Only trusted server code can supply either capability.

Share locks retain existing rows through commit. A concurrent insert of a previously absent policy row can take effect after the locked decision. Lock acquisition across joint identities follows user ID order.
