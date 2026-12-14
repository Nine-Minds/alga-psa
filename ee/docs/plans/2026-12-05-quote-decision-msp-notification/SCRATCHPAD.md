# Scratchpad — quote-decision-msp-notification

## Discoveries (2026-12-05)
- Decision seam: `packages/billing/src/services/quoteDecisionService.ts` (methods `portal`, `email_link`, `msp_marked`), plus `quoteAcceptanceFinalizationService.ts` for email-link finalization (signer confirmation email uses `mailClass: 'sales'`).
- Lifecycle events already published after commit: `shared/lib/quotes/quoteLifecycleEvents.ts` (`queueQuoteLifecycleEvent`, `registerAfterCommit`).
- No existing internal notification category or template for quotes (searched `server/migrations`, `ee/server/migrations`).
- Internal notification creation: `createNotificationFromTemplateInternal` in `packages/notifications/src/actions/internal-notification-actions/internalNotificationActions.ts`; category/subtype seeding pattern in `server/migrations/20251111120002_add_appointments_internal_notifications.cjs`.
- Sales mail class email + in-app example: `packages/opportunities/src/lib/weeklyDigest.ts`.
- Client copy promising notification: `QuoteLinkDecisionPanel.tsx` and `features/billing.json` keys `quotes.publicDecision.*`, `quotes.public.confirmAccept`.

## Decisions
- Trigger at the decision seam, not the route, so every channel is covered once.
