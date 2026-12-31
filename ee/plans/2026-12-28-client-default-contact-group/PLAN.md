# A client's default contact group for new tickets

A client can have one contact group that new tickets are shared with when nobody names a group. The
ticket then behaves exactly like one whose group was picked by hand: the members get the ticket
emails and can open the ticket in the client portal. The requester stays as it is.

## Rules

- **One default per client**, stored as `client_portal_visibility_groups.is_client_default` with a
  partial unique index on `(tenant, client_id)`. A flag on the group needs no cleanup when the group
  is deleted and cannot name a group of another client.
- **Three states on create.** `contact_group_id` `undefined`: nobody said, the default applies.
  `null`: explicitly none, kept. An id: chosen, checked to be a group of the ticket's client.
- **Boards can opt out** with `boards.use_client_default_contact_group` (on for existing and new
  boards). A group chosen by hand applies on every board.
- The default never makes a create fail. Without a default, or if the group is gone, the ticket is
  created without a group.
- Existing tickets never change. Moving a ticket to another client drops the group, as before, and
  does not fill in the new client's default.

The rule lives in `shared/lib/tickets/ticketContactGroup.ts`; `TicketModel.createTicket` calls it, and
so do the two writers that insert the row themselves (RMM alerts, Huntress incidents). Reading and
setting the default goes through `shared/models/clientDefaultContactGroup.ts` for the screens, the
REST API and workflows. Setting it locks the client's groups, so two people choosing at the same time
leave one default, and writes the audit entry `contact_group_default_changed`.

## Which tickets take the default

| # | How the ticket is created | Takes the default |
|---|---|---|
| 1 | Add ticket form | Yes, shown in the form before saving; can be changed or removed |
| 2 | Quick ticket from a call | Yes |
| 3 | Ticket from a device | Yes |
| 4 | Duplicate of one ticket | No, copies the source's group or its absence |
| 5 | Batch duplicate | No, copies the source's group or its absence |
| 6 | Ticket templates and recurring tickets | Yes |
| 7 | REST API | Yes when `contact_group_id` is left out; `null` means none |
| 8 | Inbound email | Yes |
| 9 | Inbound webhook | Yes |
| 10 | Workflow `tickets.create` | Only with `use_client_default_contact_group` |
| 11 | Workflow email actions | Yes, they are the inbound email path |
| 12 | RMM alerts | Yes |
| 13 | Huntress incidents | Yes |
| 14 | Automatic tickets from calls | Yes |
| 15 | Device maintenance | Yes |
| 16 | Quote-order import | Yes |
| 17 | Teams, staff | Yes |
| 18 | Teams, guest | No |
| 19 | Client portal | No |
| 20 | Service requests | No |
| 21 | Contract renewal reminder | No, it is an internal work item |
| 22 | CSV import, REST create with `entered_at` | No, a record of the past |
| 23 | Data migration | No, a record of the past |
| 24 | `EmailService.createTicketFromEmail` | Removed, nothing called it |

A client's own user who creates a ticket through a staff action or the REST API is treated like the
client portal: nothing there tells them that colleagues would see the ticket.

## Where it is set

- **Client → Contact groups:** a star on each group. Starring another group moves the default,
  clicking it again removes it. People who may not edit the client's groups see the star on the
  default group only.
- **Client → Details:** "Default contact group" under "Default contact". Both places show and change
  the same value.
- **REST API:** `is_client_default` on the contact group (create, update, read). Client responses
  carry the read-only `default_contact_group_id`.
- **Workflows:** `clients.set_default_contact_group` sets it, or clears it with `null`.

Deleting the default group asks for confirmation, for staff and for a client admin in the portal
settings, and says what stops. A merge keeps the surviving client's default and moves the other
client's groups without theirs. A client copied by a workflow has no groups, so no default.

## Where the group shows in the ticket list

In the Contact column, under the contact, or alone when the ticket has no contact. There is no
separate group column on screen. Print and export keep one, and a saved view sorted by group still
sorts.

## Workflows

- `tickets.create`: `use_client_default_contact_group`, off by default. An explicit group wins.
- `clients.find`: `include_default_contact_group` returns `default_contact_group` for later steps.
- `clients.find` with `include_primary_contact` returned the client's oldest active contact. It now
  returns the stored default contact, or null when none is set or it is inactive.

## Workspace export and import

Contact groups stay behind in a workspace export, so no default group travels. The board setting stays
behind with them: a board that is switched off arrives switched on. The export and the import review
say so for the boards when at least one is off, before anybody stars a group in the new workspace.

## Decisions

1. General feature; no mode that only sends the closing email.
2. The star and the Details field are two views of one value.
3. Email tickets take the default.
4. The board setting is on for existing and new boards.
5. `tickets.create` opts in, so an existing workflow that uses it creates the same tickets as before.
   The email actions and `assets.create_maintenance_ticket` (rows 11 and 15) take the default without
   being asked, like the inbound email and maintenance tickets they stand for.
6. The default can be set and cleared from workflows and the REST API.
7. The `clients.find` default contact is fixed as part of this work.

## Not included

- A default per board, contact or location; several defaults for one client.
- Any change to who gets which email, to portal visibility rules, to the default contact or to
  billing recipients.
- Applying a default to tickets that already exist.
