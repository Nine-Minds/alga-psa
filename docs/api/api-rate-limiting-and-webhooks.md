# API Rate Limiting and Webhooks

This document covers two related public API behaviors:

- Authenticated `/api/v1/*` requests are protected by per-key rate limiting.
- Ticket and project lifecycle events can be delivered to tenant-managed outbound webhooks.

## Rate Limiting

### Scope

Rate limiting applies to authenticated public REST API requests that use
`x-api-key`.

It does not apply to:

- health/version endpoints
- internal runner/storage/scheduler/invoicing/client/service endpoints
- mobile auth endpoints

### Default Limits

- Burst capacity: `120` requests
- Sustained refill: `60` requests per minute

That is equivalent to roughly `1` request per second sustained with a burst of
`120`.

Limits are tracked per `(tenant, api_key_id)`.

### Success Headers

Successful authenticated responses include:

- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`

Example:

```http
HTTP/1.1 200 OK
X-RateLimit-Limit: 120
X-RateLimit-Remaining: 87
Content-Type: application/json
```

### 429 Responses

When a key exceeds its bucket, the API returns `429 Too Many Requests` with:

- `Retry-After`: integer seconds until a token is available
- `X-RateLimit-Limit`
- `X-RateLimit-Remaining`
- `X-RateLimit-Reset`: ISO 8601 timestamp

Example:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 12
X-RateLimit-Limit: 120
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 2026-05-05T14:22:31.000Z
Content-Type: application/json
```

```json
{
  "error": {
    "message": "Too many requests",
    "code": "RATE_LIMITED",
    "details": {
      "retry_after_ms": 12000,
      "remaining": 0
    }
  }
}
```

### Observation Mode Versus Enforcement

Rollout can run in observation mode with `RATE_LIMIT_ENFORCE=false`.

In observation mode:

- the same limit calculation still runs
- the same rate-limit headers still appear
- throttled requests are logged for analysis
- the request is allowed through instead of returning `429`

In enforcement mode (`RATE_LIMIT_ENFORCE=true`), throttled requests return
`429`.

### Client Guidance

- Treat `429` as retryable.
- Use `Retry-After` first if present.
- Back off per key, not globally across unrelated tenants/keys.
- Do not assume a successful request means the next one will also succeed
  immediately if `X-RateLimit-Remaining` is low.

## Ticket Webhooks

### Supported Events

Ticket webhooks support these event types in v1:

