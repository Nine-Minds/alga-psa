# Adding Email Templates and Variables

Use this guide when you add a system email template, give a template a new variable, or change who receives a ticket email.

## Where things live

| What | Where |
|---|---|
| Template source, one file per template | `server/migrations/utils/templates/email/<category>/` |
| Shared layout and colors | `server/migrations/utils/templates/_shared/emailLayout.cjs`, `constants.cjs` |
| Notification categories and subtypes | `server/migrations/utils/templates/_shared/emailCategoriesAndSubtypes.cjs` |
| Variable registry (the Variables panel in the template editor) | `packages/notifications/src/lib/templateVariables/` |
| Ticket variable audience | `packages/notifications/src/lib/templateVariables/ticketEmailAudience.ts` |
| Ticket email sending | `server/src/lib/eventBus/subscribers/ticketEmailSubscriber.ts` |
| Template lookup at send time | `server/src/lib/notifications/emailTemplateLookup.ts` |

## Ticket emails have two audiences

AlgaPSA renders each ticket email once per recipient, in one of two renderings.

| Rendering | Who gets it | What it gets |
|---|---|---|
| `msp` | The assignee, additional agents, internal watchers, board-rule recipients, and a seat technician while the ticket is in their scope | The MSP link, the internal template, every variable |
| `client` | The requester contact, external watchers, copied addresses, and a seat technician outside the ticket's scope | The portal link, the client template where one exists, client-safe variables only |

A send path names the person, not the template. Each send in `ticketEmailSubscriber.ts` passes `addressedAs: 'msp'` or `addressedAs: 'client'` and the internal template name. `sendTicketEmailMessage` then decides the rest in one place:

1. `recipientRendering()` in `shared/lib/notificationAudience.ts` settles the rendering. An out-of-scope seat technician always gets `client`.
2. `resolveTicketEmailTemplate()` switches a `client` rendering to the client template and its notification subtype, when the internal template has one in `TICKET_EMAIL_CLIENT_VARIANTS`.
3. `projectTicketEmailContext()` removes every variable that is not client-safe from a `client` context.
4. `recipient.isInternal` is added to the context.

### Which ticket emails have a client template

`TICKET_EMAIL_CLIENT_VARIANTS` maps each internal template to its client template and notification subtype:

| Internal template | Client template | Client subtype |
|---|---|---|
| `ticket-created` | `ticket-created-client` | Ticket Created Client |
| `ticket-updated` | `ticket-updated-client` | Ticket Updated Client |
| `ticket-comment-added` | `ticket-comment-added-client` | Ticket Comment Added Client |
| `ticket-closed` | `ticket-closed-client` | Ticket Closed Client |

`ticket-agent-assigned-client` and `ticket-auto-close-warning` only ever go to clients. Together with the client templates above, they make up `CLIENT_TICKET_EMAIL_TEMPLATES`, the set the template editor's Variables panel labels as sent to clients. In that panel, variables that are not client-safe carry an **MSP only** badge.

A client template and its internal template are separate emails. `lookupEmailTemplate()` in `server/src/lib/notifications/emailTemplateLookup.ts` resolves a template by its exact name: the tenant's own row, then the stock system row. Within each, it tries the recipient's language, then English, then a row with no language. It never falls back to the internal template for a client send. A tenant's edit to one template, a switched-off subtype, or a user's opt-out applies to that email only.

### Branching one template by audience

Every ticket email carries `recipient.isInternal`. A template that goes to both audiences can branch on it:

```handlebars
{{#if recipient.isInternal}}
  The requester is waiting for a reply.
{{else}}
  We need a reply from you to continue.
{{/if}}
```

## Adding a variable to a ticket email

