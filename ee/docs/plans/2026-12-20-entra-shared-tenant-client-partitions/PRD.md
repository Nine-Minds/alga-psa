# Shared Microsoft 365 directories across AlgaPSA clients

2026-12-20 · Ready for breakdown · Enterprise Edition

## 1. Problem and outcome

An MSP serves four independently operated and billed companies whose people share one Microsoft Entra directory. A single active client mapping forces the MSP to collapse operational boundaries or leave people out of sync. Each company needs its own contacts, portal context, contracts and license quantities. Each can also have multiple billing profiles.

Let an administrator partition one managed directory across any number of clients, preview every ownership change, then run the same decision on every sync. Preserve a simple setup for existing single-client directories. A change of employer must never silently move ticket history, duplicate a license holder or grant technician rights.

## 2. Three design decisions

1. **Resolve directory ownership once.** A deterministic resolver consumes one directory snapshot and all active sibling rules. Preview, contact sync and the per-client license-holder projection use its results. A future billing-profile classifier can refine a resolved client using the same facts.
2. **Reconcile the identity lifecycle explicitly.** Compare the previous link with the decision. Plan joins, updates, transfers, exclusions, departures and returns before writing. Apply the consequences to contacts, portal access, pending invitations and existing co-managed seats. Retries must converge.
3. **Keep ownership and authorization independent.** One directory identity has at most one current client owner within an MSP. The authorization system decides which resources an IT technician may use. A contact, group match or billing profile alone grants no technician rights. Future grants spanning multiple clients must be possible without duplicating the contact.

### Boundaries

Deliver the directory resolver, isolated sync, license-holder read contract, portal behavior and reconciliation with existing co-managed seats. Preserve the current one-client seat model and workspace boundaries. Automatic profile membership and billing, a Marketplace consumption adapter, multi-client technician grants, automatic seat purchasing or assignment, and workspace federation are separate work. No client merges, invoice changes or new authentication provider.

## 3. Administrator and end-user journeys

- In Entra integration settings the MSP administrator opens one managed directory, adds client rows, picks groups or domains, optionally narrows by company or department, and sets exclusion and portal policy per row. Existing single mappings still work without extra setup. Adding a second client requires explicit rules for both.
- Preview groups results by client and shows counts and drill-downs for joins, updates, transfers, exclusions, departures, unchanged, unassigned and ambiguous users. Show both sides of moves and any portal, invitation or seat consequences. Use standard Alga components, client names, domains, group display names and readable errors. Never display raw UUIDs.
- The administrator can correct rules and preview again. Saving persists a validated configuration. A real sync adds unresolved cases to the needs-decision queue. Show the competing clients and reasons. Correction and re-evaluation must clear resolved items. A dry run writes no domain data or queue entries.
- A portal user signs in with Microsoft and reaches the correct client's records. A transferred user who remains entitled signs in to the new client only. A technician gets access only through a separate approved arrangement.

## 4. Mapping model and configuration

Within an Alga tenant, identify each active assigned mapping by (tenant, managed_tenant_id, client_id). The managed record resolves to the external Entra tenant ID. Keep these identifiers distinct. Add a forward EE migration replacing the active directory-only uniqueness constraint with partial uniqueness on this triple. Preserve at most one active unassigned suggestion per directory, including the null-client case. Retain tenant-scoped foreign keys and include the distribution column in all unique indexes. Preserve existing rows, pending suggestions, mapping IDs, overrides, links and portal settings.

Store validated, versioned partition criteria and optional exclusion-deactivation override per mapping. Existing tenant and managed-directory filters determine the eligible population. The mapping narrows it. Omitted overrides inherit existing defaults, explicit false is meaningful. Keep existing eligibility, exclusion patterns, group exclusions and shared-mailbox protections. A single legacy row without a partition can match all eligible people. Never widen a remaining explicit partition after a sibling is removed.

Support exact normalized email domains and UPN suffixes, security and Microsoft 365 group IDs, and optional exact normalized department and companyName. Treat values within a field as alternatives and populated fields as conjunctive. Email and UPN are distinct fields. Trim and case-fold textual comparisons, require whole domains, and keep group identity stable across display name changes. An absent attribute on a fully read user fails that criterion. Unavailable directory data makes the evaluation incomplete. Require at least one positive group, domain or UPN selector per shared row. Validate groups belong to the directory and clients to the acting MSP.

Read, preview, confirm, remap and unmap by mapping identity. Validate the complete proposed sibling set, including untouched rows, in a serialized update. A duplicate client, invalid rule or stale revision rejects the whole change. Re-evaluate before applying any preview. Never infer a departure solely from deleting a mapping. Show affected links and require an explicit reconciliation path for orphaned ownership before removing or retargeting a live mapping. Keep sibling settings and sync jobs intact.

## 5. Resolver and downstream contract

Evaluate each (Alga tenant, Entra tenant ID, Entra object ID) against one coherent snapshot of directory users, group memberships, effective eligibility and all sibling mappings. Fetch required attributes and all pages. Distinguish confirmed negative membership from failed, unavailable or incomplete data. A delta run must load enough prior facts to decide every affected sibling or defer that identity for a fresh read. A client-specific run cannot decide ownership using only its own filter.

| Result | Consumer behavior |
| --- | --- |
| Exactly one eligible match | Return the client, mapping, stable identity and matched criteria. Compare with the prior owner. |
| No match or excluded | No new owner. Apply the prior owner's exclusion policy only on reliable evidence. |
| Multiple matches | Record all competing rules for review. Preserve the prior link pending resolution. Suppress new provisioning and license allocation. |
| Incomplete facts | Defer affected decisions and retry. Never treat absence from an incomplete read as departure or zero usage. |
| Authoritative disabled or deleted identity | Reconcile departure against the verified prior owner even if group membership changed. Preserve existing mailbox exceptions. |