- `ticket.created`
- `ticket.updated`
- `ticket.status_changed`
- `ticket.assigned`
- `ticket.closed`
- `ticket.comment.added`
- `ticket.response_state_changed` fires when a ticket's response-tracking state transitions between `awaiting_client` and `awaiting_internal`. It is emitted by all comment paths: the MSP UI, the REST API, the client portal, and inbound email replies. Only one event fires per state transition; a reply that does not change the state produces no event. A client reply on a child ticket of a bundle in `sync_updates` mode also moves an open master to `awaiting_internal`, so it can produce two events: one for the child and one for the master. Response-state tracking must be enabled in **Settings → Ticketing** for the event to fire. The payload includes `previous_response_state`, `new_response_state`, and `response_state` (always equal to `new_response_state`); `comment` and `comments[]` entries carry `author_type`, and `contact_id` / `contact_name` when a contact wrote them.
- `ticket.priority_changed`
- `ticket.unassigned`
- `ticket.reopened`
- `ticket.sla_stage_breached`
- `ticket.external_link.added`, `ticket.external_link.updated` and `ticket.external_link.removed`; see [External Link Events](#external-link-events)

### Transition Events

`ticket.priority_changed`, `ticket.unassigned`, `ticket.reopened` and `ticket.sla_stage_breached` each report one specific change, with the fields that describe it. The fields appear on that event
only, except `previous_status_id` and `previous_status_name`, which `ticket.status_changed` also carries. All of them
can be selected in `payload_fields.ticket` and used as `event_filter` condition fields.

| Event | Sent when | Added fields |
| --- | --- | --- |
| `ticket.priority_changed` | A ticket moves from one priority to another. Setting the first priority does not send it. | `previous_priority_id`, `previous_priority_name`, `new_priority_id`, `new_priority_name` |
| `ticket.unassigned` | The assigned user is removed and nobody replaces them. A reassignment sends only `ticket.assigned`, and removing only the team sends nothing. | `previous_assigned_to`, `previous_assigned_to_name` |
| `ticket.reopened` | A closed ticket moves to an open status. | `previous_status_id`, `previous_status_name` |
| `ticket.sla_stage_breached` | A ticket is closed after its SLA resolution deadline. | `sla_policy_id`, `sla_policy_name`, `sla_stage`, `sla_target_at`, `sla_breached_at`, `sla_overdue_seconds` |

**SLA breaches are reported at close.** `ticket.sla_stage_breached` is not sent when the deadline passes, so it does
not tell you about a late ticket that is still open. It is not sent for a missed first response: `sla_stage` is
always `resolution`, and `sla_breached_at` is the time of the close. A ticket that is reopened and closed late again
sends it again. The event follows `ticket.closed`; a close that sends no `ticket.closed` sends no breach either.

**Some changes are not reported.** In these cases the ticket changes, but neither the event nor `ticket.updated` is
sent. If you need every change, also read the tickets through the REST API from time to time.

| Event | Not sent when |
| --- | --- |
| `ticket.priority_changed` | The priority is changed from the User Activities list. |
| `ticket.unassigned` | A user is deactivated and their tickets are left unassigned. |
| `ticket.unassigned` | The assignee is cleared on the asset maintenance page. |
| `ticket.unassigned` | A co-managed handoff, or the end of a co-managed seat arrangement, clears the assignee. The same applies when a workflow moves the ticket to a client outside the arrangement. |
| `ticket.reopened` | An email reply reopens the ticket, in some cases. `ticket.status_changed` is always sent, so subscribe to that event too. |

**Other events may arrive for the same change.** They are separate deliveries with different `event_id` values.

- A priority change, unassignment or reopen through the REST API also sends `ticket.updated`.
- On the ticket screen and in bulk ticket actions it also sends `ticket.updated`, unless the same save closes the ticket
  or assigns it. That save sends `ticket.closed` or `ticket.assigned` instead.
- A reopen from the client portal or the User Activities list sends no `ticket.updated`. A change made by a workflow, an
  inbound webhook, Microsoft Teams or a ticket bundle may not send it either.
- A reopen also sends `ticket.status_changed`.

The notification suppression flags below are always `false` on these four events, even when the operator suppressed
notifications. Read them from the event that accompanies the change.

### External Link Events

These events report a link between a record in AlgaPSA and a record in another system, such as a Jira issue. They exist
for tickets, projects and project tasks:

| Event | The link is on |
| --- | --- |
| `ticket.external_link.added`, `.updated`, `.removed` | A ticket or one of its comments |
| `project.external_link.added`, `.updated`, `.removed` | A project |
| `project.task.external_link.added`, `.updated`, `.removed` | A project task or one of its comments |

`data` is the usual body of the ticket, project or task, plus `external_link`:

```json
"external_link": {
  "link_id": "abababab-abab-abab-abab-abababababab",
  "entity_type": "project_task",
  "entity_id": "99999999-9999-9999-9999-999999999999",
  "system": "jira",
  "external_id": "OPS-42",
  "external_parent_id": null,
  "realm": "acme.atlassian.net",
  "url": "https://acme.atlassian.net/browse/OPS-42",
  "title": "Inventory legacy mailboxes",
  "relationship": "mirror",
  "external_status": "In Progress",
  "external_updated_at": "2026-12-31T09:15:00.000Z"
}
```

- `entity_type` is `ticket`, `comment`, `project`, `project_task` or `project_task_comment`, and `entity_id` is that record.
- `url` is the stored address, or the one the system's URL pattern gives, custom systems included. It is `null` when
  there is neither.
- `.updated` is not sent when nothing changed, or only the time of the last sync (`last_synced_at`) did.
- On `.removed`, `external_link` describes the link as it was. Deleting a comment on a project task keeps its links, and
  their later changes are still delivered.
- Deleting a ticket, a project or a task removes its links without a `.removed` event. A project task that is deleted sends
  `project.task.deleted`.
- In a co-managed workspace, a link on a task comment is delivered only when the comment's thread is explicitly shared.
- `external_link` can be selected in `payload_fields.ticket` and `payload_fields.project`. Endpoints with `payload_mode`
  `ids_only` receive `link_id` instead, with the ids of the ticket, project or task.

### Notification Suppression

`ticket.created`, `ticket.updated`, `ticket.assigned`, and `ticket.closed`
payloads carry two boolean flags that reflect whether notifications were
suppressed when the operation was performed:

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `suppress_contact_notifications` | boolean | `false` | `true` when the contact (end-customer) was not notified about this update. |
| `suppress_internal_notifications` | boolean | `false` | `true` when all notifications were suppressed — neither internal users nor the contact were notified. Implies `suppress_contact_notifications`. |

Both fields are always present in the payload and default to `false`.
Integrations that forward ticket events to an external system can read these
flags to avoid double-notifying contacts when the MSP operator already chose
to suppress the native notification.

### Ticket Origin

Ticket payloads carry two fields that say where the ticket came from:

| Field | Type | Meaning |
| --- | --- | --- |
| `ticket_origin` | string or null | The channel that created the ticket: `internal` (an MSP user in the app), `client_portal`, `inbound_email`, `api`, or `recurring` (generated from a recurring ticket schedule). |
| `source` | string or null | A free-form label recorded by the code path that created the ticket, such as `web_app`, `client_portal`, or `recurring_ticket`. It is not a closed enum. |

Base routing logic on `ticket_origin` and treat `source` as extra detail.
Either field can be `null`, and consumers should accept `ticket_origin` values
they do not recognize. Both are selectable in `payload_fields.ticket` and can be
used as `event_filter` condition fields. For example,
`{ "field": "ticket_origin", "operator": "in", "value": ["client_portal", "inbound_email"] }`
delivers only tickets that customers opened themselves. The workflow
`tickets.find` action now also returns `source` and `assigned_team_id` for each
ticket.

### Change Origin

`origin` says which door the change behind the delivery came through. It is on
every `ticket.*` and `project.task.*` delivery, as an object with `kind` and,
where one applies, `id`:

| `kind` | The change was made | `id` |
| --- | --- | --- |
| `ui` | on a screen of the app or the client portal | none |
| `api_key` | through the REST API with a user's API key; the mobile app and MCP clients signed in as a user count as this | the API key |
| `service_principal` | through the REST API or an MCP client as a service principal, also when it acts for a user | the service principal |
| `workflow` | by a workflow step, whatever started the workflow | the workflow |
| `inbound_webhook` | directly by an inbound webhook | the inbound webhook |
| `inbound_email` | by an email that created or updated a ticket | the email provider |
| `integration` | by an integration connection; reserved, not sent yet | the connection |
| `system` | by a scheduled job or as a follow-up of another event | none |

`origin` is `null` when the event does not say where it came from. Accept
kinds you do not recognize.

An integration that both writes to AlgaPSA and listens to its webhooks can skip
the deliveries its own writes caused, by comparing `origin.id` with the id of the
API key it writes with. To learn that id, change a ticket with the key and read
`origin.id` in the delivery. It is an identifier, not the key itself.

`origin` describes this change; `ticket_origin` and `source` describe how the
ticket was first created and stay the same for its whole life. A ticket from the
client portal that a technician edits is delivered with `ticket_origin`
`client_portal` and `origin.kind` `ui`. Who made the change is not part of
`origin`.

`origin` is delivered with every `payload_fields` setting and with `payload_mode`
`ids_only`. It is not a `payload_fields` value and cannot be used in an
`event_filter`.

### Delivery Envelope

Every outbound webhook is delivered as JSON:

```json
{
  "event_id": "6e8d9668-e7af-4a71-b734-9e3cb74b06b7",
  "event_type": "ticket.assigned",
  "occurred_at": "2026-05-05T14:10:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "ticket_number": "T-1042",
    "title": "Printer offline",
    "status_id": "33333333-3333-3333-3333-333333333333",
    "status_name": "Open",
    "priority_id": "44444444-4444-4444-4444-444444444444",
    "priority_name": "High",
    "client_id": "55555555-5555-5555-5555-555555555555",
    "client_name": "Acme Manufacturing",
    "contact_name_id": "66666666-6666-6666-6666-666666666666",
    "contact_name": "Jordan Smith",
    "contact_email": "jordan@example.com",
    "assigned_to": "77777777-7777-7777-7777-777777777777",
    "assigned_to_name": "Pat Lee",
    "assigned_team_id": null,
    "board_id": "88888888-8888-8888-8888-888888888888",
    "board_name": "Support",
    "category_id": "99999999-9999-9999-9999-999999999999",
    "subcategory_id": null,
    "is_closed": false,
    "entered_at": "2026-05-05T13:55:00.000Z",
    "updated_at": "2026-05-05T14:10:00.000Z",
    "closed_at": null,
    "due_date": null,
    "ticket_origin": "client_portal",
    "source": "client_portal",
    "origin": { "kind": "ui" },
    "tags": ["printer", "onsite"],
    "suppress_contact_notifications": false,
    "suppress_internal_notifications": false,
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222"
  }
}
```

### Example Payloads

#### `ticket.created`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-111111111111",
  "event_type": "ticket.created",
  "occurred_at": "2026-05-05T14:00:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "ticket_number": "T-1042",
    "title": "Printer offline",
    "status_name": "Open",
    "priority_name": "High",
    "client_name": "Acme Manufacturing",
    "tags": [],
    "suppress_contact_notifications": false,
    "suppress_internal_notifications": false,
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "ui" }
  }
}
```

#### `ticket.updated`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-222222222222",
  "event_type": "ticket.updated",
  "occurred_at": "2026-05-05T14:05:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "ticket_number": "T-1042",
    "title": "Printer offline at front desk",
    "status_name": "Open",
    "tags": ["printer"],
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "api_key", "id": "13131313-1313-1313-1313-131313131313" },
    "suppress_contact_notifications": false,
    "suppress_internal_notifications": false,
    "changes": {
      "title": {
        "previous": "Printer offline",
        "new": "Printer offline at front desk"
      }
    }
  }
}
```

#### `ticket.status_changed`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-333333333333",
  "event_type": "ticket.status_changed",
  "occurred_at": "2026-05-05T14:07:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "ticket_number": "T-1042",
    "status_id": "33333333-3333-3333-3333-333333333334",
    "status_name": "In Progress",
    "previous_status_id": "33333333-3333-3333-3333-333333333333",
    "previous_status_name": "Open",
    "tags": [],
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "workflow", "id": "14141414-1414-1414-1414-141414141414" }
  }
}
```

#### `ticket.assigned`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-444444444444",
  "event_type": "ticket.assigned",
  "occurred_at": "2026-05-05T14:10:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "assigned_to": "77777777-7777-7777-7777-777777777777",
    "assigned_to_name": "Pat Lee",
    "status_name": "In Progress",
    "tags": [],
    "suppress_contact_notifications": false,
    "suppress_internal_notifications": false,
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "ui" }
  }
}
```

