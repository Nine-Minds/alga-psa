# Contact groups: who sees a client's service requests

Fifth step of building contact groups on the client portal visibility groups. Each group says whose service request submissions its members see in the client portal (`client_portal_visibility_groups.service_request_scope`).

The feature is Robert Isaacs's, from PR #4926. His plan is next to this file. It was written for one group per contact, stored on `contacts.portal_visibility_group_id`; that column is gone, so where the two plans differ, this one applies.

## Rule

`packages/authorization/src/portal/visibility.server.ts` resolves it, and `visibility.ts` holds the predicates every reader uses.

1. Everyone sees their own requests and those of their direct and indirect reports. Client administrators see every request of the client.
2. Groups only add, and they add up. `client` in any group gives every request of the client, including those without a contact. Otherwise the members of the groups that are themselves set to `group` are added. A group set to `contact` adds nobody, whatever the other groups say.
3. The setting applies to every group, limiting or not. `limits_portal_visibility` is about tickets, devices and projects.
4. Only groups of the contact's own client count, and only members who belong to it.
5. A manager gets the requests of the reports, not what the reports see through their groups.

A stored null reads as `contact`. It never falls back to `ticket_scope`, which holds `client` as a filler on groups that do not limit.

## Statements

The groups are read once per request. Two reads can follow, both plain `IN` or equality lookups that a distributed database can route:

- the members of the contact's groups, when the contact is in at least one group;
- the reports, unless the contact sees every request of the client. Before, this read ran only when a limiting group was set to "own records".

On the measured hot path (a ticket opened by a contact in no group) that is one more statement.

## The policy rule `same_visibility_group`

It means "the record belongs to a contact who shares at least one contact group with the viewer". It reads its own list (`sameGroupContactIds`), so it means the same under every setting. A policy narrows what the setting already allows. A viewer in no group matches nothing, a client administrator included, and a report counts only when it shares a group.

## Decisions

1. The setting is outside the limit switch, in the form and in the rule. Sharing HR's requests must not require restricting HR's tickets.
2. Contacts in no group stop seeing coworkers' requests. The answers can be sensitive. Customers will notice, so it belongs in the release notes.
3. The policy rule means "shares any contact group", as above.
4. No note beside the option that copies answers into the ticket (see below).
5. Three migrations instead of two: fill in batches with a check that is not yet validated, validate it separately, and the search projection. Existing limiting groups that show all tickets start with `client`; all other groups start with `contact`.

## Known gap

A ticket created from a request contains the form answers by default (`includeFormResponsesInDescription`, on unless stored as false). Whoever can open that ticket in the portal reads them, including the members of the ticket's contact group. The form editor has no control for the option, so a note about it would not help anyone. A later card can add the control and the note together.

## Not part of this step

Live ticket status, technician comments, attachment downloads and replies on request pages (the second slice of PR #4926), who may submit a form, ticket visibility, billing.
