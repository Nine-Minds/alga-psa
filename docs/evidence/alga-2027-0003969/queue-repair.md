# Render email before checking delivery quota

Start with `TenantEmailService.sendEmail` and the outbound template queue cases in `server/src/test/integration/surveyTriggerDispatch.integration.test.ts`. The tenant service converts any processor input into finished subject, HTML and plain text before the rate check. The Redis entry carries those fields and the delivery parameters. The retry reads the finished fields directly. Static messages supplied without template data retain literal template syntax.

## Baseline at `9eb5d477362bb374d3511fa95ec722a1f00226cc`

The reproduction used migrated, disposable PostgreSQL databases, a denied rate check, the real tenant service, and an initialized real delayed queue backed by an in-memory Redis fixture. The four production senders and the database Handlebars processor ran. The SMTP transport and workflow publishing were controlled.

| Path | Malformed fields accepted under quota denial | Valid messages that lost their processor on retry |
| --- | ---: | ---: |
| Portal invitation | 3 of 3 | 2 of 2 |
| Team invitation | 3 of 3 | 2 of 2 |
| Closed-ticket survey | 3 of 3 | 1 of 1 |
| Closed-project survey | 3 of 3 | 1 of 1 |

The malformed subject, HTML and text cases returned success and wrote a retry entry before rendering. The invitation transaction committed, and the survey senders returned an invitation. Each valid-entry probe read the stored JSON, found the processor object without its `process` method, changed the rate fixture to allow delivery, and drained the queue. All six drains failed to send. The first baseline attempt used the wrong locale settings table for the four valid invitation cases. The counts above come from the corrected baseline, before the delivery code changed.

## Outbound caller inventory

The inventory followed processor construction, template data and database table references, tenant and system delivery entry points, outbound ports and direct provider clients, and both email queues. Test fixtures, editor preview, template CRUD and branding writes, migration and seed helpers, and inbound adapters have no outbound dispatch from those entry points. The root and tenant processor modules retain their separate lookups. The tenant processor module and the custom and file processor constructors had no production instantiations in this inventory.

| Callers | Content at delivery and disposition |
| --- | --- |
| `sendPortalInvitationEmail`, `sendTeamInvitationEmail` | Render the selected database row first. One finished message serves tenant delivery and any system fallback. A render or lookup exception propagates to the portal transaction and the team reservation cleanup. Both helpers drop `'use server'` so they remain behind their authorized server-action and Temporal-activity callers (`portalInvitationActions`, `userInvitationActions`, `coManagedSeatActions`, `coManagedSeatTrialActions`, and `co-managed-provisioning-activities`). |
| `sendSurveyInvitation`, ticket closure and project completion | Render inside the invitation cleanup scope. Resolve labels and close date from the selected row's language, and pass the expiry string and rating array to Handlebars. The existing acceptance event follows a successful send or queue admission. The failure path removes the invitation before any survey-sent event. |
| `reportScheduleSendHandler` | Supplies a language-aware stored template. The tenant service renders it before quota. The handler still requires actual delivery and sets `rateLimitBehavior: 'fail'` for its ephemeral attachments. |
| `sendVerificationEmail`, `sendPasswordResetEmail` and the auth registry | Authentication senders already render stored templates before tenant delivery. Password-reset fallback reuses those fields. Signup verification retains its boolean result. |
| `clientPortalTenantRecoveryEmail`, including MSP recovery and no-account mail | System delivery bypasses the tenant queue. Stored fields now use shared Handlebars with safe diagnostics. The prepared recovery link rows retain compatibility with the double braces in existing stock templates. The interpolated row names and URL attributes are escaped before the markup is passed to Handlebars. Missing rows still use emergency copy. |
| `sendEventEmail`, ticket and project subscribers, credit and hour-block alerts, mentions, and SLA notification and escalation wrappers | Event templates are rendered before tenant delivery, with HTML normalization, reply context and attachment preparation. Ticket, project and mention callers can use the separate `EventEmailRetryQueue`, which stores event inputs and reconstructs the event at retry time. Comments with retry revalidation still leave the tenant service as a retryable failure and use the event queue. |
| `sendTestEmailAction` | Draft and stored templates already render using nested example data. The post-render static wrapper preserves the test prefix and empty text. Rate denial remains an immediate failure. |
| `EmailNotificationService.sendNotification` and `TenantEmailOutboundAdapter` | Stored fields render with the shared renderer before crossing the outbound port. Missing text falls back to visible HTML text. The port carries finished message content. |
| Invoice send actions and the invoice job handler | The invoice action now uses the shared renderer for invoice and receipt fields. The job handler builds its message before invoking the tenant service. Attachment revival and billing delivery acknowledgement rules still apply. |
| Quote send, reminder and acceptance, quote expiry, sales-order documents, accounting drift and opportunity drafting | Quote renderers use the shared renderer with a separate per-field review-link context. The existing Handlebars AST check still informs review-link placement. The other senders construct finished content before delivery. |
| Project status update, project phase/task imports, client/contact and ticket imports | Project status update renders the stored row via the shared renderer. Import notifications delegate to the event email path or supply finished content. |
| Workflow business operations for email, CRM and tickets | The workflow email action renders input templates before calling the registry's tenant service. The CRM quote and ticket closure actions pass static templates with data to the tenant service, which now renders them before quota. Jobs using the direct provider registry have their own prepared-message contract. |
| Marketing sequences and co-managed refusal acknowledgements | Sequences prepare merge fields, Markdown, tracking and unsubscribe content before entering tenant delivery. Refusal acknowledgements supply composed text and HTML. The tenant service snapshots both forms. |
| Attachment download codes, sender verification/probes, outbound diagnostics and conversation compose/reply | Download codes and verification messages are composed before delivery. Diagnostics send a prepared probe over a selected transport. Conversation delivery uses `sendPreparedEmailOnce` with its own authorized sender, attachment handling and delivery record. |
| System mail and direct Temporal or vendor transports | System verification and scheduling helpers, appointment requests, vendor support, cancellation, reactivation, autopay, billing alerts, tenant lifecycle and appliance mail construct or render prepared messages before their provider call. Tenant-scoped appointment mail may use tenant delivery. Platform-only messages use the system or direct provider contract. |
| `DelayedEmailQueue.enqueue` | The tenant service is the production writer. The queue rejects live processor or template-data inputs. Startup registers its consumer to pass the stored delivery parameters back to the tenant service. |

