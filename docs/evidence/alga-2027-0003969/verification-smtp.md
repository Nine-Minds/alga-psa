# Verification email SMTP captures

The SMTP capture server decoded four deliveries on loopback. The harness used a fresh English fixture tenant in a disposable PostgreSQL instance for each run. The stock database row matched the migration module in all three message fields.

The named case invoked `sendVerificationEmail` with the `Example & Co` client row. The omitted case invoked `TenantEmailService.sendEmail` with the same database processor and left out `registrationClientName`. The harness used the actual sender, service, database lookup, processor, and SMTP provider. It supplied the English locale and the loopback provider at the routing seams and bypassed rate limiting, delivery logging, and workflow publication.

Both runs checked the entire decoded subject and both message bodies for stray template tags. These excerpts omit recipient addresses, message IDs, and verification links.

## Baseline at `29c4f53a6742d50ae466e34e4f7931cb74120d51`

### Named client

**Decoded subject**

`Verify your email for Example & Co`

**HTML introduction**

`Welcome! Please verify your email address to activate your account for <strong>Example &amp; Co</strong>.`

**Plain-text introduction**

`Welcome! Please verify your email address to activate your account for Example & Co.`

### Omitted client

**Decoded subject**

`Verify your email`

**HTML introduction**

`Welcome! Please verify your email address to activate your account.`

**Plain-text introduction**

`Welcome! Please verify your email address to activate your account.`

## Shared Handlebars renderer

### Named client

**Decoded subject**

`Verify your email for Example & Co`

**HTML introduction**

`Welcome! Please verify your email address to activate your account for <strong>Example &amp; Co</strong>.`

**Plain-text introduction**

`Welcome! Please verify your email address to activate your account for Example & Co.`

### Omitted client

**Decoded subject**

`Verify your email`

**HTML introduction**

`Welcome! Please verify your email address to activate your account.`

**Plain-text introduction**

`Welcome! Please verify your email address to activate your account.`
