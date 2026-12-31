# Limit client portal visibility

A contact group is a named set of a client's contacts. When **Limit what members see in the client portal** is on for a group, the group also controls which tickets, devices and projects its members can access. Such a group has three independent scopes: **Ticket visibility**, **Device visibility** and **Project visibility**. New and existing groups default every scope to **All of this client's …**. Contacts without a group, or only in groups that do not limit the portal, keep full access to their client's tickets, devices and projects.

Service requests work the other way round: every contact sees their own and those of their reports, and a group can add more, whether or not it limits the portal. See [Service requests](#service-requests).

A contact can be in several groups of its client. See [Contacts in several groups](#contacts-in-several-groups).

## Hide a board from the portal entirely

A per-board toggle in **Settings → Ticketing → Boards** controls whether a board is visible in the client portal at all. When **Show in client portal** is turned off for a board, that board is removed from every portal surface — ticket lists, the ticket creation picker, dashboard totals, and the REST API — regardless of which contact groups a contact belongs to. A contact group that lists the board still grants no portal access while the switch is off.

This lets you keep internal workflow boards (staging queues, triage boards, engineering escalations) invisible to clients without updating every contact group. A hidden pill appears on the board row in board settings to flag boards currently excluded from the portal.

Boards hidden this way are also invisible to client administrators; the board-level switch is the highest-priority portal access control and cannot be overridden by group membership.

## Controlling visibility through groups

MSP staff manage groups in the client's **Contact groups** view, next to **Contacts** on the client page and in the client drawer. A client administrator can manage the same groups in **Client Settings → Contact groups**.

1. Create or edit a contact group.
2. Turn on **Limit what members see in the client portal**. It starts off for groups created by MSP staff and on for groups created in the client portal.
3. Select the boards its members can access. A limiting group with no selected boards gives no ticket access.
4. Choose a scope for **Ticket visibility**, **Device visibility** and **Project visibility**. **All of this client's …** shows everything the client has. **Only their own …** limits members to the records described below.
5. Choose **Service request visibility**. It applies with the limit on or off.
6. Save the group and add the appropriate contacts to it.

Turning the limit off shows members all of the client's tickets, devices and projects again, unless another group limits them. It does not change which service requests they see. The boards and scopes stay stored and apply when it is turned back on.

The group list shows the scopes of each limiting group as `Tickets: … · Devices: … · Projects: … · Service requests: …`, and only the service request setting for the others.

Client administrators always see everything, whatever the groups say. Board restrictions from the groups still apply to client administrators for tickets.

You can also choose a contact's groups on the contact itself: its **Portal** tab lists all groups of the client. Groups and members are available through the REST API too, under `/api/v1/clients/{id}/contact-groups` and `/api/v1/contacts/{id}/contact-groups`.

## Contacts in several groups

For tickets, devices and projects only groups that limit the portal count. For service requests every group counts.

- **Tickets:** each group grants its own boards with its own ticket visibility, and the grants add up. A contact in a group with **All of this client's tickets** on Support and in a group with **Only their own tickets** on Projects sees every Support ticket and only their own Projects tickets. When both groups list the same board, the contact sees every ticket on it.
- **Devices and projects:** these have no board, so the widest choice among the groups applies.
- **Service requests:** each group adds what it shares. **Entire company** in any group wins. Otherwise the contact also sees the requests of the members of those groups that are set to **Contact group and reports**. A group set to **Own requests and reports** adds nobody, whatever the contact's other groups say.
- **Service request summary report:** a contact who sees only their own tickets on some of their boards does not get the ticket figures of the report.

A service request form offered to a contact group is offered to everyone who is in it, whatever other groups they are in.

A group can also fill **Also send invoices to**, in the client's billing settings or on a billing profile: **Add group** copies its active members with a valid email address into the list, once. The list does not follow the group, so people who join or leave it later are not added or removed. A group is never a billing contact.

## Managers: who reports to whom

Each contact can have a **Reports to** contact. Set it on the contact in the PSA (**Contacts → Edit**), on the portal user's profile in **Client Settings → Users**, or through the REST API (`manager_contact_id`). The manager must be a different contact at the same client, and the chain cannot loop. Changing a contact's client clears their manager, their reports and all their contact groups; deleting a contact clears the link on everyone who reported to them.

A manager's "own" records include those of everyone below them in the tree, directly or through other managers. This applies to every scope that is set to **Only their own …**. A contact with no reports sees only their own.

A manager always sees the [service requests](#service-requests) of those people, answers included, even with no contact group.

## Tickets

With **Only their own tickets**, a member sees a ticket on that group's boards when any of these is true:

- they are the ticket's contact, or the contact is one of their reports;
- the ticket belongs to a billing profile they have been granted ticket access to, or to the client's default profile when that profile is granted;
- they are an active contact watcher (CC) on the ticket;
- they are in the contact group the ticket is shared with, whether or not that group limits the portal.

Ordinary members cannot see tickets with no contact unless one of the other rules applies. To make one visible, assign a contact to the ticket, add the person as a watcher, or grant the billing profile. Tickets created in the client portal are assigned to the submitting contact. Tickets created by staff, email or integrations may have no contact, so review them before switching a group to **Only their own tickets**.

A manager does not inherit the tickets their reports watch, nor the ones shared with a group that only a report is in; watching and group membership only count for the person themselves.

### Tickets shared with a contact group

A ticket's **Contact group** opens it to every member of that group as if they were its requester: they find it in their list, reply, attach files, and close or reopen it. The requester stays the same.

Sharing never overrides boards. A member who is limited to other boards, or a ticket on a board hidden from the portal, stays without access. Access ends with the next request after the contact leaves the group or the group is removed from the ticket.

Everyone who can open the ticket sees the group's name on it. Contacts who are in a group can filter their ticket list by **Shared with my groups**. Members who already see all of the client's tickets see the same tickets as before.

Members are also emailed about the ticket. Every active member with an email address gets the emails the requester gets, addressed to them, in their own language and with their own reply address:

- the ticket is created, updated or closed;
- a team or the first technician is assigned;
- your team posts a public reply, including the files attached to it;
- the ticket is about to close automatically, on boards whose auto-close rule sends a warning.

The rest follows the requester's emails too:

- **Don't notify the customer** silences members as well. So does switching off a client email in the notification settings.
- Internal notes and replies written by the client side are not sent to members. Neither is a change of the contact group itself.
- Someone who is also the requester, a watcher or copied on the reply gets one email, not two.
- A member who answers by email adds a comment to the ticket as themselves. The auto-close warning is the exception: it has no reply address of its own, for the requester either. To keep the ticket open, add a comment in the portal or answer an earlier email about the ticket.
- On bundled tickets, each bundled ticket's own group is emailed about that ticket.
- A member who cannot open the ticket in the portal, for example because of a board limit, is still emailed.

The ticket's activity history shows each round: which group was notified and how many members were reached. If no active member has an email address, it says that nobody was notified.

The restriction applies to ticket lists, details, documents, dashboard totals and activity, and API access. A direct ticket link does not grant access. Comments and status changes require access to the ticket.

## Devices

A device can be assigned to a contact (**Assigned to**) in the PSA asset form, the quick-add form, or the REST API (`contact_name_id`). The contact must belong to the device's client and cannot be a shared mailbox. Moving a device to another client, including an RMM sync that re-maps it, clears the assignment.

With **Only their own devices**, a member sees devices assigned to them or to someone who reports to them. **Unassigned devices are hidden** from ordinary members, the same way tickets with no contact are. After switching a group to this scope, the Devices tab can look empty until the devices have been assigned.

A ticket that has a device linked still shows the device's name, tag and type to its viewer when they cannot open the device itself. The dashboard device count and maintenance feed follow the same scope. Creating a ticket for a device requires that the device is visible to the user.

## Projects

Projects already have a contact. With **Only their own projects**, a member sees projects whose contact is them or one of their reports. Projects with no contact are hidden from ordinary members. The scope covers the projects list and details, phases, tasks and statuses, task and project documents, the billing summary and the dashboard project count and recent projects. Being added to a project another way does not grant access; a project membership table is not part of this feature.

## Service requests

Answers in a request form can be sensitive, for example in HR or offboarding forms. A contact therefore sees only their own requests and those of their direct and indirect reports, unless a contact group shares more. This is also the rule for a contact in no group.

**Service request visibility** on a contact group has three choices:

| Choice | Members see |
| --- | --- |
| **Own requests and reports** (default) | Their own requests and those of their direct and indirect reports |
| **Contact group and reports** | Also the requests of the other members of this group |
| **Entire company** | Every request of the client, including requests without a contact |

- The setting applies whether or not the group limits the portal, so a group can share HR requests without restricting HR tickets.
- Only groups of the contact's own client count, and only members who belong to that client.
- A manager sees the requests their reports made, not the ones their reports see through a group.
- Client administrators see every request of their client.
- A change to the setting, a member leaving, a deleted group and a contact moving to another client all take effect with the next request.

The rule covers My Requests, request details, the confirmation after submitting, recent requests, the dashboard count and activity, and search. Who may submit a form is separate and does not change.

**After the upgrade:** portal users who are in no group, or only in groups that do not limit the portal, no longer see the requests of their coworkers. Groups that limit the portal and show **All of this client's tickets** start with **Entire company**, so their members see what they saw before. Every other group starts with **Own requests and reports**.

**Requests that create a ticket:** the ticket's description contains the form answers by default. Whoever can open that ticket in the portal can read them there, including the members of the contact group the ticket is shared with, whatever this setting says.

### Security policies

A security policy (Settings > Security > Policies) can narrow this further, never widen it. Its rule for contacts who share a contact group with the viewer means exactly that, whatever the group's setting: a request counts when its contact is in at least one group with the viewer. Under such a rule:

- a client administrator in no group sees no service requests;
- a manager sees the requests of a report only if they share a group;
- a contact who is in a group sees their own requests, and one in no group does not.

Such a policy covers the client portal and search. The staff screens under Service Requests follow the service catalog permissions and ignore it. The policy simulator cannot check service requests yet, so verify the result in the client portal.

## What does not change

- Hiding a board from the portal and the per-board toggle above still win over every group.
- MSP staff access is unchanged.
- Invoices, billing and contracts are not scoped by contact.
- There are no location or department groups; use **Reports to** for people and billing-profile grants for a site's tickets.

## Default visibility for new ticket replies

Under **Settings > Ticketing > Display**, enable **Default ticket replies to
Internal** to start new MSP ticket replies as internal notes for every team
member. This tenant-wide setting is off by default, preserving the existing
Client reply behavior.

The setting applies to both the grid timeline and the classic conversation
composer. Users can still switch an individual reply to Client. In the classic
view, explicitly selecting the Client, Internal, or Resolution tab keeps that
tab's existing composer behavior. Replies within existing threads still inherit
their parent comment's visibility, and client portal replies are unchanged.

## Default for "Don't notify the customer"

Under **Settings > Notifications > Email > Settings**, next to **Enable
Notifications**, turn on **Start tickets with "Don't notify the customer"
ticked** to start every such checkbox ticked
for every team member. This tenant-wide setting is off by default, preserving
the existing behavior where each action notifies the customer unless the agent
ticks the box.

It is a notification policy, so it is stored as the
`notification_settings.default_dont_notify_customer` boolean column (added by
migration `20261102190256_add_default_dont_notify_customer_to_notification_settings`,
default `false`) beside the tenant-wide `is_enabled` switch. The settings form
requires `settings:read` to view and `settings:update` to change it. The MSP
layout reads it once on the server and hands it to every ticket surface, so
dialogs open with the right value without a client-side fetch.

The setting covers every place the checkbox appears: comments, status changes
(including bulk status changes), contact changes, ticket closure and resolution,
bulk assign / priority / due-date dialogs, and the mobile ticket screens. Only
the customer box is pre-ticked — "also don't notify agents" always starts off,
because silencing the internal team is a much larger change in behavior than a
routine "don't email me" request.

The setting only supplies the starting value. An agent can untick (or tick) the
box for any single action and that choice is what is saved; the default never
overwrites a deliberate selection. If the settings read fails, the checkboxes
fall back to unticked. The mobile app receives the same flag through its
capabilities endpoint, so an older server simply leaves mobile checkboxes off.
