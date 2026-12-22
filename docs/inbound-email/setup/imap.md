# IMAP In-App Processing Flags

Use these environment variables to control IMAP webhook execution mode for inbound email processing.

## Core in-app enablement

- `IMAP_INBOUND_EMAIL_IN_APP_PROCESSING_ENABLED=true`
  - Enables IMAP webhook in-app processing for all tenants/providers.
- `IMAP_INBOUND_EMAIL_IN_APP_TENANT_IDS=<tenant-a,tenant-b>`
  - Enables IMAP in-app mode for specific tenants.
- `IMAP_INBOUND_EMAIL_IN_APP_PROVIDER_IDS=<provider-a,provider-b>`
  - Enables IMAP in-app mode for specific providers.

The IMAP-specific flags are OR-ed with the shared in-app flags:

- `INBOUND_EMAIL_IN_APP_PROCESSING_ENABLED`
- `INBOUND_EMAIL_IN_APP_TENANT_IDS`
- `INBOUND_EMAIL_IN_APP_PROVIDER_IDS`

## Unified pointer queue handoff

- IMAP webhook ingestion now uses unified pointer queue handoff only (`handoff: "unified_pointer_queue"`).
- Legacy in-memory IMAP async queue controls were removed.
- `IMAP_WEBHOOK_SECRET` must be set to the same non-empty random value for the
  server and email-service containers. The email-service sends it as
  `x-imap-webhook-secret`; the server rejects IMAP webhook requests when it is
  missing or mismatched.

## Artifact concurrency bound

- `IMAP_INBOUND_EMAIL_IN_APP_ARTIFACT_CONCURRENCY=1..8`
  - Bounds per-message attachment artifact processing concurrency.
- `INBOUND_EMAIL_IN_APP_ARTIFACT_CONCURRENCY=1..8`
  - Shared fallback env used when IMAP-specific value is unset.

## Ingress caps honored by webhook

- `IMAP_MAX_ATTACHMENT_BYTES`
- `IMAP_MAX_TOTAL_ATTACHMENT_BYTES`
- `IMAP_MAX_ATTACHMENT_COUNT`
- `IMAP_MAX_RAW_MIME_BYTES`

The IMAP webhook enforces these caps before in-app persistence and records structured `ingressSkipReasons` for over-limit artifacts.

## Sender authentication on IMAP mailboxes

Inbound processing decides whether a message really comes from the address in
its `From` header before it attributes the message to a known contact or an
internal user. It reads only the topmost `Authentication-Results` header block,
and only when that block was written by a receiving server it trusts. Gmail
mailboxes trust `mx.google.com`; Microsoft 365 mailboxes trust
`mx.microsoft.com` (or a topmost block with no authserv-id). IMAP mailboxes
trust **no** `Authentication-Results` header by default, because a generic IMAP
server may deliver headers that the sender wrote.

To trust your own receiving MTA, open the IMAP mailbox in **Inbound Email**
settings and fill in **Trusted Authentication-Results Servers** in the
**Processing Settings** card. The value is stored per mailbox in
`imap_email_provider_config.trusted_authserv_ids`.

- Enter comma-separated authserv-ids, for example `mx.example.net`. Entries
  are trimmed, lower-cased and de-duplicated. Each must be a single token with
  no spaces, `;` or `=`, at most 253 characters, and a mailbox can list at most
  20. Invalid input is rejected and nothing is saved.
- A topmost block matches only on an exact, case-insensitive authserv-id after
  the header is unfolded and comments are stripped. Lower blocks are ignored.
- List an id only if that MTA strips or overrides inbound
  `Authentication-Results` headers that claim the same id. Otherwise a sender
  can forge a passing result.
- Clearing the field removes the trust.

When no trusted result is present on an IMAP mailbox:

- Internal-user attribution stays off. A message from an internal user's
  address is not attributed to that user, and co-managed internal replies are
  quarantined as **Co-managed sender not verified**
  (`co_managed_sender_unauthenticated`).