#### `ticket.closed`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-555555555555",
  "event_type": "ticket.closed",
  "occurred_at": "2026-05-05T16:20:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "status_name": "Closed",
    "is_closed": true,
    "closed_at": "2026-05-05T16:20:00.000Z",
    "tags": [],
    "suppress_contact_notifications": false,
    "suppress_internal_notifications": false,
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "ui" }
  }
}
```

#### `ticket.comment.added`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-666666666666",
  "event_type": "ticket.comment.added",
  "occurred_at": "2026-05-05T14:25:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "ticket_number": "T-1042",
    "status_name": "In Progress",
    "tags": [],
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "inbound_email", "id": "15151515-1515-1515-1515-151515151515" },
    "comment": {
      "text": "Scheduled onsite visit for 3 PM.",
      "author": "Pat Lee",
      "timestamp": "2026-05-05T14:25:00.000Z",
      "is_internal": false,
      "author_type": "internal"
    }
  }
}
```

`author_type` identifies whether the comment was posted by an MSP agent or by a client through the client portal. Possible values are `"internal"` (an MSP team member wrote the comment), `"client"` (a contact replied via the client portal), or `null` (the author type is unknown, for example on comments created before this field was tracked). Use `author_type` to distinguish client-initiated replies from agent replies without a separate user-record lookup.

The `author` field is always populated. For comments from an internal user or contact, `author` carries their display name. For inbound-email comments whose sender does not match any contact or user record, `author` is resolved from the message's sender name and email address. If no sender identity is available, `author` falls back to `"System"`.

Comment payloads never include attachments.

#### `ticket.priority_changed`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-777777777777",
  "event_type": "ticket.priority_changed",
  "occurred_at": "2026-05-05T14:30:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "ticket_number": "T-1042",
    "priority_id": "44444444-4444-4444-4444-444444444445",
    "priority_name": "Urgent",
    "previous_priority_id": "44444444-4444-4444-4444-444444444444",
    "previous_priority_name": "High",
    "new_priority_id": "44444444-4444-4444-4444-444444444445",
    "new_priority_name": "Urgent",
    "tags": [],
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "ui" }
  }
}
```

#### `ticket.unassigned`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-888888888888",
  "event_type": "ticket.unassigned",
  "occurred_at": "2026-05-05T14:35:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "ticket_number": "T-1042",
    "assigned_to": null,
    "assigned_to_name": null,
    "previous_assigned_to": "77777777-7777-7777-7777-777777777777",
    "previous_assigned_to_name": "Pat Lee",
    "tags": [],
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "ui" }
  }
}
```

#### `ticket.reopened`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-999999999999",
  "event_type": "ticket.reopened",
  "occurred_at": "2026-05-06T09:00:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "ticket_number": "T-1042",
    "status_id": "33333333-3333-3333-3333-333333333333",
    "status_name": "Open",
    "is_closed": false,
    "previous_status_id": "33333333-3333-3333-3333-333333333335",
    "previous_status_name": "Closed",
    "tags": [],
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "ui" }
  }
}
```

#### `ticket.sla_stage_breached`

```json
{
  "event_id": "11111111-aaaa-bbbb-cccc-aaaaaaaaaaaa",
  "event_type": "ticket.sla_stage_breached",
  "occurred_at": "2026-05-07T11:30:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "ticket_id": "22222222-2222-2222-2222-222222222222",
    "ticket_number": "T-1042",
    "status_name": "Closed",
    "is_closed": true,
    "closed_at": "2026-05-07T11:30:00.000Z",
    "sla_policy_id": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    "sla_policy_name": "Standard",
    "sla_stage": "resolution",
    "sla_target_at": "2026-05-07T10:00:00.000Z",
    "sla_breached_at": "2026-05-07T11:30:00.000Z",
    "sla_overdue_seconds": 5400,
    "tags": [],
    "url": "https://algapsa.com/msp/tickets/22222222-2222-2222-2222-222222222222",
    "origin": { "kind": "ui" }
  }
}
```

## Project Webhooks

### Supported Events

Project webhooks fire for both project-level and project-task lifecycle changes:

- `project.created`
- `project.updated`
- `project.status_changed`
- `project.assigned`
- `project.closed`
- `project.completed` — **deprecated alias** for `project.closed`. Existing subscribers continue to receive it; new integrations should subscribe to `project.closed`.
- `project.task.created`
- `project.task.updated`
- `project.task.status_changed`
- `project.task.assigned`
- `project.task.completed`
- `project.task.unassigned`
- `project.task.deleted`
- `project.task.checklist.updated`
- `project.task.comment.added`
- `project.task.comment.updated`
- `project.task.comment.deleted`
- `project.external_link.added`, `project.external_link.updated`, `project.external_link.removed`
- `project.task.external_link.added`, `project.task.external_link.updated`, `project.task.external_link.removed`

Task events fire for every way a task can change: the project screens, My Activities, the REST API, workflow steps, inbound webhooks, imports and templates, and side effects such as deleting a status, a phase or a project. One write can produce several events: moving a task to another status sends `project.task.updated` (with `changes`) and `project.task.status_changed`, plus `project.task.completed` when the new status is closed. Changing only the order of tasks inside a status sends nothing.

`project.task.assigned` is sent when somebody assigns the task. When the assignee changes as a by-product (a template is applied, a removed user's tasks are reassigned, or a user logs their own time on an unassigned task and so takes it over), only `project.task.created` or `project.task.updated` is sent, with the assignee in the payload.

### Payload Allowlist and Correlation Keys

Project-level and task-level events share a **single `project` allowlist** in the `payload_fields` configuration; you cannot allowlist task fields independently of project fields.

These keys are always retained regardless of the allowlist:

- `project_id` — present on every project-family delivery.
- `task_id` — additionally retained on every `project.task.*` delivery.
- `origin` — additionally retained on every `project.task.*` delivery; see [Change Origin](#change-origin). Project-level events do not carry it.

Comment events also carry `comment` and `comment_id`, and checklist events carry `checklist` and `checklist_items`, and [external link events](#external-link-events) carry `external_link`; all of them can be left out through the allowlist.

Project-level events also carry `phases` and `task_counts` unless the allowlist leaves them out. In each phase, `status_name` is the phase's status as it is stored, for example `In Progress` or `not_started`; `status_id` is always `null`, because a phase status has no id.

The supported allowlist values are documented inline in `payload_fields` on the `POST /api/v1/webhooks` request schema (and in the source of truth at `server/src/lib/webhooks/payloadFields.ts`).

### Delivery Envelope

Every outbound webhook is delivered as JSON. Project-level event example:

```json
{
  "event_id": "abc12300-1111-2222-3333-444444444444",
  "event_type": "project.assigned",
  "occurred_at": "2026-05-12T10:00:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "project_name": "Acme Onboarding",
    "wbs_code": "01.02.03",
    "description": "Initial cutover engagement.",
    "status_id": "55555555-5555-5555-5555-555555555555",
    "status_name": "In Progress",
    "is_closed": false,
    "client_id": "66666666-6666-6666-6666-666666666666",
    "client_name": "Acme Manufacturing",
    "contact_name_id": "77777777-7777-7777-7777-777777777777",
    "contact_name": "Jordan Smith",
    "contact_email": "jordan@example.com",
    "assigned_to": "88888888-8888-8888-8888-888888888888",
    "assigned_to_name": "Pat Lee",
    "start_date": "2026-05-01",
    "end_date": "2026-07-31",
    "budgeted_hours": 120,
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333"
  }
}
```

Project-task envelope (`project.task.*` events) carries a flattened task record alongside the parent project identifiers:

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-555555555555",
  "event_type": "project.task.assigned",
  "occurred_at": "2026-05-12T10:30:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "project_name": "Acme Onboarding",
    "client_id": "66666666-6666-6666-6666-666666666666",
    "client_name": "Acme Manufacturing",
    "task_id": "99999999-9999-9999-9999-999999999999",
    "phase_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    "phase_name": "Discovery",
    "task_name": "Inventory legacy mailboxes",
    "status_id": "55555555-5555-5555-5555-555555555556",
    "status_name": "In Progress",
    "is_closed": false,
    "assigned_to": "88888888-8888-8888-8888-888888888888",
    "assigned_to_name": "Pat Lee",
    "estimated_hours": 8,
    "actual_hours": 0,
    "due_date": "2026-05-20",
    "priority_id": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
    "priority_name": "High",
    "wbs_code": "01.02.03.01",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333?taskId=99999999-9999-9999-9999-999999999999",
    "origin": { "kind": "service_principal", "id": "12121212-1212-1212-1212-121212121212" },
    "tags": ["onboarding"]
  }
}
```

