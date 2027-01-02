# Microsoft 365 Provider Setup (Outlook / Exchange Online)

Connect a Microsoft 365 mailbox to turn incoming messages into tickets and,
optionally, send outbound email from the same mailbox. The connector uses
delegated Microsoft Graph access on behalf of the user who authorizes it.
Providers settings can guide administrators through using the Alga platform
app, creating a tenant-owned app through Microsoft Graph, or entering an
existing app manually.

> Existing Microsoft connections must be reauthorized before outbound use so
> the delegated token includes `Mail.Send`. A provider showing **Ready** only
> confirms that its Microsoft credentials are configured.

## Prerequisites

* A Microsoft Entra administrator who can grant tenant consent. Automated
  tenant-owned setup also requires a role allowed to create app registrations,
  service principals, and credentials, such as Application Administrator or
  Cloud Application Administrator.
* A licensed user mailbox or a shared mailbox the authorizing user can read.
* An AlgaPSA MSP (internal) user with the `ticket_settings:update` permission. The callback checks it again before it saves the connection.
* Outbound HTTPS access to `graph.microsoft.com` and
  `login.microsoftonline.com`. A public inbound URL is optional because AlgaPSA
  falls back to polling when Microsoft cannot validate the webhook endpoint.

## Choose the hosted or self-hosted path

### Hosted AlgaPSA

Hosted deployments can use AlgaPSA's platform Microsoft app:

* **Use the Alga platform app** in the guided setup to create a tenant-specific
  Email profile without entering client credentials.
* A tenant-owned Microsoft app takes precedence when it is selected for Outlook
  email. Use the automated or manual tenant-owned setup when the organization
  explicitly requires its own app registration.

### Self-hosted or appliance AlgaPSA

Create and bind your own Entra app. Register your deployment's exact callback
URL and allow outbound HTTPS to `login.microsoftonline.com` and
`graph.microsoft.com`.

A public HTTPS notification URL is optional. Expose
`https://<your-host>/api/email/webhooks/microsoft` only if you want webhook
delivery for a user mailbox. Private or non-public deployments enter polling
mode cleanly over outbound HTTPS without rolling back OAuth tokens, and AlgaPSA
also falls back to polling if Microsoft cannot reach or validate the webhook
endpoint.

Operator-level app secrets and environment variables remain compatibility
fallbacks. Use the Microsoft profile in the UI for normal setup so the app used
by Outlook email is explicit.

## Set up the Microsoft app and Email profile

Open **Settings → Integrations → Providers**, then select **Set up Microsoft
Email**. Choose one of:

* **Use the Alga platform app** — enter the Microsoft tenant ID or verified
  domain. Alga creates a pending Email profile and provides the tenant-scoped
  administrator-consent step.
* **Create an app in this tenant** — sign in with a Microsoft administrator. A
  setup-only PKCE flow creates the application, service principal, and client
  secret through Microsoft Graph. Alga stores the generated secret directly in
  its tenant secret provider and discards the short-lived bootstrap token.
* **Enter an existing app manually** — open the existing profile form and follow
  the tenant-owned registration steps below.

The automated option is unavailable when the deployment does not have a
multi-tenant setup application configured. The other choices remain available
independently.

After either guided option creates a profile, complete **Grant administrator
consent**. The profile remains unavailable for Outlook email until the callback
records consent and selects it for the Email service in one transaction. This
tenant-wide app consent is separate from authorizing the individual mailbox.

## Required Microsoft permissions

Add these permissions as **Microsoft Graph → Delegated permissions**. The
Microsoft mailbox OAuth flow requests exactly these four scopes:

| Permission | Why AlgaPSA requests it |
| --- | --- |
| `Mail.Read` | Reads the signed-in user's mailbox. It also permits message and folder access used for that user's change-notification subscription. |
| `Mail.Read.Shared` | Reads shared or delegated mailboxes that the signed-in user can already access. It does not grant Exchange mailbox access. |
| `Mail.Send` | Sends outbound email as the configured mailbox when Microsoft 365 is selected under **Settings → Email → Outbound Email**. It does not grant Exchange **Send As** rights for a shared mailbox. |
| `offline_access` | Requests a refresh token so polling, reconciliation, and subscription maintenance can continue without another interactive sign-in. |

Do not add **Application permissions** for this connector. `Mail.ReadWrite` is
not required: inbound ingestion remains read-only, and outbound sending uses
delegated `Mail.Send`.

Microsoft lists these delegated permissions as not requiring admin consent by
default. Your tenant can still restrict user consent. Grant tenant-wide admin
consent when your consent policy requires it, or when you want administrators to
approve the scopes for all authorizing users in advance. Granting admin consent
does not change them into application permissions.

