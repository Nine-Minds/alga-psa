# Contact groups: portal access to shared tickets

Fourth step of building contact groups on the client portal visibility groups. A ticket can carry a contact group of its client (`tickets.contact_group_id`). Members of that group now work with the ticket in the client portal as its requester does.

## Rule

The rule is one more grant in the ticket predicate, `packages/authorization/src/portal/visibility.ts`, in both of its forms: `applyTicketVisibilityFilter` (SQL) and `ticketMatchesVisibility` (in memory).

1. Client and board limits come first. A ticket on a board the contact may not see, or on a board hidden from the portal, stays out whatever it is shared with.
2. Contacts with client scope and client administrators see every ticket of their boards already. Nothing changes for them.
3. Under contact scope, a ticket is visible when its group is in `visibilityGroupIds`, next to the requester, reports, billing-profile and watcher grants.

`visibilityGroupIds` holds the contact's own memberships in groups of its current client, limiting or not. It is read on every request, so access ends with the next one. A membership row in another client's group is never in it, and a manager does not get the groups of their reports.

The group column and the ids are optional inputs. A caller that leaves either out shows less, never more.

## Who asks the predicate

| Surface | Entry point |
|---|---|
| Portal list, details, documents | `client-tickets.ts`: `getClientTickets`, `getClientTicketDetails`, `getClientTicketDocuments` |
| Dashboard totals and activity, appointment requests | `dashboard.ts`, `appointmentRequestActions.ts` |
| REST list, search and get by id | `TicketService.applyClientTicketScope` |
| Kernel `contact_visibility` template | `ticketRecordAuthorization.ts`, `ticketReadAuthorization.ts`, and the record builders in `ticketActions.ts` and `optimizedTicketActions.ts` |
| Comment files, document links, original email | `canReadTicket`, `documentAssociationTargetAuthorization.ts`, `portalAttachments.ts`, the `email-html` route |
| Service request summary | `clientServiceSummary.ts` |

Staff-only readers (time entries, the co-managed delivery provider, MCP events) do not evaluate portal visibility and are unchanged.

## Write gates

Each portal action asks for `ticket:update` first, then the gate below. None of the gates has a rule for groups of its own, so a member can do what the requester can.

| Write | Gate |
|---|---|
| Reply | `addClientTicketComment` → `resolveVisibleTicket` |
| Edit or delete a comment | `updateClientTicketComment`, `deleteClientTicketComment` → `resolveVisibleTicket`, own comments only |
| Change status, close and reopen | `updateTicketStatus` → `resolveVisibleTicket` |
| Upload a file for a reply | `assertDocumentUploadAllowed` → `canWriteAttachmentTicket` → `canWriteTicket` |
| Claim the uploaded file for the comment | `reconcileCommentAttachments` → `canWriteAttachmentTicket` |
| Link a document to the ticket | `assertAuthorizedAssociationTarget` → `canAccessAttachmentTicket` |
| Finish the description of a new ticket | `finalizeClientTicketDescription` → `canWriteAttachmentTicket`, and only the user who entered the ticket. A step of creating a ticket, so not open to members. |

## What the portal shows

- Everyone who can open the ticket sees the group's name, in the list and on the details page. The group's id is not sent.
- Contacts who are in at least one group get the filter **Shared with my groups** on the ticket list.
- The REST API keeps `contact_group_id` and `contact_group_name` hidden from portal sign-ins.

Email to group members, and anything on the staff side, is not part of this step.
