# Contact groups: ticket emails to the ticket's contact group

Sixth step of building contact groups on the client portal visibility groups. A ticket can carry a contact group (`tickets.contact_group_id`), which opens it to the group's members in the portal. This step emails them about it.

## Rule

A member is treated like the requester. Whenever the requester's client email is due, every active member of the ticket's group with an email address gets the same message: template, notification subtype, subject, content, attachments and thread headers. Contact, language and reply token are the member's own. There is no board or tenant switch.

What the requester receives does not change. Members are written to last, and an address that already got the event's email is skipped.

## Audience

| Event | Members |
| --- | --- |
| Ticket created, updated, closed | Yes |
| Team assigned, or first technician assigned outside the creation window | Yes |
| Reassignment between technicians | No |
| Public reply by the MSP side | Yes, with its files |
| Internal note | No |
| Reply by the client side | No, it goes to staff only |
| Co-managed ticket, `requester` audience | Yes, unless the client side wrote it |
| Co-managed ticket, `shared_it` or `organization_private` | Never |
| Bundle master: reply or close | The master's group, and each bundled ticket's own group with that ticket's copy |
| Event with contact notifications suppressed | No |
| Change of nothing but the contact group | No |
| Board rules, team fallback, status-entered rules, mentions | No, these are staff emails |
| Billing, invoice and survey emails | No |

One-off Cc and Bcc stay on the requester's message only. The seat technician boundary is unchanged.

## How it is built

- `contactGroupMembershipQuery` (`packages/authorization/src/portal/contactGroupMembers.server.ts`) says who is a member: a membership row counts only while the contact is at the group's client. Portal access and email both use it.
- `shared/lib/tickets/ticketContactGroupRecipients.ts` resolves the recipients of any number of tickets in one statement. A ticket without a group costs no statement.
- `server/src/lib/eventBus/subscribers/contactGroupRecipients.ts` sends the copies and records the round. One member's failure is logged and never rethrown, because a redelivered event would mail the requester again.
- `ticketCommentEmailAudience.ts` admits current members to a public comment's files. A former member loses them, including links in emails already sent.

## What staff see

Each round writes one `TICKET_CONTACT_GROUP_NOTIFIED` row to the ticket's activity, with the group, the number of members with an email address and the number reached. Both timelines show it. A suppressed event writes no row.

The row is a record of an email, not activity on the ticket: it does not postpone auto-close or the time-in-status trigger, and does not mark the ticket as changed in the list.

A bundled ticket's copy quotes the master's reply. If the member may not receive that reply's files or content on the bundled ticket, the send is dropped later than this count, so the count can be too high. The same happens today with a bundled ticket's requester.

## Decisions

1. Members who cannot open the ticket in the portal are emailed anyway.
2. Each email round is a line in the activity history.
3. Members of a bundled ticket's group get that ticket's copy.
4. On co-managed tickets members get `requester` replies only.
5. No contact opt-out exists today: notification preferences are stored per user, and the client emails are sent to contacts without checking any. None was added.

## Not part of this step

- Portal bell notifications for members.
- An email when a group is first put on a ticket.
- Carrying the group onto a ticket created from a late reply.
- A contact opt-out.
- The auto-close warning (`ticketAutoCloseWarningSubscriber.ts`). It goes to the requester through a separate subscriber and was not in the approved list, so members do not get it.
