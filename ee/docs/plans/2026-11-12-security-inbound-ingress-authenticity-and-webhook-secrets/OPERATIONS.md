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

Microsoft's `AuthAs: Internal` can also identify mail accepted through an externally secured connector. Confirm the receiving transport's assertion format with samples from both direct mailbox and authenticated SMTP submissions and from a connector before enabling any deployment that needs internal attribution. This draft admits a matching authenticated principal only when the named receiving assertion carries the principal and accepted mechanism, with no contradictory response. Ordinary Graph sender fields, standalone organization headers, and unnamed assertions cannot supply that proof. The test fixture uses a named `mx.microsoft.com` block with an `auth=pass` clause containing `smtp.auth` and `policy.auth-mechanism`. The allowed mechanism values are `mailbox` and `smtp-auth`. Native Exchange/Graph production samples are still needed. [Exchange Team mail flow documentation](https://techcommunity.microsoft.com/blog/exchange/demystifying-and-troubleshooting-hybrid-mail-flow-when-is-a-message-internal/1420838)

Verified list rewrites can resolve contacts. For list mail without an aligned receiver assertion, review the quarantined reply and verify the sender through the normal support process. The optional gateway contact policy still uses verified ARC from the staged MIME for ordinary contact replies.

## Inbound delivery history and credential replacement

1. Deploy the scrubbed reader and writer and run `20261227190100_scrub_inbound_delivery_credentials.cjs`. If the deployment applies migrations before starting new pods, pause inbound delivery writes during the cutover so old replicas cannot write unsanitized rows after the migration.
2. Coordinate the token change with each webhook owner. The migration flags path-token webhooks whose history included a query string. For a confirmed HMAC exposure, set the webhook's tenant-scoped `auth_config.hmac_exposure_confirmed` flag as part of the incident record before rotation.
3. In the application environment, run `npx tsx scripts/rotate-exposed-inbound-webhook-credentials.ts <tenant-uuid> <new-protected-output-file>` for each affected tenant. The admin action `rotateExposedInboundWebhookSecret` requires `inbound_webhook:update` and also consumes the flag. A rerun for an already rotated webhook returns no credential. The audit record contains the webhook ID and rotation time. The previous value stops authenticating after the database change commits.
4. Deliver replacement credentials through your approved secret-sharing channel and confirm owners updated their senders. The CLI creates a mode-0600 file and writes each result once. Keep this file outside the checkout and remove it once the owner has recovered the new credential. If an output write fails after rotation commits, use the normal regenerate action for the affected webhook and deliver the replacement through the same channel.

New path-token writes retain unrelated query parameters. The migration and delivery readers drop historical query strings because deleted or changed configurations may have used arbitrary credential names. Replay continues to dispatch the stored request body. Older signatures with valid HMAC syntax are removed even after the configured header name changes.

## NinjaOne

Before or alongside enforcement, run `npx tsx --tsconfig server/tsconfig.json ee/server/scripts/remediate-ninjaone-webhook-secrets.ts <tenant-uuid> [...]` in the EE application environment. The command visits only active integrations for the listed tenants. It stages a secret for a missing or unusable value, registers the custom authentication header, and records successful registration. A provider error leaves registration pending. Rerun until the reported retry list is empty. Existing usable secrets stay in place. Confirm a valid delivery for each remediated integration through the provider after deployment.

## Legacy Stripe endpoint

Keep the legacy route enabled while migration is in progress. Each EE process warms its in-memory versioned keyring in the background at boot and refreshes every 30 seconds. Stripe can retry a delivery if it arrives before the first snapshot is ready. Payment-setting updates invalidate that process's snapshot immediately. Other replicas and out-of-band secret changes converge on the next refresh. The keyring admits at most 128 enabled tenant signing keys and one platform key. Refresh resolves tenant secrets eight at a time. A snapshot expires after 90 seconds without successful refresh. Keep these limits in mind during rollout.

Run `npx tsx --tsconfig server/tsconfig.json ee/server/scripts/check-legacy-stripe-webhooks.ts` with the configured Stripe API credentials. It lists enabled tenants whose live endpoint is still on the shared URL or whose per-tenant endpoint could not be verified. Separately verify the platform account's license-order webhooks because they also use the shared route. Move them before retirement.

When the tenant report is empty and the platform delivery has moved, set `STRIPE_LEGACY_PAYMENTS_RETIRED=true` on every replica. Verify the legacy route returns 410 and monitor per-tenant deliveries. Remove the legacy route, keyring refresh, and configuration invalidation together once there are no remaining legacy consumers.