### Example Payloads

#### `project.created`

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-100000000000",
  "event_type": "project.created",
  "occurred_at": "2026-05-12T09:00:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "project_name": "Acme Onboarding",
    "status_name": "Planning",
    "client_name": "Acme Manufacturing",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333"
  }
}
```

#### `project.updated`

`changes` is a key-by-key diff of fields that changed in this update; absent fields did not change.

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-200000000000",
  "event_type": "project.updated",
  "occurred_at": "2026-05-12T09:15:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "project_name": "Acme Onboarding — Phase 1",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333",
    "changes": {
      "project_name": {
        "previous": "Acme Onboarding",
        "new": "Acme Onboarding — Phase 1"
      },
      "end_date": {
        "previous": "2026-07-31",
        "new": "2026-08-31"
      }
    }
  }
}
```

#### `project.status_changed`

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-300000000000",
  "event_type": "project.status_changed",
  "occurred_at": "2026-05-12T09:30:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "status_id": "55555555-5555-5555-5555-555555555555",
    "status_name": "In Progress",
    "previous_status_id": "55555555-5555-5555-5555-555555555550",
    "previous_status_name": "Planning",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333"
  }
}
```

#### `project.assigned`

See the [Delivery Envelope](#delivery-envelope-1) example above.

#### `project.closed`

`project.closed` fires when `is_closed` transitions to `true`.

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-400000000000",
  "event_type": "project.closed",
  "occurred_at": "2026-08-30T17:00:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "status_name": "Completed",
    "is_closed": true,
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333"
  }
}
```

#### `project.completed`

Same payload as `project.closed`, with `event_type` set to `project.completed`. Delivered for backwards compatibility alongside `project.closed`; new integrations should subscribe to `project.closed`.

#### `project.task.created`

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-500000000000",
  "event_type": "project.task.created",
  "occurred_at": "2026-05-12T10:05:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "project_name": "Acme Onboarding",
    "task_id": "99999999-9999-9999-9999-999999999999",
    "task_name": "Inventory legacy mailboxes",
    "phase_name": "Discovery",
    "status_name": "Not Started",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333?taskId=99999999-9999-9999-9999-999999999999",
    "origin": { "kind": "ui" },
    "tags": []
  }
}
```

#### `project.task.updated`

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-600000000000",
  "event_type": "project.task.updated",
  "occurred_at": "2026-05-12T10:10:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "task_id": "99999999-9999-9999-9999-999999999999",
    "due_date": "2026-05-22",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333?taskId=99999999-9999-9999-9999-999999999999",
    "origin": { "kind": "api_key", "id": "13131313-1313-1313-1313-131313131313" },
    "tags": ["onboarding"],
    "changes": {
      "due_date": { "previous": "2026-05-20", "new": "2026-05-22" },
      "tags": { "previous": [], "new": ["onboarding"] }
    }
  }
}
```

When `changes.tags` is present it carries the **authoritative post-change tag set**; clients should prefer it over the cached `tags` snapshot.

#### `project.task.status_changed`

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-700000000000",
  "event_type": "project.task.status_changed",
  "occurred_at": "2026-05-12T10:20:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "task_id": "99999999-9999-9999-9999-999999999999",
    "status_id": "55555555-5555-5555-5555-555555555556",
    "status_name": "In Progress",
    "previous_status_id": "55555555-5555-5555-5555-555555555551",
    "previous_status_name": "Not Started",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333?taskId=99999999-9999-9999-9999-999999999999",
    "origin": { "kind": "inbound_webhook", "id": "16161616-1616-1616-1616-161616161616" },
    "tags": ["onboarding"]
  }
}
```

#### `project.task.assigned`

See the project-task [Delivery Envelope](#delivery-envelope-1) example above.

#### `project.task.completed`

`project.task.completed` fires when a task transitions to a closed status.

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-800000000000",
  "event_type": "project.task.completed",
  "occurred_at": "2026-05-19T16:45:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "task_id": "99999999-9999-9999-9999-999999999999",
    "status_name": "Done",
    "is_closed": true,
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333?taskId=99999999-9999-9999-9999-999999999999",
    "origin": { "kind": "ui" },
    "tags": ["onboarding"]
  }
}
```

#### `project.task.unassigned`

Fires when a task is left with nobody assigned. `previous_assigned_to` is the user or team that had it. It does not fire for the tasks a removed user leaves behind: each of those sends only `project.task.updated`, with `assigned_to` in `changes`.

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-900000000000",
  "event_type": "project.task.unassigned",
  "occurred_at": "2026-05-19T17:00:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "task_id": "99999999-9999-9999-9999-999999999999",
    "task_name": "Inventory legacy mailboxes",
    "assigned_to": null,
    "assigned_to_name": null,
    "previous_assigned_to": "88888888-8888-8888-8888-888888888888",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333?taskId=99999999-9999-9999-9999-999999999999",
    "origin": { "kind": "ui" },
    "tags": ["onboarding"]
  }
}
```

#### `project.task.deleted`

Carries the task as it was just before it was deleted, in the project-task envelope. `tags` is left out, because the tags are removed with the task, and `url` points at the project. Deleting a phase or a project sends one event per task.

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-a00000000000",
  "event_type": "project.task.deleted",
  "occurred_at": "2026-05-20T08:00:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "project_name": "Acme Onboarding",
    "task_id": "99999999-9999-9999-9999-999999999999",
    "phase_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    "phase_name": "Discovery",
    "task_name": "Inventory legacy mailboxes",
    "status_name": "In Progress",
    "is_closed": false,
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333",
    "origin": { "kind": "ui" }
  }
}
```

#### `project.task.checklist.updated`

Fires once per save that changes the task's checklist, wherever the change was made. A task created with a checklist, duplicated with it, or made from a template sends it after `project.task.created`, with its items in `added`. Checklist changes never send `project.task.updated`.

`checklist` names the items the save touched:

- `added`: new items, also when they are added already done.
- `changed`: existing items whose text, description, assignee, done state, due date or position changed.
- `completed`: the items in `changed` that went from not done to done. An item that was unticked is only in `changed`.
- `removed`: deleted items.

