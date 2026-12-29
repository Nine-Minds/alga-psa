# Inbound ingress rollout

## Proxy and request limits

Keep the application listener behind one trusted ingress hop. That hop must append the actual peer address to `X-Forwarded-For` or overwrite the header with that address. Check this on hosted, appliance, and local topologies before enabling IP allowlists. The rightmost nonempty hop is the address Alga uses. Missing or invalid hops all share one rate bucket and cannot satisfy an IP allowlist. Check that the proxy terminates slow or idle uploads.

| Endpoint | Body limit | Request bucket per trusted address |
| --- | ---: | --- |
| Microsoft email notifications | 256 KiB and 100 notifications | 60 burst, 1 request per second |
| Legacy Stripe payments | 256 KiB | 60 burst, 1 request per second |
| Inbound webhooks | 1 MiB | 60 burst, 1 request per second, plus the configured authenticated webhook limit |
| Public quote decisions | 64 KiB | 30 burst, 1 request per 10 seconds, plus existing quote link limits |
| NinjaOne | 1 MiB | 60 burst, 1 request per second |
| SCIM | 1 MiB | Existing SCIM rate policy |

The public ingress buckets require Redis. Microsoft subscription validation echoes the validation token after applying the address bucket. It reads no body and looks up no subscription.

## Mail receiver evidence

Gmail uses the first authentication assertion returned in the Gmail message. Keep the application ingestion path restricted to provider-fetched messages. On IMAP, configure the trusted receiving authserv IDs in the provider settings. Configure the receiving MTA to remove externally supplied assertions using those IDs and prepend its own result. Replies with missing or unusable authorization surface in inbound email quarantine. Mailbox-origin evidence remains a separate path for genuine sent copies.

Microsoft mail requires a verified receiving transport contract. Leave the inbox unconfigured until you have representative samples from direct mailbox submissions, authenticated SMTP, and inbound connectors. Confirm that the receiving transport removes external copies of its assertion and writes its own first `Authentication-Results` entry on every path. Add only verified Alga email provider IDs to the comma-separated `INBOUND_MICROSOFT_TRUSTED_RECEIVER_PROVIDER_IDS` setting on each inbound worker or server that handles those inboxes.

