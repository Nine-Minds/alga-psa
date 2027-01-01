# Entra setup wizard diagnostics and visible preview errors

Status: implemented locally · Plan pl-c835ad46, revision 1 · PSA ticket alga-2026-0003822

## Original problem

An MSP setting up Microsoft Entra sync cannot diagnose a failing connection until a first sync has succeeded, which is exactly when they most need diagnostics.

- `EntraIntegrationPage` shows `EntraSetupWizard` until `status.hasCompletedFirstSync` is true, then `EntraConsole` (`selectEntraSurfaceMode` in `entraSetupModel.ts`).
- `EntraDiagnosticsDialog` is mounted only in `EntraConsole` (Connection tab **Run diagnostics**, Overview attention list). The wizard, including the Preview & pilot step (`PilotSyncControl`), has no entry point.
- When the preview fails, `POST /api/integrations/entra/sync/preflight` passes the error through `entraRouteErrorMessage` (`app/api/integrations/entra/_errors.ts`). Anything that is not an `EntraOperatorError` or one of four known strings becomes "Entra preflight failed." The original error is not logged, so neither the operator nor the application logs show the cause.
- Internal and public docs send the operator to Connection → Run diagnostics, a tab that does not exist until after the first sync.

Result: an operator stuck before the first sync sees a generic message, has no self-service diagnostics, and support cannot recover the cause from logs.

## Goals

1. The setup wizard can open the existing `EntraDiagnosticsDialog` once a connection exists: on the Connect step (after credentials are stored) and on the Preview & pilot step.
2. A failed preview tells the operator to run diagnostics and offers the action inline.
3. Every error replaced by the generic fallback in Entra routes is logged server-side with tenant context and the original error.
4. Preview-path failures that have an operator-actionable cause are raised as `EntraOperatorError` so the real reason reaches the screen.
5. Internal guide and public docs tell a pre-first-sync operator where diagnostics are.

## Non-goals

- A new or separate diagnostics UI or API. Reuse `EntraDiagnosticsDialog` and `/api/integrations/entra/diagnostics` (+ `/diagnostics/clients`).
- Changing the setup→console switch rule.
- Changing what diagnostics check, or adding scheduled/persisted diagnostics.
- Surfacing raw driver/stack detail to the UI (the fallback still protects that).

## Users and flows

Persona: MSP admin (on hosted or a self-hosted appliance) connecting Entra for the first time, with `system_settings:read`.

Flow A (preview fails):
1. On Preview & pilot, operator clicks Preview.
2. Preview fails. The error banner shows the specific operator message when available, otherwise a message that says the preview could not be completed and to run diagnostics, with a **Run diagnostics** button.
3. The button opens `EntraDiagnosticsDialog`. Connection diagnostics run; selected-client diagnostics are available for mapped clients.

Flow B (proactive): a **Run diagnostics** button sits on the Connect step (once credentials are stored / status is connected) and on the Preview & pilot step, always available there, not only after a failure.

## UX notes

- Use the existing dialog unchanged in content. Button id pattern: `entra-setup-run-diagnostics-<step>` and `entra-pilot-preflight-run-diagnostics`.
- `EntraDiagnosticsDialog` takes `onNavigate(tab)` for recommendations whose action is to go to a console tab. In the wizard there are no console tabs. The wizard must supply a mapping from console tab ids to wizard steps (e.g. `connection` → Connect step, `clients` → Map step); tabs with no wizard equivalent must not render a dead navigate action (hide the action button or fall back to the text remedy). Decide the mapping in implementation; record it in SCRATCHPAD.
- Copy changes go through locale files for every shipped locale (`server/public/locales/*/msp/integrations.json`), e.g. `integrations.entra.pilot.errors.preflightFailed` gains a "run diagnostics" hint.

## Server / API notes

- `entraRouteErrorMessage(error, fallback)` is used by `discovery`, `mappings/preview` and `sync/preflight` routes. Add logging at the point the fallback is chosen: log level error, include tenant id, route name/fallback, error name/message and stack (server log only). Requires the helper to receive a context argument (tenant + route) or the routes to log before calling it; prefer one place (the helper) so all three routes are covered.
- Never log secrets/tokens: reuse the diagnostics redaction helper (`lib/integrations/entra/diagnostics/redaction.ts`) on the message if it may contain token material.
- Audit `lib/integrations/entra/sync/preflightService.ts` and the provider adapters it calls (direct Graph, CIPP) for thrown errors with an operator-actionable cause (no connection, token refresh failure, Graph 401/403/consent missing, timeout, unreachable). Convert those to `EntraOperatorError` with an existing code, or add a code only if none fits. Move the four legacy strings in `OPERATOR_READABLE_MESSAGES` to `EntraOperatorError` throws where the throw site can import the class.

## Docs

- `ee/docs/guides/entra-integration-phase-1.md` Diagnostics section: diagnostics are available from the setup wizard (Connect and Preview & pilot steps) as well as the console.
- Public doc `nm-store` `packages/nm-store/src/site/content/docs/microsoft-entra-sync-integration.md` ("Run connection diagnostics" section and the Preview & pilot step): add how to run diagnostics before the first sync.

## Risks

- Dialog recommendations assume console context (navigate actions). Mitigated by the tab→step mapping above.
- Over-logging: the helper is on hot-ish paths only on failure, so volume is bounded by failures.
- Permission: diagnostics require `system_settings:read` / Entra read access; the wizard already requires Entra access, so no new gate. Hide the button if the user lacks read access.

## Discover and Map

Both steps offer **Run diagnostics** when the connection is saved and the operator has Entra read access.

## Acceptance criteria

- Before the first sync, with a stored connection, an operator can open Entra diagnostics from the wizard and get the same report the console gives.
- A failed preview shows either the specific operator message or a message pointing to diagnostics with a working button.
- Any Entra route error that falls back to the generic message produces a server log line with tenant id, route and the original error.
- Known actionable preview failures show their real cause instead of "Entra preflight failed."
- Both docs describe running diagnostics before the first sync.