`checklist_items` is the whole checklist at the time of delivery, in order. Item ids are stable: an item keeps its `checklist_item_id` until it is removed. Endpoints with `payload_mode` `ids_only` receive `task_id`, `checklist` and `origin`.

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-d00000000000",
  "event_type": "project.task.checklist.updated",
  "occurred_at": "2026-05-20T08:30:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "task_id": "99999999-9999-9999-9999-999999999999",
    "task_name": "Inventory legacy mailboxes",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333?taskId=99999999-9999-9999-9999-999999999999",
    "origin": { "kind": "ui" },
    "checklist": {
      "added": ["eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee2"],
      "changed": ["eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1"],
      "completed": ["eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1"],
      "removed": []
    },
    "checklist_items": [
      {
        "checklist_item_id": "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1",
        "item_name": "Export the mailbox list",
        "description": null,
        "assigned_to": null,
        "completed": true,
        "due_date": null,
        "order_number": 1
      },
      {
        "checklist_item_id": "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee2",
        "item_name": "Confirm shared mailboxes",
        "description": null,
        "assigned_to": null,
        "completed": false,
        "due_date": null,
        "order_number": 2
      }
    ]
  }
}
```

#### `project.task.comment.added` and `project.task.comment.updated`

The project-task envelope plus the comment. `text` is Markdown.

```json
{
  "event_id": "abc12300-aaaa-bbbb-cccc-b00000000000",
  "event_type": "project.task.comment.added",
  "occurred_at": "2026-05-20T09:00:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "project_id": "33333333-3333-3333-3333-333333333333",
    "task_id": "99999999-9999-9999-9999-999999999999",
    "task_name": "Inventory legacy mailboxes",
    "url": "https://algapsa.com/msp/projects/33333333-3333-3333-3333-333333333333?taskId=99999999-9999-9999-9999-999999999999",
    "origin": { "kind": "ui" },
    "comment_id": "cccccccc-cccc-cccc-cccc-cccccccccccc",
    "comment": {
      "comment_id": "cccccccc-cccc-cccc-cccc-cccccccccccc",
      "thread_id": "dddddddd-dddd-dddd-dddd-dddddddddddd",
      "parent_comment_id": null,
      "author_user_id": "88888888-8888-8888-8888-888888888888",
      "author_name": "Pat Lee",
      "text": "Mailbox list is **complete**.",
      "created_at": "2026-05-20T09:00:00.000Z",
      "updated_at": null
    }
  }
}
```

Task comments are internal notes; subscribe only endpoints that may read them. In a co-managed workspace, a comment is delivered only when its thread is explicitly shared; comments from private threads are never sent.

#### `project.task.comment.deleted`

Same envelope; `comment` holds only `comment_id`, `thread_id` and `parent_comment_id`.

## Client, Contact, and Client Location Webhooks

Twelve events cover the lifecycle of clients, contacts, and client locations. They use the same delivery envelope, signature, retry, auto-disable, event allowlist, and `entity_ids` filter as ticket and project events.

### Supported Events

| Entity | Events |
| --- | --- |
| Client | `client.created`, `client.updated`, `client.deactivated`, `client.deleted` |
| Contact | `contact.created`, `contact.updated`, `contact.deactivated`, `contact.deleted` |
| Client location | `client_location.created`, `client_location.updated`, `client_location.deactivated`, `client_location.deleted` |
| Quote | `quote.sent`, `quote.viewed`, `quote.approved`, `quote.accepted`, `quote.rejected`, `quote.expired`, `quote.converted`, `quote.conversion_reverted`, `quote.superseded`, `quote.cancelled` |
| Asset | `asset.created`, `asset.updated`, `asset.deleted`, `asset.checked_out`, `asset.checked_in` |
| Checkout | `checkout.requested`, `checkout.approved`, `checkout.rejected`, `checkout.accepted`, `checkout.declined`, `checkout.checkin_requested`, `checkout.overdue` |

### What Triggers Each Event

An event fires for the same change no matter where it was made.

| Event | Fires when | Made from |
| --- | --- | --- |
| `client.created` | A client is created. | Web UI, REST API, workflow actions (`clients.create`, `clients.duplicate`), CSV import, Xero client import, onboarding, Entra sync, client lookup, inbound email |
| `client.updated` | A client's fields change, its lifecycle status changes (prospect, active, former), or its primary contact changes. | Web UI, REST API, workflow actions, CSV import |
| `client.deactivated` | `is_inactive` goes from `false` to `true`. | Web UI, REST API, workflow actions |
| `client.deleted` | A client is deleted, or a client is merged into another one. For a merge, `client_id` is the **source** (merged-away) client. | Web UI, REST API, workflow actions, client merge |
| `contact.created` | A contact is created. | Web UI (including the client and contact dialog), REST API, workflow actions, contact CSV import, onboarding, inbound email and inbound webhooks, Entra sync, migration import, portal invitations, ticket import, marketing capture, 3CX |
| `contact.updated` | A contact's fields change. This includes a contact moved to another client (`client_id` in `changed_fields`) and a contact re-parented by a client merge. | Web UI, REST API, workflow actions, contact CSV import, bulk contact moves, inbound webhooks, Entra sync, client merge, portal and onboarding flows, marketing capture, 3CX |
| `contact.deactivated` | `is_inactive` goes from `false` to `true`. This includes each contact deactivated when you deactivate a client with "deactivate contacts": one `contact.deactivated` is sent per contact. | Web UI, REST API, workflow actions, Entra sync |
| `contact.deleted` | A contact is deleted. | Web UI, REST API, workflow actions |
| `client_location.created` | A location is created. | Web UI, REST API, CSV import, onboarding, Xero client import, workflow actions |
| `client_location.updated` | A location's fields change. This includes the implicit change when another location becomes the default (the previous default gets `is_default` in `changed_fields`, and a promoted location does too) and a location re-parented by a client merge. | Web UI, REST API, onboarding, Xero client import, workflow actions, client merge |
| `client_location.deactivated` | `is_active` goes from `true` to `false`. | Web UI, REST API |
| `client_location.deleted` | A location is deleted on its own. | Web UI, REST API |

Not every internal write is delivered. These do not produce events:

- Un-archiving is not a separate event. Reactivating a client or contact (including with the "reactivate contacts" choice) arrives as `client.updated` or `contact.updated` with `is_inactive` in `changed_fields`.
- Child records removed because their client was deleted, and the records seeded when a tenant is created or deleted. See [Delete and merge semantics](#delete-and-merge-semantics).

### Payload

Every delivery carries the standard envelope and a small `data` object:

- The entity id: `client_id`, `contact_id`, or `location_id`.
- `client_id` on contact and client location events, when the record belongs to a client. A contact with no client has no `client_id`.
- `changed_fields` on `*.updated` events, only when the change reported which fields changed. Names are snake_case.

Payloads never contain the record itself. Fetch the record from the REST API when you need its current values.

`client.created`:

```json
{
  "event_id": "0f5c2d8e-6a4b-4e0a-9d52-1c7b7f1e2a10",
  "event_type": "client.created",
  "occurred_at": "2026-10-20T14:10:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "client_id": "55555555-5555-5555-5555-555555555555"
  }
}
```

`contact.updated`:

```json
{
  "event_id": "7a1d4c52-93f0-4c1e-8a37-5d2f8b6e0c44",
  "event_type": "contact.updated",
  "occurred_at": "2026-10-20T14:12:30.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "contact_id": "66666666-6666-6666-6666-666666666666",
    "client_id": "55555555-5555-5555-5555-555555555555",
    "changed_fields": ["email", "phone_number"]
  }
}
```

`client_location.deleted`:

```json
{
  "event_id": "c3e90b17-2d6a-47f9-b1c8-0a9e4d7f3b21",
  "event_type": "client_location.deleted",
  "occurred_at": "2026-10-20T14:15:00.000Z",
  "tenant_id": "11111111-1111-1111-1111-111111111111",
  "data": {
    "location_id": "88888888-8888-8888-8888-888888888888",
    "client_id": "55555555-5555-5555-5555-555555555555"
  }
}
```

Use `payload_fields` to drop the optional keys (`client_id` on contacts and locations, `changed_fields`). The entity id is always sent.

### Entity ID Filter

For contact and client location events, an `entity_ids` filter matches either the record's own id or its parent `client_id`. Filter on a client id to receive every contact and location event for that client.

`event_filter` also supports `entity_types`, `conditions`, and `tags`; see "Event Filters" under Shared Webhook Mechanics. Client and contact records are taggable, client locations are not.

### Deactivated, Deleted, and Merge Semantics

- **Deactivated.** The record still exists and is marked inactive. Deactivating a client with "deactivate contacts" cascades: every previously active contact sends its own `contact.deactivated`. Only the `false` to `true` change fires `*.deactivated`. Turning the flag back off fires no `*.deactivated` and no separate event; look for `is_inactive` or `is_active` in `changed_fields` on the matching `*.updated` event.
- **Deleted.** The record is gone. Deleting a client does **not** send `contact.deleted` or `client_location.deleted` for its children. Treat a `client.deleted` as covering everything under that client.
- **Merge.** Merging client A into client B sends one `client.deleted` with A's id. B receives no event. Each contact and location that moved from A to B sends its own `contact.updated` or `client_location.updated` with the new `client_id` (B) and `changed_fields` of `["client_id"]`, published after the merge commits. A location that stops being the default in the process also sends `client_location.updated` with `is_default` in `changed_fields`.
- **Follow-up fetches.** If you fetch a record after a `*.deleted` event, a `404` is the expected answer. Treat it as success.

## Quote Lifecycle Webhooks

Quote events publish after the transaction commits. Ordinary edits and repeated writes of the same status do not emit lifecycle events. Linking an existing quote to an opportunity does not emit them either.

| Event | Fires when | Sources |
| --- | --- | --- |
| `quote.sent` | A quote becomes sent. Resending or sending a reminder does not fire it again. | MSP actions, REST, workflow actions |
| `quote.viewed` | The first client-portal view sets `viewed_at`. Later views do not fire it. | Client portal |
| `quote.approved` | Internal approval changes pending approval to approved. | MSP actions, REST, workflow updates |
| `quote.accepted` | A sent quote is accepted. | Client portal, MSP on behalf of the client, REST, workflow updates |
| `quote.rejected` | A quote becomes rejected. | Client portal, REST, workflow updates |
| `quote.expired` | A sent quote expires. Competing expiry paths produce one transition. | Scheduled expiry job, expiry on access in the application or workflow worker |
| `quote.converted` | Conversion creates draft destination records and changes the quote to converted. Combined conversion emits one event with both targets. | MSP actions, REST, workflow actions |
| `quote.conversion_reverted` | Deleting the only converted draft invoice returns the quote to accepted. A quote also linked to a contract keeps its status. | Invoice deletion |
| `quote.superseded` | A revision replaces an existing quote version. | MSP actions, REST |
| `quote.cancelled` | A quote becomes cancelled. | MSP actions, REST, workflow updates |

Use `event_filter.entity_ids` to match either the quote ID or its client ID. Use `payload_fields.quote` to select fields; `quote_id` is always included. The default payload carries quote number and version, client/contact/opportunity references, previous and new status, currency, total amount in minor units, actor type/ID, and the event timestamp. Legacy quotes may have a null quote number or client reference.

Acceptance includes `accepted_by_name`, `accepted_on_behalf`, and `selected_optional_item_ids`. Optional selections contain IDs only. Rejection includes `rejection_reason`. Conversion includes `conversion_targets` and destination IDs; a converted contract may still be a draft. Fetch `GET /api/v1/quotes/{id}` for line items, prices, and terms.

Treat `quote.conversion_reverted` and `quote.superseded` as retractions of earlier facts. The former includes `released_invoice_id`; the latter identifies `superseded_by_quote_id` and `next_version`. A later conversion has a new event ID. There is no generic `quote.status_changed` event, and submitting a quote for internal approval, requesting approval changes, or archiving a quote (`POST /api/v1/quotes/{id}/archive`) emits no event in this version.

```json
{
  "event_id": "43146901-a180-5d98-896c-3c8c550179ae",
  "event_type": "quote.accepted",
  "occurred_at": "2026-10-28T12:00:00.000Z",
  "tenant_id": "96228f61-4ec1-4ec4-84dc-91ed82977765",
  "data": {
    "quote_id": "b1ff62e5-f93c-4b5f-a04d-2bf9f740dcba",
    "quote_number": "Q-0042",
    "previous_status": "sent",
    "new_status": "accepted",
    "accepted_on_behalf": false,
    "selected_optional_item_ids": []
  }
}
```

Event IDs are stable for the tenant and recorded transition. Successful outbound deliveries retain a database receipt, so replay after Redis cache expiry does not create another successful delivery. Network failures still require idempotent consumers: a receiver can process a request before its response is lost.

## Asset Lifecycle and Checkout Webhooks

Asset events publish after the transaction commits and deliver asset identity, client, lifecycle, and checkout holder details.

| Event | Fires when | Sources |
| --- | --- | --- |
| `asset.created` | An asset is created. | Web UI, REST API |
| `asset.updated` | An asset's fields, assignment, group membership, or custody status change. | Web UI, REST API, custody updates |
| `asset.deleted` | An asset is deleted. | Web UI, REST API |
| `asset.checked_out` | An asset is checked out or assigned to a holder (contact, MSP user, location, asset, or client). | Identity tile, asset form, bulk update, REST API, checkout engine |
| `asset.checked_in` | An asset checkout is closed (returned or transferred). | Identity tile, asset form, REST API, checkout engine |

Use `event_filter.entity_ids` to match either the `asset_id` or its owning `client_id`. `asset_id` is always included in delivered payloads. Commercial fields (`purchase_cost`, `purchase_cost_currency`, `purchase_date`, `order_number`, `vendor_id`) are **opt-in only**: they are excluded by default even when `payload_fields` is `null` or `payload_fields.asset` is omitted, and are delivered only when explicitly listed in `payload_fields.asset`. License keys are never included in webhook payloads.

Pre-existing webhook rows created before `asset.*` events entered the registry remain non-delivering for those legacy `asset.*` names until an admin explicitly re-saves the webhook's `event_types`.

### Checkout Events

| Event | Fires when | Sources |
| --- | --- | --- |
| `checkout.overdue` | An open checkout becomes overdue. A checkout with an expected check-in date is due for that whole day in the tenant's timezone and becomes overdue at the next tenant-local midnight; one with an explicit check-in time becomes overdue at that time. Fires once per expected check-in, and only if the checkout is still open (a checkout returned on time never fires it). Changing the expected check-in on an open checkout re-arms it. | Hourly date-trigger scan (delivered within about an hour of the checkout becoming overdue) |

The payload carries `checkout_id` (always) plus `asset_id`, `client_id`, `item_kind`, `item_id`, `holder_kind`, `holder_id`, `holder_name` (the holder's display name), and `expected_checkin_at`. Use `event_filter.entity_ids` to match the `checkout_id`, `asset_id`, or `client_id`. The reminder sent ahead of the due date (the tenant's reminder lead time) and the due date itself are not webhook events.

## Checkout Request and Approval Webhooks

Checkouts of assets, software license seats, and accessory products can be requested and then approved or rejected by a second person. `checkout.*` events follow that approval flow. They use the `checkout` payload entity and publish after the transaction commits.

| Event | Fires when |
| --- | --- |
| `checkout.requested` | A checkout is recorded as `requested` instead of opening. This happens when a user explicitly requests an item, or, when the tenant's strict custody setting is on, when a user checks an MSP-owned item out to themselves. The item is not checked out yet. |
| `checkout.approved` | A user holding `asset_checkout:approve` approves a requested checkout and it opens. The approver cannot be the requester or the holder. The normal `asset.checked_out` event (and, for a transfer, the check-in events of the prior checkout) also fires. |
| `checkout.rejected` | A user holding `asset_checkout:approve` rejects a requested checkout. A note is required and is delivered as `rejection_note`. Reject has no requester restriction, so a requester with the approve permission can withdraw their own request. |
| `checkout.checkin_requested` | With strict custody on, the user holding an open checkout asks for it to be checked in. A repeat request changes nothing and does not fire again. |

**Strict custody.** The tenant setting `asset_checkout_settings.strict_custody` is off by default. With it off, check-in and transfer behave as before and `checkout.checkin_requested` never fires. With it on, the holder can never check in or transfer their own checkout (Admins and `asset_checkout:approve` holders included). The rule applies on every close path: asset, license seat, and product (accessory, consumable, component) check-in, loaner check-in, asset transfer, and holder reassignment from the asset edit form. While a check-in request is pending, only a different user who holds `asset_checkout:approve` can check the item in or transfer it; anyone else is refused with `checkin_approver_required`. A refused close writes nothing and publishes no event.

`checkout_id` is always included in delivered payloads, and `event_filter.entity_ids` matches the `checkout_id`, the `asset_id`, or the `client_id`. `payload_fields.checkout` accepts the asset and holder fields of the asset payload plus the request fields `requested_by_user_id`, `requested_at`, `approved_by_user_id`, `approved_at`, `rejected_by_user_id`, `rejected_at`, `rejection_note`, `checkin_requested_by_user_id`, and `checkin_requested_at`, and the acceptance fields `method`, `signer_name`, `accepted_at`, and `declined_at` (see below). Commercial fields follow the same opt-in-only rule as asset events.

### Checkout Acceptance Webhooks

A checkout can be marked as requiring acceptance, meaning the holder must acknowledge receipt of the item against the tenant's checkout agreement. Only checkouts of an asset or a software license seat to a contact or an MSP user can require acceptance; for other holder kinds the option is ignored. The tenant must have checkout agreement text set and the holder must have an email address, or the checkout is refused (`acceptance_agreement_missing`, `acceptance_recipient_email_missing`). The checkout still opens right away, with `acceptance_state` `pending`, and an acceptance request is created for the holder. Two events report the decision:

| Event | Fires when |
| --- | --- |
| `checkout.accepted` | The acceptance request on an open checkout is accepted. The checkout's `acceptance_state` becomes `accepted`. |
| `checkout.declined` | The acceptance request is declined. The checkout's `acceptance_state` becomes `declined`, but the checkout **stays open**: a decline does not check the item back in. |

Each decision fires once. A repeated decision on the same request changes nothing and publishes nothing. Requests that are already decided are never changed. Resending the acceptance link or marking the checkout accepted after a decline starts a new request, so a later `checkout.accepted` can follow an earlier `checkout.declined` for the same `checkout_id`. Checking the item in while acceptance is still pending cancels the request, and no event fires.

The payload sets `acceptance_state` to `accepted` or `declined` and adds:

| Field | Meaning |
| --- | --- |
| `method` | How the decision was recorded: `msp_marked` (an MSP user used **Mark accepted** and entered a required note), `email_link`, or `portal`. |
| `signer_name` | Who accepted or declined. For `msp_marked` this is the MSP user who marked it. An acceptance with no signer name falls back to the holder's display name. |
| `accepted_at` / `declined_at` | When the decision was recorded. |

The signer's email address, the agreement hash, and any free-text comment from the holder are never included in webhook payloads.

Holder-facing accept and decline pages (email link and client portal) are not available yet. Until they ship, `checkout.accepted` comes from **Mark accepted**, and `checkout.declined` has no trigger in the product. The events and payloads are delivered whether or not the `asset-checkout` feature flag is on, but the UI for requiring, resending, and marking acceptance appears only when the flag is on.

## Shared Webhook Mechanics

Signature, verification, delivery semantics, retry, and outbound rate limits apply to all webhook events regardless of family (ticket, project, client, contact, client location, quote, asset, checkout).

### Event Filters

`event_filter` narrows which events reach a webhook. Its four parts are AND-ed, and an absent or empty part is not a restriction:

| Part | Meaning |
| --- | --- |
| `entity_types` | Deliver only for these payload entities (`ticket`, `project`, `client`, `contact`, `client_location`, `quote`, `asset`, `checkout`). |
| `entity_ids` | Deliver only when the event names one of these ids (the record itself or, where the event declares one, its parent). |
| `conditions` | Deliver only when **every** condition holds. |
| `tags` | Deliver only when the entity carries **at least one** of these tags. |

Filters are evaluated against the full event payload, before the per-subscriber `payload_fields` allowlist is applied, so narrowing the delivered payload never widens the filter. You can filter on a field you do not receive.

A filter that could never match is rejected with `400` rather than accepted and left to mute the webhook silently: an unknown entity in `entity_types`, an entity no subscribed event produces, an unknown condition field, a `value` whose type the operator cannot use, or a `tags` filter with nothing taggable subscribed. The same check runs when you change `event_types` on an existing webhook, so narrowing a subscription away from its stored filter fails loudly instead of quietly stopping delivery.

```json
{
  "event_types": ["ticket.created", "ticket.status_changed"],
  "event_filter": {
    "conditions": [
      { "field": "board_id", "operator": "in", "value": ["b-1", "b-2"] },
      { "field": "is_closed", "operator": "equals", "value": false },
      { "field": "title", "operator": "contains", "value": "vpn" }
    ],
    "tags": ["escalated", "vip"]
  }
}
```

#### Condition fields

`field` is a dot-path into the delivery's `data` object. Its first segment must be a payload field of one of the subscribed entities — the same names listed inline in `payload_fields` on the `POST /api/v1/webhooks` request schema, plus the always-included correlation key (`ticket_id`, `project_id`, `client_id`, `contact_id`, `location_id`, `quote_id`). Later segments reach into nested groups, so `comment.is_internal` and `changes.status_id.new` both work. An unknown first segment is rejected with `400` at create and update instead of being accepted and ignored.

The opt-in sections `comments`, `phases`, and `task_counts` are hydrated after filtering and cannot be used as condition fields.

A field the event did not carry fails the condition — including `not_equals`, `not_contains`, and `not_in`. A filter never delivers on data that is absent. On a webhook subscribed to several entities, a condition therefore also blocks the entities whose payload has no such field: a `board_id` condition on a webhook subscribed to both `ticket.*` and `client.*` stops every client event. Use one webhook per entity when you need per-entity conditions.

#### Operators

Comparisons never coerce types; a mismatch fails rather than guessing. The request is rejected with `400` when `value` has a type the operator cannot use.

| Operator | Matches when | `value` |
| --- | --- | --- |
| `equals` / `not_equals` | Strict scalar comparison. `"5"` never equals `5`. | string, number, boolean, or null |
| `contains` / `not_contains` | Case-insensitive substring of a string field, or an element of an array field (strings compared case-insensitively). Any other field type fails **both** forms. | string or number |
| `greater_than` / `less_than` | Number with number, or string with string (lexicographic, so ISO-8601 timestamps order correctly). Mixed types never match. | number or string |
| `in` / `not_in` | Membership of the supplied array by strict equality. | non-empty array of scalars |

#### Tag filter

`tags` matches when the entity carries at least one of the listed tags, compared case-insensitively. Only `ticket`, `project`, `client`, and `contact` records are taggable; a `tags` filter on a webhook that subscribes to nothing taggable (a `client_location`- or `quote`-only webhook) is rejected with `400`, and an entity with no tags never matches.

Tag lookups are lazy: a webhook without a `tags` filter never pays for one, and ticket and project-task deliveries reuse the tag set already in the payload.

A deletion event (`ticket.deleted`, `project.task.deleted`, `client.deleted`, and the `client.deleted` a merge emits for the source client) never matches a `tags` filter: the record's tags are gone by the time the event is delivered.

#### Editing a filtered webhook in the UI

Settings → Security → Webhooks edits only the entity id list (its "Ticket Filter"). `entity_types`, `conditions`, and `tags` are API-only and are preserved when an admin saves the webhook there, so a UI edit cannot silently widen delivery. To change them, send a `PUT /api/v1/webhooks/{id}` with the `event_filter` you want.

Because that screen cannot show those parts, it does not block a save that makes them unmatchable (unticking every ticket event on a webhook whose conditions are about tickets, for example). The save goes through with the filter intact and the server logs a warning naming the webhook and the reason; the webhook delivers nothing until the filter is updated through the API.

### Signature Headers

Each delivery includes these headers:

- `X-Alga-Signature: t=<unix-seconds>,v1=<hex-hmac-sha256>`
- `X-Alga-Webhook-Id`
- `X-Alga-Event-Id`
- `X-Alga-Event-Type`
- `X-Alga-Delivery-Id`
- `X-Alga-Delivery-Attempt`

The signature is computed over:

```text
${timestamp}.${raw_request_body}
```

### Verification Recipe

#### Node.js

```js
import crypto from 'node:crypto';