1. Add the value to the context the handler builds in `ticketEmailSubscriber.ts`. Pass data, not markup: a string, a number, or a plain array of objects. Labels and table markup belong in the template, in each language.
2. Classify the path in `TICKET_EMAIL_VARIABLE_AUDIENCE`. Mark it `client` only when a requester may see it. An entry covers its subtree, so `ticket.assets` also covers `ticket.assets[].name`.
3. Add the variable to the template's entry in `packages/notifications/src/lib/templateVariables/seed.ts` and in the inventory at `docs/plans/2026-07-17-email-template-variables-inventory.json`. The registry test renders every template listed in the inventory with the registry's example data, so both files must list the variable.
4. If the value is markup rather than text, add the path to `RAW_HTML_PATHS` in `packages/notifications/src/lib/templateVariables/blocks.ts`. That is what types it `raw-html`, which is what makes the variable picker and the `{{`-autocomplete insert `{{{path}}}` instead of the escaping `{{path}}`, and what gives the row its raw-HTML badge. A markup variable left out of that set hands tenants a token that renders their markup as literal tags.
5. Regenerate the published list: `npx tsx packages/notifications/scripts/generate-variable-docs.ts --output=docs/email/template-variable-reference.md`. The website guide links to that file.

A path with no entry is MSP-only. The client rendering drops it, and `ticketEmailAudience.test.ts` fails until you classify it.

A tenant's customized template can still reference a variable that clients never receive. It renders empty for them. `sendEventEmail` logs a warning the first time it sends such a template to a client, naming the tenant, the template and the variables.

If building the value can fail (an extra query, a lookup in another module), wrap it with `optionalEmailData()` from `server/src/lib/notifications/optionalEmailData.ts`. On an error it logs and returns your fallback, so the email is still sent:

```ts
const assets = await optionalEmailData('the ticket assets', [], () => loadTicketAssets(db, tenantId, ticketId), { tenantId, ticketId });
```

## Adding a template

Follow `ticketUpdatedClient.cjs` for a client template and `ticketUpdated.cjs` for an internal one.

1. Create one file per template under `server/migrations/utils/templates/email/<category>/`. Export `TEMPLATE_NAME`, `SUBTYPE_NAME` and `getTemplate()`. Keep the text of every language in `SUPPORTED_LANGUAGES` (`_shared/constants.cjs`) inline in that file, and build the body with `wrapEmailLayout()`.
2. Add the notification subtype to `SUBTYPES` in `emailCategoriesAndSubtypes.cjs`.
3. Add a migration that calls `upsertEmailCategoriesAndSubtypes()` and `upsertEmailTemplate()`. Give it a `down` that deletes the template and the subtype. Do not copy tenant rows in the migration.
4. Add the template to `server/seeds/dev/68_add_notification_templates.cjs` and to `emailTemplateDefs()` in `server/src/test/unit/migrations/templateLocaleParity.test.ts`.
5. Add the template and its variables to `seed.ts` and to the inventory, as for a new variable.

### Splitting a client template off a shared ticket template

When an internal template also goes to clients, give clients their own template instead of branching. After the split the two are separate emails: a tenant edits, brands and switches each one on its own, and nothing is borrowed from the other at send time.

1. Add the client template as above. Name it `<internal-name>-client` and its subtype `<Internal Subtype> Client`.
2. Add the pair to `TICKET_EMAIL_CLIENT_VARIANTS` with `copiedFromShared: true`. Send paths do not change: they keep naming the internal template.
3. Add a second migration that copies what each tenant had set up for the shared email to the client names. Until the split that setup applied to clients too, so without the copy a tenant with its own template would start sending clients the stock one. Follow `20261115121000_copy_shared_ticket_email_setup_to_client_templates.cjs`:

| What a tenant has for the shared email | What the migration copies |
|---|---|
| Its own template rows | Every row, with subject, HTML, text and language unchanged, under the client name |
| The subtype switched off | The setting, to the client subtype |
| Users who opted out | The opt-outs, to the client subtype |

The copy never replaces a row that already exists under the client name, so it is safe to re-run. It reads a page at a time, writes one tenant per statement, and checks inside its transaction that every copied row is identical to its source. The planning lives in `server/migrations/utils/templates/_shared/copySharedTemplateSetup.cjs` as pure functions, so you can run it over exported rows to see what a migration would write before it runs anywhere.