Expose an EE typed, read-only projection keyed by MSP, managed directory, client and snapshot revision. Return each resolved holder's stable object ID and distinct assignedLicenses SKU identifiers, plus completeness and unresolved counts so a consumer can withhold an incomplete total. Exclude ambiguous, unowned, departed and ineligible holders. Prove one holder per SKU across sibling clients. No contact creation prerequisite, charge writes or second implementation of filters.

A future profile refinement consumes only a unique owner plus directory facts and may return an active profile belonging to that client. No profile is required today. Never propagate a prior client's profile on transfer. Leave pricing and defaults to the existing billing engine. Portal profile visibility and contact membership are separate permissions.

## 6. Lifecycle and isolated mutations

Generate a transition per identity from the previous canonical owner and new decision. Use that same transition for previews and real runs, including initial, manual, scheduled and reconciliation paths. At commit serialize by identity and check the prior owner, mapping revision and snapshot freshness. A stale worker must re-evaluate. Guard normal link, match, queue resolution, creation and deactivation by MSP, directory and client. Only the explicit transfer command touches both sides. Keep the directory-wide single-owner invariant. An unconditional upsert must never overwrite another client's link.

| Transition | Required effect |
| --- | --- |
| Join or return | Match within the destination client. Reuse a verified existing contact or create one. Queue ambiguous local matches. Restore only permitted sync-managed state. |
| Same owner | Update synchronized fields once. Preserve manual data, unrelated contacts and existing history. Email changes do not create a second identity. |
| Transfer A to B | Release A's active link and end A access. Mark the A contact inactive when its effective deactivateExcludedContacts is enabled. Otherwise keep its local record. Reuse or create B's contact and bind the sole current link. Preserve A's tickets, history and billing records. Evaluate B's portal policy independently. |
| Confirmed exclusion without a destination | Honor the prior mapping's deactivateExcludedContacts policy. When enabled, disable that contact and link and reconcile access. When disabled, retain the record and surface the discrepancy for review. Never count excluded holders. |
| Disabled or confirmed deleted | Disable only the verified linked contact and link, reconcile associated access, and leave sibling clients untouched. A partial page or transient Graph error is insufficient evidence. |
| Uncertain ownership | Hold ownership changes and new grants, queue confirmed conflicts once, and allow a later corrected decision to converge. |

Use a transaction for related local changes where possible. For actions crossing service boundaries, persist pending work atomically with the transition, deduplicate retries and expose incomplete reconciliation. Block access that has lost its authority before enabling replacement access. A failed transfer may leave the identity safely pending, never active in both clients. Replays must preserve unrelated roles, historical data and seat capacity.

## 7. Portal and co-managed authority

Evaluate portal provisioning mode, entitlement group and membership mode, default role and workflow settings per mapping. Resolve Microsoft sign-in through the existing account and contact path. Validate the effective client and contact after sign-in as well as the Alga tenant. On transfer, invalidate stale access and re-evaluate destination roles and profile restrictions before enabling the verified account. Preserve sign-in continuity where entitled. Never merge accounts by email alone or transfer old grants. Route conflicting email, identity link or contact evidence to review. An internal technician and a portal user have distinct roles even when using the same email address.

For a verified departure, transfer away from a client or policy-driven deactivation, reconcile any pending invitation or active seat linked to that source contact and arrangement. Use co-managed lifecycle commands to withdraw invitations and revoke invalid assignments. Verify denial on the next request. Respect existing capacity and assignment cleanup semantics. If a legacy assignment has no reliable contact link, require manual reconciliation and surface the unresolved access explicitly. Do not revoke by email or change unrelated seats, ordinary MSP users or customer workspaces. An arrival or return cannot auto-grant or restore a seat. An overlap across companies is an ownership conflict, never evidence for broader authority.

## 8. Delivery order, risks and rollout

1. Introduce compatible mapping storage and the pure resolver with typed outcomes. Retain the single-mapping write restriction until all runtime consumers can handle siblings.
2. Adopt the decisions in sync planning, preview, the license projection and scoped contact transitions. Verify replay and concurrency against migrated databases.
3. Integrate portal and co-managed lifecycle handling. Test moves, departures and failure recovery before opening multi-client writes.
4. Enable validated multi-mapping APIs, editor and reconciliation together. Demonstrate the four-client workflow end to end.

Keep Entra implementation and migrations under ee/. Use existing service boundaries for co-managed behavior. Keep CE stubs inert and run the CE build and runtime boundary checks if shared interfaces change. Apply existing integration-admin permissions on reads and writes and check submitted tenant, mapping, group and client relationships server-side.

The main risks are a partial directory read causing mass deactivation, older workers treating the first sibling as the whole directory, and a stale portal or seat retaining access. Drain incompatible workers before exposing multi-mapping. If rollback is needed, stop affected sync and edits, retain data and restore a compatible reader. Refuse a down migration while siblings would violate old uniqueness. Never silently choose a surviving mapping.

## 9. Acceptance and open questions

Demonstrate four persisted clients under one directory, unchanged single-client behavior, preview and sync parity, isolated leaver handling, a conflict corrected by rule edits, a transfer with both exclusion settings, and correct Microsoft login on both sides of a move. Verify stale access denial for portal and seat, no automatic new seat, no cross-client mutation, and no double counting of assigned licenses. Exercise real PostgreSQL and Citus constraints, concurrent retries and an incomplete directory read. The feature and test checklists define the traceable scope.

No blocking product questions remain for breakdown. At implementation, confirm which existing worker carries snapshot freshness and which service owns session invalidation on the target branch. Record those choices in the scratchpad. Decisions on profile selection and multi-client technician grants belong to their follow-up designs.