function verifySignature(secret, rawBody, signatureHeader) {
  const parts = Object.fromEntries(
    signatureHeader.split(',').map((item) => item.split('='))
  );

  const payload = `${parts.t}.${rawBody}`;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');

  return expected === parts.v1;
}
```

#### Python

```python
import hmac
import hashlib

def verify_signature(secret: str, raw_body: str, signature_header: str) -> bool:
    parts = dict(item.split("=", 1) for item in signature_header.split(","))
    payload = f"{parts['t']}.{raw_body}".encode("utf-8")
    expected = hmac.new(
        secret.encode("utf-8"),
        payload,
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, parts["v1"])
```

Reject payloads whose timestamp is too old for your replay window. A
five-minute window is recommended.

### Delivery Semantics

- Delivery is at least once.
- `event_id` is the idempotency key.
- Ordering is not guaranteed across different webhook subscriptions.
- Ordering is not guaranteed across different event types for the same ticket.
- Consumers should make handlers idempotent and safe to replay.

### Retry Behavior

Failed non-test deliveries are retried with this schedule:

| Attempt after failure | Delay |
| --- | --- |
| 1 | 1 minute |
| 2 | 5 minutes |
| 3 | 30 minutes |
| 4 | 2 hours |
| 5 | 12 hours |

After the fifth failed attempt, the delivery is abandoned.

Waiting does not use up attempts. A delivery held back by the per-webhook
outbound rate limit, or by another delivery of the same event still in
progress, keeps its attempt number and is sent as soon as its turn comes.
Waiting deliveries of one webhook are released one by one at its rate limit.

A delivery that is still held back after one hour of waiting is given up and
recorded with the status `wait_expired`. No request was sent for that attempt,
and `error_message` holds the reason: `rate_limited` or `lease_held`. These
records do not count as failures: they change neither the webhook statistics
nor the auto-disable window. Retry them like any failed delivery.

### Retrying Failed Deliveries

#### Per-delivery retry

Retry a single delivery attempt:

```http
POST /api/v1/webhooks/{id}/deliveries/{delivery_id}/retry
```

Returns `202` with a queued result:

```json
{
  "queued": true,
  "webhook_id": "...",
  "delivery_id": "...",
  "event_id": "..."
}
```

The delivery is re-queued through the normal delivery queue, preserving
rate limiting, backoff, and auto-disable behavior.

#### Bulk retry

Re-queue all failed, abandoned or `wait_expired` non-test deliveries for a
webhook in one call:

```http
POST /api/v1/webhooks/{id}/retry-failed
Content-Type: application/json

