# Contact groups: several groups per contact

Second step of building contact groups on the client portal visibility groups. A contact used to be in at most one group (`contacts.portal_visibility_group_id`). It can now be in any number of groups of its own client.

## Data

- `client_portal_visibility_group_contacts (tenant, group_id, contact_name_id, created_at, created_by)` holds the memberships. It is distributed on `tenant` next to the group tables.
- There is no client column. A membership counts only while the contact and the group belong to the same client, so every reader joins the group.
- All writes go through `shared/models/contactGroupMembership.ts`: staff screens, client portal and REST API.

## What a member sees in the portal

Only groups that limit the portal take part. A group that does not limit neither adds nor removes access. The rule lives in `packages/authorization/src/portal/visibility.server.ts`.

| Area | Rule |
|---|---|
| Tickets | Each group grants its own boards with its own ticket scope, and the grants add up. A board that is in both a "client" and a "contact" group is a "client" board. |
| Devices, projects | They have no board, so the widest scope of the groups applies. |
| Client administrators | Every ticket on the boards of all their limiting groups; every device and project. |
| Service request audience | `contact.group.id in [...]` matches a contact in any of the groups; `not_in` excludes a contact in any of them. |

A contact with "client" boards and "contact" boards has the effective scope `contact`, plus `wholeClientBoardIds`. Code that does not know that field shows less, never more. For the same reason the service summary report leaves out its ticket sections for such a contact.

## Migrations

1. `20261224090000` creates the table and copies every assignment whose group belongs to the contact's client. Other assignments granted nothing and are logged, not copied.
2. `20261224090100` drops the column's foreign key, so a group can be deleted. The column itself stays.

Readers and writers use the memberships from this release on. The column is removed by a later release, once no running release selects it (the upgrade-order CI gate enforces this). That removal must not copy the column into memberships again. Rolling back the second migration refills the column, only for contacts in exactly one group.

### Release window

Old pods keep working against the new schema, but they read and write the column, not the memberships. A group change made in new pods is not visible to old ones, and an assignment made in old pods after the first migration is not copied.

## REST API

Eleven operations under `/api/v1/clients/{id}/contact-groups` and `/api/v1/contacts/{id}/contact-groups`, with `contact:read` to read and `contact:update` to write. Contact responses carry `contact_groups`, and a client change reports `removedGroups`.

`ApiContactGroupController` is not in `apiAuthInventory.contract.test.ts`: that list is for controllers with their own copy of the API-key check, and this one uses the base class `authenticate`.

Left for later: a `contact_group_id` filter on `GET /api/v1/contacts`, and group ids in the contact create and update bodies.

## Citus

Checked on `citusdata/citus:12.1` with every table involved distributed on `tenant`: both migrations, their rerun, the refusal and the rollback, and `EXPLAIN` of the resolver, member lists and counts, membership writes, the mixed ticket list, the attachment list and audience reach. Every statement is a single-shard query.