## Repaired queue results

All 12 malformed cases passed independently. Warnings identify the template name, field and safe line. The rate check, Redis writer and providers received zero calls. The invitation senders rejected inside a caller transaction, whose fixture write rolled back. Both survey senders deleted their invitation and emitted zero `SURVEY_SENT` events. The portal action's transaction and the team action's reservation release both depend on that rejection contract.

Six valid messages crossed the actual queue's JSON boundary. Both invitation senders exercised German wording and English fallback with a German recipient preference. The survey emails exercised English tenant fallback from a French recipient locale, localized close dates, ISO expiry and five indexed ratings. Concurrent drain calls claimed each message once. The compile spy counted three field compilations per message across admission and delivery. Both invitation provider-failure cases reused the rendered fields on system fallback without compiling again.

The service regression also covers a future processor under repeated denial, literal static braces, validation before a fail-on-denial rate check, and a direct attempt to enqueue an unfinished message. The `DelayedEmailQueue` unit suite verifies both enqueue rejection and stale-entry drain rejection (cleaning up the Redis entry without invoking `sendCallback`) when `templateProcessor` or `templateData` is present, alongside Redis recovery and attachment buffer revival.

## Fresh verification inbox

The existing loopback SMTP harness checked all three English database fields against the verification seed. It called the real verification sender for the named case. The second send used the same database processor and tenant service with the optional name omitted. The inbox decoded exactly two messages and found no template tags.

| Decoded subject | HTML introduction | Plain-text introduction |
| --- | --- | --- |
| Verify your email for Example & Co | Welcome! Please verify your email address to activate your account for `<strong>Example &amp; Co</strong>`. | Welcome! Please verify your email address to activate your account for Example & Co. |
| Verify your email | Welcome! Please verify your email address to activate your account. | Welcome! Please verify your email address to activate your account. |

Only the synthetic subjects and introductions are recorded here. The earlier captures and app walkthrough belong to the revisions named in [test-send evidence](test-send-repair.md) and [delivery evidence](delivery-repair.md).

## Regression results

| Suite | Passed | Skipped |
| --- | ---: | ---: |
| Permission, read-authorization, `'use server'` export, and product-access contract suites (S20 / F037) | 44 | 0 |
| Email workspace, including processor parity, escaping, missing values, loops, conditionals, malformed fields, authentication and provider fallback | 702 | 0 |
| Notifications workspace | 234 | 0 |
| Core server email/notification units (password-reset fallback, all `sendEventEmail*` suites, test send, `delayedEmailQueue`, recovery templates) | 119 | 0 |
| Server, portal, and user invitation caller units (`reportScheduleSendHandler`, `invoiceEmailHandler`, `coManagedSeatActions.gate`, portal & user invitation suites) | 143 | 0 |
| Billing workspace invoice sender, status gate, copies, brand logo, and quote template suites | 51 | 0 |
| Projects workspace full unit & contract suite (including updated `projectStatusUpdateTenantScoped.contract.test.ts`) | 1,269 | 0 |
| Survey template and trigger suites on migrated disposable PostgreSQL, including all outbound queue cases | 28 | 0 |
| Stored-template validator units | 3 | 0 |
| Temporal worker package artifact contract (`co-managed-package-artifact.test.mjs`) | 1 | 0 |

These runs passed 2,594 tests with zero failures and zero skips. The workspace email command excludes the separate infrastructure-backed email package DB lane by configuration. Earlier verification runs on the pre-queue revision also validated the loopback verification inbox (1), real SMTP password recovery actions and Redis event-retry recovery (40), and a fresh disposable database read-only scan of 731 stored rows / 2,193 fields.

Removing `'use server'` from `packages/email/src/sendPortalInvitationEmail.ts` and `packages/email/src/sendTeamInvitationEmail.ts` resolved the two S20/F037 unpinned permission-coverage violations without expanding `PERMISSION_COVERAGE_PINNED` (neither helper is imported by any `'use client'` module). Updating `packages/projects/src/actions/projectStatusUpdateTenantScoped.contract.test.ts` aligned its source contract with `renderEmailTemplateFields`.

The `@alga-psa/email` and `@alga-psa/notifications` builds and typechecks passed. The `@alga-psa/billing`, `@alga-psa/projects`, and full 12 GiB `server` typechecks passed. ESLint reported zero errors across all modified TypeScript files. The Temporal workspace build passed its emitted email, migration, salesbuildr, and avalara runtime graph checks, and the worker packaging contract test passed.

## Rollout

Run the already-approved [read-only template scan](delivery-repair.md#pre-rollout-scan) on the target database before deployment. Correct and rescan any invalid field. The fresh disposable database scan checked 731 stored rows and 2,193 fields with zero invalid fields. Keep the rollout release note with the template preflight.

Delayed entries written by the starting revision may contain incomplete processor state. The consumer rejects those entries with a fixed diagnostic. Recover affected business sends through their normal sender after checking whether a provider accepted the message. The delayed queue still uses its existing retry limits and atomic claim. The regression demonstrates one provider call per admitted fixture across concurrent drains.