{
  "since": "2026-10-01T00:00:00Z",  // optional ISO-8601; defaults to all time
  "limit": 200                        // optional; max 1000, default 500
}
```

Returns `202`:

```json
{
  "queued": 200,
  "skipped": 12,
  "total_candidates": 212,
  "truncated": false
}
```

- `queued` — deliveries re-queued in this call.
- `skipped` — candidates already in a pending retry attempt.
- `total_candidates` — total matching failed, abandoned or `wait_expired` deliveries found.
- `truncated` — `true` when `total_candidates` exceeded `limit`; call again
  with a later `since` to page through the remainder.

`retry-failed` is also surfaced as a HATEOAS `links.retry-failed` action on
the webhook resource returned by `GET /api/v1/webhooks/{id}`.

### Per-Webhook Outbound Rate Limit

Webhook delivery also has an outbound cap per webhook. The default is
`100 deliveries per minute` per `(tenant, webhook_id)`.

Test deliveries sent through `POST /api/v1/webhooks/{id}/test` do not consume
that outbound bucket.

### Outbound URL Restrictions

AlgaPSA validates the webhook URL before each delivery attempt and at the test endpoint. Deliveries to the following destination ranges are blocked and recorded with `error_type: ssrf`:

| Blocked range | Examples |
| --- | --- |
| Loopback | `127.0.0.0/8`, `::1` |
| RFC 1918 private | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` |
| Link-local | `169.254.0.0/16`, `fe80::/10` |
| Carrier-grade NAT | `100.64.0.0/10` |
| Instance metadata | `169.254.169.254` |
| IPv4-mapped IPv6 | `::ffff:0:0/96` (evaluated against the inner IPv4 address) |