Email branding recognises a copied row that it wrote itself (`TICKET_EMAIL_TEMPLATES_COPIED_FROM`). The next branding apply rebuilds that row from the client template in the tenant's colors. A copy of a hand-edited row stays the tenant's.

The template editor lists only client-safe variables for a client template.

## Ticket mention emails

The `System` email category uses the `user-mentioned` subtype and template. It is separate from the existing in-app mention subtype in `internal_notification_subtypes`, even though both use the same name.

For new ticket posts, the ticket email subscriber sends the standard post emails first, then sends mention emails only to mentioned internal users whose addresses were not accepted for standard delivery. Deduplication includes the authorized To/Cc/Bcc envelope, assignees, additional agents, watchers, board-rule recipients, bundled requesters and existing co-managed routing. Accepted delayed-retry emails also count; disabled preferences, rejected audiences and skipped sends do not. Addresses are compared without case or surrounding whitespace.

Internal and external posts use the same mention-email admission checks. Existing co-managed seat scope and comment-audience restrictions still apply; ordinary client portal users are not mention-email recipients. Self-mentions do not send email, and `@everyone` expands to active internal users. In-app mention delivery keeps its own preferences and does not depend on the email channel.

Ticket mention emails resolve their recipient inputs once and send in batches of at most five concurrent recipients. Every batch completes before a send failure propagates for retry.

A comment paired with a ticket close skips its comment email. The close event names the exact comments written with it (`closingCommentIds`), so mention fallback runs only for those still published after the standard close envelopes are known. A later re-close does not repeat old mentions. Edited comments notify only newly added mentions; they do not resend the standard post email.

The mention body reuses `comment.contentHtml`, the raw-HTML variable already registered for the task and ticket comment emails, with markup prepared by the shared BlockNote formatter rather than untrusted HTML passed through directly. The formatter never copies raw author HTML: it walks the BlockNote block tree and emits markup only for block and inline types it knows. Every text run goes through `escapeHtml`, link hrefs through `sanitizeHref` (http/https/mailto only) and image srcs through `sanitizeImageSrc` (those schemes plus inline `data:` URIs), and inline styles such as text and background colors are escaped into fixed `style` attributes. Anything the formatter does not recognize is dropped, so the only HTML reaching the inbox is markup the formatter itself constructed.

New-post mention email delivery shares the existing ticket-email consumer and `EventEmailRetryQueue` retry paths. Standard comment posts and their mention emails use `ticket_email_event_deliveries`, keyed by tenant, stable event ID and normalized recipient address. Each authorized To/Cc/Bcc envelope is claimed in one transaction without splitting the message. Close mention emails use the same event ledger, but standard close emails retain the separate `ticket_close_email_deliveries` ledger for file-bearing closes and the existing retry behavior for plain closes. Attachment and co-managed sends retain their existing delivery claims and authorization.

An unknown provider outcome for a ledgered send (including a worker lost after claiming it) is never automatically reclaimed. Its addresses are withheld from both standard and mention email retries and flagged `requires_reconciliation`; logs identify the tenant and event for operator investigation. Rate-limited ledgered mail returns through `EventEmailRetryQueue`, not the rendered-mail queue, so retries retain the delivery identity and existing authorization checks. Delivery claims do not make close-event publication durable: the existing after-commit close-event hook still needs its own recovery if publication fails.

If a retry adds Cc/Bcc after the To recipient was delivered, the new copies are recorded with `TICKET_EMAIL_ENVELOPE_CHANGED` and `requires_reconciliation` before the send is refused. They remain discoverable in the ledger rather than disappearing with a rolled-back envelope claim.

## Checks

```bash
# Variable registry, audience classification, and strict rendering of every template in every language
cd packages/notifications && npx vitest run src/lib/templateVariables

# Every template ships every supported language
cd server && npx vitest run src/test/unit/migrations/templateLocaleParity.test.ts

# The audience split, the template lookup and the copy migration against a real database
cd server && npx vitest run src/test/integration/ticketEmailAudienceSplit.integration.test.ts src/test/integration/emailTemplateLookup.integration.test.ts src/test/integration/copySharedTicketEmailSetup.integration.test.ts
```