See Microsoft's references for
[Graph mail permissions](https://learn.microsoft.com/graph/permissions-reference#mail-permissions),
[`offline_access`](https://learn.microsoft.com/entra/identity-platform/scopes-oidc#the-offline_access-scope),
and [delegated consent policy](https://learn.microsoft.com/graph/permissions-overview#delegated-access-scenarios).

## Before you authorize

Confirm all of the following:

* The app's supported account type matches the **Tenant ID** on the Microsoft
  profile. A multi-tenant app (**Accounts in any organizational directory**)
  works with a blank or `common` Tenant ID. A single-tenant app works only when
  the profile holds the app's directory (tenant) ID.
* The **Web** redirect URIs in Entra exactly match the values displayed by Alga
  PSA. For manual setup, register both
  `https://<your-host>/api/auth/microsoft/callback` (mailbox authorization) and
  `https://<your-host>/api/auth/microsoft/email-setup/callback` (admin consent /
  manual setup wizard). Scheme, host, path, and trailing slash must match.
* You copied the client secret **Value**, not its Secret ID. The value is shown
  only when the secret is created.
* The Microsoft app is enabled for **Outlook email** and selected in the Outlook
  email service row under **Which Microsoft app each service uses**.
* The user who will complete OAuth can open the configured mailbox. For a shared
  mailbox, complete the additional checks in
  [Connect a shared mailbox](#connect-a-shared-mailbox).

## Register a tenant-owned Entra app

1. In the [Microsoft Entra admin center](https://entra.microsoft.com), open
   **App registrations** and create an app.
2. Select the supported account type. **Accounts in any organizational
   directory** (multi-tenant) is recommended. A single-tenant app, **Accounts in
   this organizational directory only**, also works for email and calendar if you
   enter its directory ID as the **Tenant ID** on the Microsoft profile. AlgaPSA
   then signs in through that directory. Entra Identity cannot use a
   single-tenant app, so register a separate multi-tenant app for it.
3. Under **Authentication**, add both required callbacks from AlgaPSA as **Web**
   redirect URIs: `https://<your-host>/api/auth/microsoft/callback` (mailbox
   authorization) and `https://<your-host>/api/auth/microsoft/email-setup/callback`
   (manual setup wizard and admin consent).
   If this app registration will also serve other AlgaPSA Microsoft integrations,
   register their callbacks too — each flow has its own and Microsoft validates
   them independently: `/api/auth/microsoft/calendar/callback` (calendar) and
   `/api/auth/microsoft/entra/callback` (Entra Identity, EE). A missing entry
   fails that flow with `AADSTS50011` after the consent screen.
4. Under **API permissions**, add `Mail.Read`, `Mail.Read.Shared`, `Mail.Send`,
   and `offline_access` as delegated permissions.
5. If your tenant policy requires administrator approval, select **Grant admin
   consent** for the tenant.
6. Under **Certificates & secrets**, create a client secret and copy its
   **Value** immediately.

## Configure the Microsoft profile

1. Open **Settings → Integrations → Providers**.
2. In the Microsoft section, select **New app registration**.
3. Enter a display name, the **Client ID**, **Tenant ID**, and **Client secret**.
   Choose the Tenant ID to match the app's supported account type:

   * Single-tenant app: enter the directory (tenant) ID GUID or the verified
     domain. Without it, Microsoft rejects sign-in with `AADSTS50194`.
   * Multi-tenant app: leave the field blank, or enter `common` or
     `organizations`. AlgaPSA treats all three as `common`.

   The Alga platform app always signs in through `common`, whatever Tenant ID
   the profile holds. The Microsoft app registration screen lists every redirect
   URI the integrations need, each with a copy button.
4. Under **Services this app can handle**, enable **Outlook email**, then create
   the profile.
5. Under **Which Microsoft app each service uses**, select that app for
   **Outlook email**. A default app is not a substitute for this service binding.

AlgaPSA stores the client secret server-side. The inbound provider form does
not ask for the client ID or secret. See
[`provider-setup-order.md`](../../integrations/provider-setup-order.md) when the
same app also supports sign-in, calendar, or Teams.

## Add the inbound provider

1. Open **Settings → Email → Inbound Email**.
2. Select **Add Email Provider**, then choose **Microsoft 365**.
3. Enter the following values:
   * **Configuration Name**: an internal name for this connection.
   * **Email Address**: the user or shared mailbox to ingest.
   * **Inbound Ticket Defaults**: the optional defaults for new tickets.
   * **Folder Filters**: the folders to watch, comma-separated. Defaults to
     `Inbox`. To watch a subfolder, use a `/` or `\` path separator, for
     example `Inbox/AlgaPSA` or `Inbox\Support`. If a listed folder path
     cannot be resolved, the provider card displays an error.
   * **Max Emails Per Sync**: between 1 and 1000. The default is 50.
   * **Redirect URI**: leave the generated value unchanged unless the matching
     Entra redirect URI was also changed.
4. Select **Authorize Access**. Sign in as the user whose delegated access Alga
   PSA should use, then approve the consent prompt.

The popup closes after AlgaPSA stores the access and refresh tokens. A user
mailbox normally attempts webhook setup. Polling is also a connected and
supported delivery mode.

## Connect a shared mailbox

Use delegated access. Do not sign in as the shared mailbox and do not add an
application-level mail permission.

1. Set **Email Address** on the AlgaPSA provider to the shared mailbox address.
2. Sign in during **Authorize Access** with a normal licensed Microsoft 365 user
   account.
3. In Exchange Online, grant that user **Read and manage (Full Access)** to the
   shared mailbox. `Mail.Read.Shared` lets Graph use access the user already
   has; it does not assign Full Access.
4. To send outbound email from the shared mailbox, also grant that user **Send
   As** permission. Delegated `Mail.Send` does not assign this Exchange right.
5. Before authorizing AlgaPSA, verify that the user can open the shared mailbox
   in Outlook or Outlook on the web.

Microsoft Graph does not support Outlook change-notification subscriptions on
shared or delegated folders with `Mail.Read.Shared`. Once AlgaPSA confirms
delegated folder read access for the shared mailbox, it routes the provider
directly into polling delivery without attempting a Graph webhook subscription,
retains the OAuth tokens, and keeps the provider healthy across **Test
Connection** and maintenance cycles. Do not add application permissions; they
are not used by this delegated connector. Check the provider's delivery mode and
last-ingested time after the next polling cycle.

If OAuth succeeds for the user's own mailbox but the shared mailbox returns
HTTP 403, check these in order:

1. Confirm the user can open the shared mailbox in Outlook or Outlook on the
   web.
2. Confirm `Mail.Read.Shared` is present and consented in the token/app setup.
3. Reauthorize the provider, then run **Test Connection** or Microsoft 365
   diagnostics again.

Microsoft documents the distinction between
[`Mail.Read.Shared`](https://learn.microsoft.com/graph/permissions-reference#mailreadshared)
and [Exchange Full Access](https://learn.microsoft.com/exchange/recipients-in-exchange-online/manage-permissions-for-recipients).

## Replies sent from the connected mailbox

When the owner of the connected mailbox answers a ticket email from Outlook and
the reply also reaches the watched folder (for example through a group in Cc),
AlgaPSA records it on the ticket as a public comment by the internal user with
that address. If no active internal user has the address (a shared mailbox),
the comment is named after the mailbox instead.

The proof of sender is Exchange's `X-MS-Exchange-Organization-AuthAs: Internal`
header. Exchange Online removes this header from outside mail, so a forged From
address does not qualify and the message stays skipped.

People who were in To or Cc of the original email are not mailed again, also not
at another address of the same contact. A closed ticket stays closed, a reply to
an internal note stays internal, and the message never creates a ticket or a
watcher.

If nobody in To or Cc is on the client side of the ticket (its contact, another
contact of its client, a watcher, or someone copied on a comment), the reply is
stored as an internal note. The client is not mailed and cannot see the note or
its attachments, and the response state does not change. The comment shows the
team who the reply was sent to.

Automated mail, forwards and replies that match no ticket stay skipped as
`self_notification`. A reply that matches no ticket is checked again after 30
seconds and once more 3 minutes later, in case the message that opens its ticket
arrives after it.

Replies that exist only in **Sent Items** are not seen, because AlgaPSA watches
only the folders in **Folder Filters**.

## Webhooks, subscriptions, and polling

For a user mailbox, AlgaPSA attempts to create a `changeType: created`
subscription for the watched folder at
`https://<your-host>/api/email/webhooks/microsoft`. The subscription uses the
same delegated `Mail.Read` access as message retrieval. There is no separate
Graph webhook permission.

Microsoft validates the public notification URL while the subscription is
created. This network handshake is separate from mailbox authorization. A
validation failure means Microsoft cannot use the webhook delivery path; it
does not by itself mean the mail permissions are wrong.

Microsoft Graph never follows HTTP redirects during this handshake. If your
server's public base URL (the first of `PUBLIC_WEBHOOK_BASE_URL`,
`APPLICATION_URL`, `NEXT_PUBLIC_BASE_URL`, or `NEXTAUTH_URL` that is set)
resolves through a redirect
chain — for example a `www.` subdomain that 301s to an apex domain — every
subscription registration will fail with a 400 ValidationError, and AlgaPSA
will silently degrade the provider to polling. Set the environment variable to
the final redirect destination so Graph receives a URL it can validate without
following any redirect.

At runtime:

* New subscriptions are created for about 60 hours.
* Maintenance runs every 15 minutes, looks 24 hours ahead, and renews or
  recreates subscriptions before they expire.
* Webhook providers also reconcile Inbox every 15 minutes as a safety net. After
  three reconciliation runs import mail without a webhook delivery, AlgaPSA
  switches the provider to polling.
* Polling runs every 3 minutes by default and needs only outbound HTTPS.
* Polling providers retry webhook registration every 24 hours and when you use
  **Test Connection**.

Inbound processing remains read-only in both modes. Refresh tokens are stored
server-side and are used to renew access tokens for background work and
outbound delivery.

## Enable outbound Microsoft Graph email

Connecting a Microsoft mailbox makes it available for selection but does not
change the tenant's outbound provider automatically.

1. Open **Settings → Email → Outbound Email**.
2. Select **Microsoft 365 (Microsoft Graph)**.
3. Select the connected sending mailbox and save. The sender and ticketing From
   address are tied to that mailbox; arbitrary From spoofing is not supported.
4. Use **Test Outbound Email** to verify the connection and optionally send a
   test message.

AlgaPSA sends through `/users/{mailbox}/sendMail` and requests that Microsoft
save a copy in Sent Items. A Graph 403 generally means `Mail.Send` consent or,
for a shared mailbox, Exchange **Send As** permission is missing. Reconnect the
provider after adding or changing delegated permissions.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| **Authorize Access** is disabled | Open **Settings → Integrations → Providers**. Enable a Microsoft app for Outlook email and select it in the Outlook email service row, or confirm the hosted platform setup is ready. |
| Microsoft shows **Need admin approval** | The tenant's consent policy blocks user consent. Ask an authorized Entra administrator to grant tenant-wide admin consent for the four delegated scopes. |
| OAuth reports a redirect error | Compare the displayed redirect URIs with the Entra **Web** redirect URIs character for character. Manual setup requires both `/api/auth/microsoft/callback` and `/api/auth/microsoft/email-setup/callback`. Confirm the app's supported account type matches the profile's Tenant ID. |
| OAuth succeeds, but the shared mailbox returns 403 | Confirm Exchange Full Access for the authorizing user, then confirm and re-consent `Mail.Read.Shared`. Graph consent does not grant mailbox membership. Once folder read access is verified, AlgaPSA routes shared mailboxes directly into polling delivery without creating a Graph webhook subscription. |
| Shared mailbox stays in polling delivery | Expected behavior. Microsoft does not support delegated change notifications for shared folders, so AlgaPSA enters polling delivery directly after verifying folder read access. Do not add application permissions. |
| Subscription creation or validation fails (or deployment is private/non-public) | Private/non-public deployments (for example `localhost`, private IPs, or `.local` hosts) and unreachable endpoints enter polling mode cleanly while retaining OAuth tokens. If you want webhook delivery instead, confirm public DNS, valid TLS, and inbound access to `/api/email/webhooks/microsoft`, and verify that `PUBLIC_WEBHOOK_BASE_URL`, `APPLICATION_URL`, `NEXTAUTH_URL`, or `NEXT_PUBLIC_BASE_URL` resolves directly without an HTTP redirect (Graph never follows redirects during validation). Shared mailboxes always use polling. |
| New mail does not create tickets | Check delivery mode and last-ingested time. Polling needs outbound access to Microsoft. Webhook mode also needs public inbound access. Use **Test Connection** to check Graph access and retry webhook registration. |
| Token refresh fails after working previously | The refresh token or consent may have expired or been revoked, or the bound app's client ID/secret changed. Restore the issuing app credentials if appropriate, then reauthorize the mailbox. |
| Mail from a subfolder is missing | Confirm the **Folder Filters** entry uses the correct path syntax: `Inbox/Subfolder` or `Inbox\Subfolder`. After editing the provider, save and reauthorize to re-register the subscription. If the path cannot be resolved, the provider card displays an error. |
| The provider is Ready, but AlgaPSA sends no replies | Select the mailbox under **Settings → Email → Outbound Email**, reconnect it if it predates `Mail.Send`, and run the outbound test. |
| The outbound test returns 403 | Reconnect the mailbox to grant `Mail.Send`. For a shared mailbox, also verify that the authorizing user has Exchange **Send As** permission. |