Redirect chains are checked hop-by-hop: each redirect target is validated against the same blocklist before following. A maximum of 3 redirect hops is allowed; deeper chains are abandoned. HTTPS → HTTP downgrades are refused regardless of the final destination.

When a delivery is blocked by SSRF protection, the delivery record is marked `failed` with `error_type: ssrf` and the attempt counts toward the auto-disable threshold.

**Escape hatch (self-hosted).** On-premise deployments may set the environment variable `WEBHOOK_SSRF_ALLOW_PRIVATE=true` to disable private-range blocking. Do not set this in production environments that face the public internet.

### Webhooks Owned by MCP Clients

On Enterprise Edition, MCP clients can subscribe to ticket events through the remote MCP server. Each subscription is
a `webhooks` row owned by the MCP client (`owner_kind` other than `tenant`), so it shares fan-out, retries and the
delivery log with ordinary webhooks. Its deliveries use the `mcp_events` delivery profile: ids-only payloads,
Standard Webhooks signing and at most 3 attempts. See [MCP event subscriptions](../mcp-events.md).

- `GET /api/v1/webhooks` and `GET /api/v1/webhooks/analytics` leave these rows out unless `owner_kind` (or, on the
  list, `owner_user_id`) asks for them, so existing integrations see only the webhooks the workspace created.
- Webhook records carry the read-only fields `owner_kind`, `owner_user_id`, `expires_at` and `delivery_profile`.
- A row not owned by the tenant can only be paused or resumed (an update that changes only `is_active`) or deleted.
  Any other update, a test delivery or a retry returns `409` with `WEBHOOK_MANAGED_BY_MCP`.
- The owner's access is checked before every delivery. A delivery the owner may no longer receive, or one for an
  expired subscription, is not sent and is recorded with the status `skipped_access`, with the reason in
  `error_message`.

### Suspended Workspaces

While a workspace is suspended, for example a cancelled workspace or one held while a full tenant import is applied,
outbound deliveries are dropped rather than queued for later. Inbound webhooks return `503` with
`{"error": "temporarily_unavailable"}` and `Retry-After: 3600`, and run nothing; inbound tests and replays are recorded
as failed with response status `503`.

### Subscriptions with Retired Event Names

The webhook API no longer offers `time.entry.*`, `invoice.*`, unregistered `asset.*` names (such as `asset.retired`), `system.*`, `workflow.*`, or `custom.event`. Alga never delivered these events. Pre-existing rows storing now-supported `asset.*` names stay inert until an admin explicitly re-saves the webhook's `event_types`.

Webhooks that already store one of these names keep working:

- The row is kept as it is. Nothing is migrated or deleted.
- Reading or listing the webhook never fails because of the name.
- The name never receives a delivery, so it never causes a failed delivery or counts toward auto-disable.
- On update, a retired name that is already stored can stay in `event_types`. Adding a retired name that is not already stored is rejected with `400`.
- Creating a webhook with any unknown event name is rejected with `400`.
- The admin UI lists retired names in a separate "no longer supported" group. Remove them when you are ready; they do nothing.

Call `GET /api/v1/webhooks/events` for the current list of names you can subscribe to.