The implemented receiver contract uses a named `mx.microsoft.com` assertion. For internal attribution, its single `auth=pass` clause must bind `smtp.auth` to From and declare `policy.auth-mechanism=mailbox` or `smtp-auth`. Conflicting authentication results, connector mechanisms, unnamed assertions, Graph sender fields, and standalone Exchange organization headers provide insufficient evidence. The mailbox and SMTP-auth cases were verified with fixtures. Native Exchange and Graph samples and their receiver header-handling guarantees still require validation. [Exchange Team mail flow documentation](https://techcommunity.microsoft.com/blog/exchange/demystifying-and-troubleshooting-hybrid-mail-flow-when-is-a-message-internal/1420838)

Verified list rewrites can resolve contacts. For list mail without an aligned receiver assertion, review the quarantined reply and verify the sender through the normal support process. The optional gateway contact policy still uses verified ARC from the staged MIME for ordinary contact replies.

## Inbound delivery history and credential replacement

1. Deploy the scrubbed reader and writer and apply the delivery credential migrations `20261227190100_scrub_inbound_delivery_credentials.cjs`, `20261227190200_rescrub_legacy_webhook_signature_headers.cjs`, `20261229190000_scrub_rejected_inbound_delivery_paths.cjs`, and `20261229200000_scrub_rejected_inbound_delivery_headers.cjs`. If the deployment applies migrations before starting new pods, pause inbound delivery writes during the cutover so old replicas cannot write unsanitized rows after the migration.
2. Coordinate the token change with each webhook owner. The migration flags path-token webhooks whose history included a query string. For a confirmed HMAC exposure, set the webhook's tenant-scoped `auth_config.hmac_exposure_confirmed` flag as part of the incident record before rotation.
3. In the application environment, run `npx tsx scripts/rotate-exposed-inbound-webhook-credentials.ts <tenant-uuid> <new-protected-output-file>` for each affected tenant. The admin action `rotateExposedInboundWebhookSecret` requires `inbound_webhook:update` and also consumes the flag. A rerun for an already rotated webhook returns no credential. The audit record contains the webhook ID and rotation time. The previous value stops authenticating after the database change commits.
4. Deliver replacement credentials through your approved secret-sharing channel and confirm owners updated their senders. The CLI creates a mode-0600 file and writes each result once. Keep this file outside the checkout and remove it once the owner has recovered the new credential. If an output write fails after rotation commits, use the normal regenerate action for the affected webhook and deliver the replacement through the same channel.

New deliveries record the signature-header names in effect when the request was captured. The history APIs, replay, and backfill use those names even after a settings change or webhook deletion. The follow-up migration revisits rows from the earlier Boolean-only scrub. When no capture-time policy exists, it removes known signature headers and other headers with ambiguous HMAC values. Common request, correlation, and idempotency headers with ambiguous values retain stable fingerprints. Duplicate detection checks both the original key and its historical fingerprint. This keeps old retries deduplicated without making an unverifiable signature available in history.

Rejected deliveries also get value-based redaction even when the recorded header policy is available. A rejected request can carry a signature under a former custom name. The forward header migration revisits rejected rows, including those already marked scrubbed. It removes signature-shaped header values and fingerprints ambiguous correlation and idempotency fields. Verified history retains its recorded header policy and safe diagnostics. The header cleanup leaves exposure flags and credential rotation to the existing incident procedure above.

The original backfill removes query strings from rows that lack a prior path scrub and skips rows with completed path and signature-header scrubs. Replay dispatches the stored body and scrubbed headers. It requires an active webhook configuration to resolve the handler.

The follow-up rejected-path migration revisits rejected rows even if the earlier migrations marked them as scrubbed. It removes the entire rejected query string and flags linked path-token webhooks for rotation because a rejected request may have carried a live token under a former or unexpected name. Verified delivery paths retain their scrubbed diagnostics. Drain old webhook writers while applying the migration, then run the existing rotation command for affected tenants and update each sender's endpoint URL. A migration rerun skips rows whose query was already removed. Rotate exposed credentials even when database history has been cleaned up, since a reader may already have copied them.

## NinjaOne

Before or alongside enforcement, run `npx tsx --tsconfig server/tsconfig.json ee/server/scripts/remediate-ninjaone-webhook-secrets.ts <tenant-uuid> [...]` in the EE application environment. The command visits only active integrations for the listed tenants. It stages a secret for a missing or unusable value, registers the custom authentication header, and records successful registration. A provider error leaves registration pending. Rerun until the reported retry list is empty. Existing usable secrets stay in place. Confirm a valid delivery for each remediated integration through the provider after deployment.

## Legacy Stripe endpoint

Keep the existing deployment serving the shared route until the replacement passes the startup check. EE startup verifies the enabled endpoints before accepting traffic and rejects cutover if more than 128 tenants still need legacy verification or discovery cannot establish capacity. An unverifiable endpoint counts toward the limit. Run `npx tsx --tsconfig server/tsconfig.json ee/server/scripts/check-legacy-stripe-webhooks.ts` with the configured Stripe API credentials before rollout. Its `unresolvedTenants` array lists the tenants consuming slots. The command exits nonzero while any remain because it also checks tenant retirement readiness. For cutover, move enough enabled endpoints to their tenant-qualified URL that the array has at most 128 entries. From `server/` in the existing EE deployment, run `npx tsx scripts/reconcile-stripe-webhook-endpoints.ts --tenant <tenant-uuid>` for each selected tenant. Run the readiness command again, confirm the migrated endpoints are enabled and test an authenticated delivery on the new URL. Keep new and reconfigured endpoints on tenant-qualified URLs during the transition.

Each EE process loads its versioned keyring at startup and refreshes every 30 seconds. The keyring holds up to 128 tenant keys and one platform key. Payment-setting updates invalidate the local snapshot immediately. Other replicas and out-of-band secret changes converge on refresh. Endpoint inspection and secret reads run in batches of eight. Stripe inspection uses a five-second timeout with SDK retries disabled. If discovery or signing-secret reads fail after startup, the platform key remains available and unmatched deliveries retry while the tenant keyring recovers. If a secret read returns no key, refresh uses the available signing keys and logs a count. Duplicate signing keys clear the snapshot. A snapshot expires after 90 seconds without successful refresh. Check platform license-order webhooks separately because they also use the shared route. Move them before retirement.

When the tenant report is empty and the platform delivery has moved, set `STRIPE_LEGACY_PAYMENTS_RETIRED=true` on every replica. Verify the legacy route returns 410 and monitor per-tenant deliveries. Remove the legacy route, keyring refresh, and configuration invalidation together once there are no remaining legacy consumers.

For the Exchange and proxy review procedure, see [Exchange and trusted ingress review](INGRESS-REVIEW-WALKTHROUGH.md).
