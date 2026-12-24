# Email Settings Access Guide

## Overview

The Email Settings component allows administrators to configure email providers, manage custom domains, and set up email delivery preferences for the tenant.

## Accessing Email Settings

The Email Settings interface is now available in the main Settings page:

1. Navigate to **Settings** from the bottom menu
2. Click on the **Email** tab

Alternatively, you can directly access it via:
- URL: `/msp/settings?tab=email`

## Block outgoing email to an address

An administrator with permission to update ticket settings can open **Settings → Email → Outbound Email → Blocked recipients**. Enter a full address such as `no-reply@accounts.google.com` and select **Block**. You can also open **Reach → Manage outbound email** on a contact and block any of its addresses. Select **Unblock** in either place to allow future messages.

Changes take effect immediately for the organization. Each entry matches one address, ignoring case and surrounding spaces. The block stays in place if a contact is edited or deleted. Incoming mail still follows your usual ticket rules.

When a verified sender opens a new ticket by email, the PSA automatically adds addresses such as `no-reply@accounts.google.com`, `noreply@example.com`, and `billing.do-not-reply@example.com` to the list before sending the first acknowledgment. It checks the mailbox name before the @ sign. It ignores display names, domains, message text, copied recipients, and the receiving mailbox itself.

Select **Unblock** to make an exception for that address. Future tickets respect your choice until you block it again. For senders whose identity the mail provider cannot verify, add the address manually.

The PSA removes blocked addresses from To, Cc and Bcc, including on delivery retries. If no To recipient remains, it skips the entire message so a copy never becomes the primary recipient. The block also applies to account invitations, password resets sent for the organization, invoices and test emails. Use care with addresses that people use to sign in.

## Inbound vs. Outbound Providers

> **Microsoft 365 / Entra (and Gmail) connectors are inbound-only.** They read a
> mailbox and turn messages into tickets — they are never used to send email.
> A Microsoft provider showing **Ready** only means its Entra app credentials
> (client ID + client secret) are configured; it does not enable outbound sending.
>
> Outbound email is sent through **SMTP** (available on all tiers) or **managed
> Resend domains** (Solo tier and up). On appliance / Essentials-tier installs the
> outbound provider is locked to SMTP: go to **Settings → Email → Outbound**, fill in
> the SMTP host, port, username, password, and From address, then save. The outbound
> domain is derived from the SMTP From address (not from any inbound mailbox), which
> enables the "Ticketing From" field.
>
> See `../inbound-email/setup/microsoft.md` for details.

## Features Available

### 1. Email Providers Configuration
- Configure SMTP settings (host, port, username, password)
- Set up Resend API integration
- Enable/disable providers
- Set provider priorities for failover

> **Credential storage.** SMTP passwords and Resend API keys are stored as versioned tenant secrets rather than as plain-text columns. When you read back a saved SMTP or Resend configuration, the password or API key field shows `***` — this is by design. To replace a credential, overwrite the field with the new value and save; the previous version is retained internally but is no longer used. This change affects the API response shape for `/api/v1/email-settings`: credential fields that previously returned the raw value now return `***`.

### 2. Custom Domains
- Add custom email domains
- View DNS configuration requirements
- Verify domain ownership
- Monitor domain verification status

### 3. General Settings
- Choose default email provider (SMTP, Resend, or Hybrid)
- Enable/disable provider fallback
- Enable/disable email tracking
- Set daily email limits

### 4. Outbound Connection Diagnostics

The **Run diagnostics** button on the Outbound Email tab opens a step-by-step diagnostics dialog that replaced the older single-action test button. The dialog runs each delivery step individually — TCP connection, TLS negotiation, SMTP AUTH, and a probe send — and shows a **pass / warn / fail** status for each. Failed steps include the SMTP error code, the raw server response, and the specific command that triggered the failure, so configuration problems (wrong port, TLS mismatch, bad credentials) can be corrected without guessing. An **Export support bundle** button in the dialog produces a redacted diagnostic log suitable for sharing with your email provider or Nine Minds support.

The same diagnostics dialog is available for the Microsoft 365 and Resend outbound providers where applicable; the underlying step modules (`smtp.ts`, `m365.ts`, `resend.ts`) are wired through the shared `shared/services/diagnostics/runner.ts` kernel.

## Required Permissions

Users need appropriate permissions to access and modify email settings. The component uses server actions that automatically check user authentication and tenant context.

## Technical Implementation

The Email Settings component is located at:
- Component: `/server/src/components/admin/EmailSettings.tsx`
- Server Actions: `/server/src/lib/actions/email-actions/`
  - `emailSettingsActions.ts` - Main settings management
  - `emailDomainActions.ts` - Domain management
  - `emailActions.ts` - Email sending functionality

The component is integrated into the main Settings page (`/server/src/components/settings/general/SettingsPage.tsx`) as a new tab.

## Database Tables

The following tables store email configuration:
- `tenant_email_settings` - Tenant-wide email configuration
- `email_domains` - Custom domain management
- `email_sending_logs` - Email delivery tracking
- `email_provider_health` - Provider health monitoring
- `email_templates` - Customizable email templates

## Workflow Integration

Domain verification is handled through the workflow system. When a new domain is added, a verification workflow is automatically triggered to handle DNS verification and provider setup. The workflow polls for DNS record detection with exponential back-off, starting at 5-minute intervals and increasing to a maximum of once per hour, for up to **72 hours** from when the domain was added. If DNS records are not detected within that 72-hour window, the workflow records a failure and the domain status is automatically set to **Failed**; the domain must then be removed and re-added to start a new verification attempt.