- A message from a known contact can also be credited to that contact if the
  raw MIME carries a DKIM signature that verifies and aligns with the `From`
  domain. This check runs for IMAP mailboxes only. It uses strict verification,
  rejects RSA-SHA1 signatures, times out after 5 seconds, and fails closed on
  DNS or parse errors. DKIM evidence is never used for internal-user
  attribution.

## Replies sent from the connected mailbox

When the owner of the connected mailbox answers a ticket email from their own
mail program, the sent copy can appear in the monitored folder. On Gmail this
happens when the folder is a label that the conversation carries. AlgaPSA
records that reply on the ticket as a public comment by the internal user with
that address. If no active internal user has the address (a shared mailbox),
the comment is named after the mailbox instead.

This works only on servers that support Gmail's IMAP extension
(`X-GM-EXT-1`), because the reply needs proof that the mailbox itself sent it:

- Gmail returns its `\Sent` system label for the message, **and**
- the message has none of the headers that Gmail adds to delivered mail
  (`Authentication-Results`, `ARC-Authentication-Results`, `Received-SPF`,
  `Delivered-To`, `X-Received`).

Other IMAP servers offer no such proof, so their messages stay skipped.
`trusted_authserv_ids` does not change this.

What happens to the ticket:

- People who were in To or Cc of the original email are not mailed again, also
  not at another address of the same contact. Other contacts, watchers and
  assigned staff get the normal new-comment email.
- If nobody in To or Cc is on the client side of the ticket (its contact,
  another contact of its client, a watcher, or someone copied on a comment), the
  reply is stored as an internal note. The client is not mailed and cannot see
  the note or its attachments, and the response state does not change.
- A reply to an internal note is stored as an internal note.
- The comment shows the team who the reply was sent to.
- A closed ticket stays closed.
- The message never creates a ticket and never adds watchers.

These messages from the mailbox address are still skipped as
`self_notification`: automated mail, forwards, mail without a reply subject
prefix such as `Re:`, and replies that match no ticket. The skip reason is
stored in `email_processed_messages.metadata.ownerReply.failedGate`.

A reply can be fetched before the message that opens its ticket, for example
when a conversation gets the monitored Gmail label. A reply that matches no
ticket is therefore checked again after 30 seconds and once more 3 minutes
later. If there is still no ticket, it stays skipped (`no_ticket_match`).

## Private mail servers

IMAP connections are checked against an outbound-target policy before any
socket opens. Every DNS answer for the mailbox host must be a public address,
and the connection is pinned to the address that was checked. A mailbox whose
host resolves to a private address (RFC 1918 IPv4 or IPv6 unique-local) is
refused by default, both in **Test connection** and in the live listener.

To allow an on-premises or VPN-only mail server, list its exact hostnames or IP
addresses in `EMAIL_PROVIDER_IMAP_PRIVATE_TARGET_ALLOWLIST`:

```dotenv
EMAIL_PROVIDER_IMAP_PRIVATE_TARGET_ALLOWLIST=imap.internal.example,10.40.8.12
```

- Set the same value on **both** the server and the email-service containers
  (Helm: `imap.privateTargetAllowlist` in both charts), then restart or roll
  out both. The server uses it for connection tests, OAuth callbacks and
  recovery of auth-paused providers; email-service uses it for the live
  listener and inbound queue fetches.
- Set it **before** upgrading a deployment that already reads a private
  mailbox, or that mailbox stops syncing after the upgrade.
- Entries are exact matches only. Wildcards, CIDR ranges, URLs and ports are
  not accepted. Loopback, link-local, metadata and CGNAT addresses stay blocked
  even when listed.
- Custom IMAP ports (1–65535) are accepted and go through the same checks.
- The IMAP OAuth token endpoint is not covered by this allowlist. It must be a
  public HTTPS endpoint on port 443.

For OAuth mailboxes, the stored mailbox tokens are bound to the token endpoint
they were issued by. Changing the provider's token endpoint clears those tokens
and the mailbox must be authorized again.

The full operator contract is in
[Private IMAP target allowlist](../../security/email-provider-private-target-allowlist.md).
