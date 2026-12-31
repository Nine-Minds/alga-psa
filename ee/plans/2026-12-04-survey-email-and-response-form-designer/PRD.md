# Survey email on the shared layout + designable survey response form

Date: 2026-12-04
Branch: `feature/survey_email_form_design`

## Goals

The customer-satisfaction survey email is the only system email that builds its own HTML.
It carries off-palette colors, prints the plain-text fallback list inside the HTML body, shows an
empty "Technician:" line, prints a raw ISO timestamp, and draws its rating pills from code with a
hardcoded amber that neither the tenant palette rewrite nor the template editor can reach. The page
it links to is a fixed card: one rating row and one comment box, with no way for an MSP to ask
anything else.

Two outcomes:

1. The survey email joins the standard branded layout (gradient header, shared footer, palette
   tokens) with emoji kept as the rating marks, and the rating row moves into the stored template
   so branding and the template editor can reach it.
2. The response form becomes fully designable in the existing service-request forms designer, with
   an obligatory rating block, designable appearance, and answers stored against a published form
   version.

Plus a scale-aware negative-response rule and four defects found on the way.

## Confirmed decisions (operator, 2026-12-04 — not reopened here)

1. The survey email keeps the house style: gradient header, shared layout, palette tokens, standard
   footer. The email is **not** designed in the forms designer.
2. Emoji stay as the rating marks. The 10-point emoji map changes.
3. Clicking a rating in the email only pre-selects it on the page. Nothing is saved until Submit.
4. A submitted response is final. No "change my answers".
5. The whole response form is designable. The rating block is obligatory: exactly one per survey
   form, not deletable, not hideable, not optional, not conditional — but movable anywhere.
6. The response page shows the designed form and nothing else. No automatic tenant logo/name row.
7. The negative-response threshold becomes scale-aware.
8. The survey email stays separate from the ticket-closed email. Triggers are unchanged.
9. Reuse the existing service-request form builder. No second designer.

## Operator amendments (2026-12-05 01:58 — these refine the decisions above)

- **A1 One version end to end.** The template's rating columns are projected from the form on
  PUBLISH only, never on a draft save. An invitation's email and its respond page come from the
  same pinned form version. From group 3 on, submit validation, the `rating_scale` written on the
  response, and the negative rule all use the **pinned** version's scale, not the template's current
  one. Invitations sent before the migration (no `form_version_id`) resolve to version 1.
- **A2 Other writers.** `createSurveyTemplate` / `updateSurveyTemplate` still accept rating type,
  scale, labels and prompts. After group 3 they change the form (or drop those inputs); nothing
  writes the projected columns directly.
- **A3 Tenants with branded email copies.** Re-upsert migrations never touch
  `tenant_email_templates`, so a tenant that applied an email palette keeps a rewritten copy of the
  OLD survey email. It must not be classified as tenant-customized and skipped forever.
- **A4 Threshold arithmetic.** Integer math on both sides: `floor(scale * 2 / 5)` in JS,
  `(sr.rating_scale * 2) / 5` (integer division) in SQL. `rating_scale` is never null where the SQL
  reads it. Backfill one update per (tenant, template), not per response.
- **A5 Layering.** `@alga-psa/forms` must not depend on `@alga-psa/tickets`; the calendar-date
  helpers move down a layer and tickets re-exports them.
- **A6 Appearance outside surveys.** With no appearance values set a form leaves the host's theming
  untouched, dark mode included. Page background applies only where the form owns the page; the
  builder host decides which appearance controls it shows.
- **A7 Ten-point row on small screens.** ~296px of body column at a 360px viewport, ~256px at 320px.
  Drop cell spacing and padding before shrinking the emoji; cover 320px in the rendering test.
- **A8 Placeholders in display blocks** are inserted as escaped plain text, never HTML. The Closed
  date in the email is date-only, in the tenant's timezone if one is configured, otherwise UTC.

## Part A — email template

### Current state

- `server/migrations/utils/templates/email/surveys/surveyTicketClosed.cjs` builds its own document
  and never calls `wrapEmailLayout`. Off-palette `#f8fafc` / `#f1f5f9` / `#2563eb`, radius 12, no
  standard footer. `surveyProjectClosed.cjs` reuses its `COPY` / `buildBodyHtml` / `buildText`, so it
  inherits every problem.
- Line 150 prints `{{rating_links_text}}` — the plain-text fallback, one raw URL per rating — inside
  the HTML body, right under a grey box that already prints the raw `{{survey_url}}`.
- Line 133 prints "Technician: {{technician_name}}" even when the name is empty
  (`surveyService.ts:254` sends `''` for an unassigned ticket).
- Line 153 prints `{{ticket_closed_at}}`, a raw ISO string (`surveyService.ts:268`).
- The heading repeats the subject and the ticket number appears three times.
- The rating buttons come from `buildRatingButtonsHtml` (`surveyService.ts:531`): inline-block `<a>`
  pills with a hardcoded amber `#fbbf24`. Neither `applyEmailPalette` (a literal rewrite over stored
  template rows) nor the template editor can reach them; ten of them wrap into a ragged second row;
  inline-block padding/radius is unreliable in Outlook.

### Target

Sibling to match: `server/migrations/utils/templates/email/tickets/ticketClosedClient.cjs`, per
`server/migrations/utils/templates/README.md`.

1. Both survey templates call `wrapEmailLayout` with a localized `headerLabel` ("Feedback Request"),
   `headerTitle` = the ticket/project subject, `headerMeta` = "Ticket #<number>" (project wording for
   the project variant), and the standard localized footer ("Powered by AlgaPSA · Keeping teams
   aligned" and its shipped translations). Colors: only tokens from `_shared/constants.cjs` plus the
   neutral text colors the sibling templates already use (`#0f172a`, `#1f2933`, `#475467`, `#eef2ff`).
2. Subject in the house pattern: `How did we do? • {{ticket_subject}}`.
3. Body, top to bottom:
   - intro paragraph "Hi {{contact_name}}, your ticket has been resolved and closed.";
   - the prompt (`{{prompt_text}}`) in bold;
   - the rating row;
   - the help line "Pick a rating, then confirm it on the next page.";
   - detail rows in the sibling's table style — Closed (date formatted for the recipient locale),
     and Assigned To only when a technician exists, via `{{#if technician_name}}`;
   - one fallback line "Buttons not working? **Open the survey**" linking to `{{survey_url}}`.
   The HTML body must not contain `rating_links_text`; the text part keeps it.
4. **The rating row is rendered by the stored template**, not by code. A new array variable
   `rating_options` (`{ rating, label, display, url }`) is iterated with `{{#each}}` (the processor is
   Handlebars — `packages/email/src/templateProcessors.ts`). It is a table of cells, no flex, no grid,
   no inline-block. Each cell is a light tile: background `INFO_BOX_BG`, 1px border
   `INFO_BOX_BORDER`, radius 10, text `BRAND_DARK` — palette tokens, so tenant branding rewrites them
   and the emoji stay readable whatever the tenant's primary color is.
   - 3- and 5-point: ~30px mark with the rating label under it.
   - 10-point: ~22px mark with the number under it, all ten in one row at 600px, and
     "1 = {{rating_low_label}}" / "10 = {{rating_high_label}}" under the row.
   - Rating types `stars` and `numbers` use the same tile with their own mark (`N ★`, `N`).
   - **Narrow screens (A7):** the outer table is `width:100%;max-width:600px` and each of the ten
     cells is `width:10%`, `cellspacing=0`, with no horizontal cell padding on the 10-point variant.
     The ten equal cells therefore compress proportionally instead of wrapping into a ragged second
     row: ~29px per tile at a 360px viewport, ~25.6px at 320px, which still clears a 22px emoji
     (emoji advance ≈ 1em). No media queries — Outlook ignores them. The fallback "Open the survey"
     line below the row covers the worst clients.
5. **Emoji maps.** Today there are two copies: `EMAIL_EMOJI_MAP` (`surveyService.ts:501`) and
   `EMOJI_MAP` (`packages/surveys/src/components/shared/RatingDisplay.tsx:18`). One shared pure module
   replaces both, keyed by scale:
   - 5-point: 😞 😕 😐 🙂 😀 (unchanged)
   - 10-point: 😡 😞 🙁 😕 😐 🙂 😊 😀 😍 🤩 (today 5 = 😀 while its label is "Average")
   - 3-point: 😞 🙂 😀, matching the default labels Poor / Good / Excellent (today 2 = 😐)
   - any other scale interpolates into the 10-point map, as the current code does.
6. **Every existing variable name keeps working** (`ticket_number`, `contact_name`, `ticket_subject`,
   `technician_name`, `prompt_text`, `thank_you_text`, `rating_buttons_html`, `survey_url`,
   `rating_links_text`, `tenant_name`, `ticket_closed_at`, …): tenants may hold customized copies in
   `tenant_email_templates`. `rating_buttons_html` stays populated and takes the new tile look, so a
   customized copy that still uses it renders in the new style. New variables are registered in
   `packages/notifications/src/lib/templateVariables`.
7. Shipped as edited `.cjs` modules plus a new re-upsert migration, with copy for all 9 locales
   (en, fr, es, de, nl, it, pl, pt, sv). `templateLocaleParity.test.ts` enforces the set; `es` is
   usted-only and the i18n glossary checks apply.

### A3 — what happens to a tenant's branded copy of the old survey email

`upsertEmailTemplate` writes `system_email_templates` only. A tenant who ran "Apply branding" holds
a row in `tenant_email_templates` that is the OLD survey stock with its palette substituted. After
this change `classifyTenantTemplate` compares that row against the NEW stock, finds it different,
sees it still carries the applied palette tokens, and returns `customized` — which the apply flow
skips unless the name is explicitly ticked. The tenant would keep the old broken email forever.

Chosen fix: **teach the classifier the superseded stock.** `ClassifyTenantTemplateInput` gains
`supersededSystemRows`: stock rows this template used to ship, same language. A tenant row that
equals any of them — raw or with the applied palette substituted, subject included, through the same
`equalsBrandedStock` comparison the split-source case uses — is `branded`, so the next apply rebuilds
it from the new stock in the tenant's colors. A row the tenant actually edited still fails every
comparison and stays `customized`, untouched.

The superseded rows live in `packages/email/src/branding/supersededSurveyStock.ts`: a frozen port of
the pre-redesign `surveyTicketClosed.cjs` / `surveyProjectClosed.cjs` builders (subjects + COPY +
`buildBodyHtml`), producing the 18 rows the old migration wrote. It is a snapshot: it is never
edited again, only appended to if these templates are redesigned a second time.

Rejected alternative: rebuilding the rows inside the migration. It would need each tenant's applied
palette inside a `.cjs` migration and would rewrite rows at deploy time rather than when the tenant
next applies branding — more blast radius for the same outcome.

## Part B — response form designer

### What exists

- Schema v2 `BasicFormSchema { fields, settings }` in `server/src/lib/service-requests/formSchema.ts`
  (pure, client-safe). Settings today: `layout.width`, `submitLabel`, `successMessage`
  (lines 126-134); `normalizeFormSettings` (~line 220) drops anything else.
- Field vocabulary in `@alga-psa/ui/form-fields` — inputs plus display blocks (section / text /
  callout / divider). There is no rating type.
- Visibility rules in `formVisibility.ts`; renderer
  `server/src/components/service-requests/ServiceRequestFormRenderer.tsx` (depends only on
  form-fields + formSchema).
- Builder UI in `server/src/app/msp/service-requests/form-builder/`
  (`ServiceRequestFormBuilder.tsx`, Canvas, Inspector, Outline, VisibilityRules, TemplateGallery,
  `formBuilderPalette.ts`, `formBuilderState.ts`), wired to service-request actions and props
  (`definitionId`, `ticketTextTemplates`, …). Designer chrome comes from
  `@alga-psa/ui/components/designer`.
- Service requests publish a versioned `form_schema_snapshot`.
- Survey side: `survey_templates` (`rating_type`, `rating_scale`, `rating_labels`, `prompt_text`,
  `comment_prompt`, `thank_you_text`); settings UI
  `packages/surveys/src/components/templates/TemplateForm.tsx` with `SurveyPreviewPanel.tsx`; public
  page `server/src/app/surveys/respond/[token]/page.tsx` rendering
  `packages/surveys/src/components/public/SurveyResponsePage.tsx`; submit in
  `packages/surveys/src/actions/surveyResponseActions.ts` (rating + comment only).

### B1 — extraction

A second consumer has arrived, so the engine changes to fit rather than growing flags bent around
service-request assumptions (the repo's "Leverage & Layering" case).

- New package `packages/forms` (`@alga-psa/forms`) holds `formSchema.ts`, `formVisibility.ts`,
  `formValidation.ts` and the pure submission-validation helpers.
  `server/src/lib/service-requests/{formSchema,formVisibility,formValidation}.ts` become re-export
  shims, so every existing import and test stands unchanged.
- **A5:** `@alga-psa/forms` must not depend on `@alga-psa/tickets`. `formatCalendarDate`,
  `isCalendarDate` and `resolveLocale` move from `packages/tickets/src/lib/titleTokens` down to
  `@alga-psa/core`; tickets re-exports them so its own callers do not move.
- The renderer moves to `server/src/components/forms/FormRenderer.tsx`;
  `ServiceRequestFormRenderer.tsx` stays as a thin wrapper with its exact name and props.
- The builder moves to `server/src/components/forms/builder/*` behind a `FormBuilderHost` adapter:
  persist / validate / publish callbacks, palette entries, per-element constraints, token catalog,
  inspector extensions. The files under `msp/service-requests/form-builder/` become wrappers wiring
  the existing service-request actions. Service-request behaviour and its tests stay unchanged.

### B2 — rating element

A `rating` field type in `@alga-psa/ui/form-fields` (kind `input`, number value; the control renders
the tiles from `ratingMarks.ts`; config on `field.rating { type, scale, labels }`), normalized and
validated in `@alga-psa/forms`. Its inspector edits rating type (stars / numbers / emojis), scale
(3 / 5 / 10), labels and the question text. Other elements' visibility rules can depend on its value
(follow-up questions only for low scores).

In a survey form: exactly one, required, not deletable, not hideable, not conditional — movable to
any position, bottom included. Enforced twice: `validateSurveyFormSchema` in the package (so a
hand-posted schema cannot violate it) and the builder host constraints (so the UI never offers it).

"Never offers it" is load-bearing, not decoration. A refusal the designer still lets the author
produce is a dead end: adding a second score made every debounced autosave fail, and the
obligatory-block rule hid the delete button on the block just added, so only undo got the author
out. The host therefore:

- drops the `rating` palette entry while the form already holds one
  (`FormBuilderHost.paletteEntryAvailable`, which also keeps the never-servable `file-upload` out),
  and offers it again if a form somehow has none;
- hides the inspector's duplicate button for a rating element
  (`FormElementConstraints.canDuplicate`, new alongside `canDelete` / `canCondition` /
  `canMakeOptional`);
- marks only the **obligatory** block — the first rating element in form order — undeletable, so a
  document that arrived with two is still escapable;
- shows the refusing action's own (localized) message as the save notice's detail, rather than the
  bare "Failed to save the form."

### B3 — one source of truth for the rating configuration

The **rating element in the published form version** is canonical. `survey_templates.rating_type`,
`rating_scale`, `rating_labels`, `prompt_text`, `comment_prompt` and `thank_you_text` become a
**projection** of the form, rewritten in the same transaction as a publish — **never on a draft save
(A1)** — so `surveyService`, the token service, submit validation and analytics keep reading exactly
what they read today. **A2:** `createSurveyTemplate` / `updateSurveyTemplate` keep their inputs but
route them through the form (rating element + bound comment field + `successMessage`); nothing writes
the projected columns directly any more.

### B4 — appearance in the designer

`settings.appearance { accent, pageBackground, cardBackground, text }` — all optional, `#rgb` /
`#rrggbb`, validated and lowercased in `normalizeFormSettings`. **A6:** with no values set the
renderer emits no color styles at all, so the host's theming (including the client portal's dark
mode) is untouched; `pageBackground` is only honoured where the form owns the page (the survey
respond page), and the builder host declares which controls it shows, so service requests do not
offer a control that does nothing. A contrast guard picks button text by relative luminance and the
builder warns below 4.5:1 for accent-on-card. The settings live in the shared schema, so
service-request forms get the same fields (minus the controls their host does not show).

### B5 — the public response page

Renders the **pinned published schema** with the shared renderer, using the form's own width and
colors. No page chrome, no tenant logo/name row. If the page should say which ticket the survey is
about, the MSP puts a text block in the designer with placeholders (`{{ticket_number}}`,
`{{ticket_subject}}`, `{{project_number}}`, `{{project_name}}`, `{{client_name}}`, `{{contact_name}}`,
`{{technician_name}}`) resolved server-side from the invitation's subject. **A8:** placeholders are
substituted as escaped plain text, never HTML.

### B6 — prefill

`?rating=N` pre-selects the rating element wherever it sits. When prefilled the block shows a notice
in the info style: "You picked <emoji> <label>. It is not sent yet: press <submit label> to send it."
The page scrolls the rating block into view on load when prefilled, so a rating block placed low in
the form is not missed. Nothing is saved until Submit.

### B7 — storage

In the service-request manner:

- `survey_templates.form_schema` — the draft.
- `survey_form_versions` — `(tenant, version_id)` composite PK, composite FK to the template,
  `version_number`, `form_schema_snapshot`, `published_at` / `published_by`; plus a current-published
  pointer on the template.
- `survey_invitations.form_version_id` **pins** the version live at send (A1), so the email and the
  respond page agree even after the MSP republishes.
- `survey_responses.answers` jsonb + `form_version_id` (the version actually answered).
  `survey_responses.rating` and `comment` stay real columns, so every existing reader — responses
  list and detail, ticket and client summary cards, analytics, `SURVEY_RESPONSE_SUBMITTED` /
  `SURVEY_NEGATIVE_RESPONSE` and the workflow events — keeps working.
- Invitations sent before the migration have no `form_version_id` and resolve to version 1 (A1).
- Citus rules: tenant in every key and WHERE, composite FKs, per-row literal updates, no RLS, no
  `@alga-psa/db` import in migrations.
- A new tenant table is not usable until it is declared: `tenantTableMetadata`,
  `server/migrations/utils/tenantDb.cjs`, the deletion manifest and the deletion-order literal all
  name `survey_form_versions`. Without the first two, `tenantDb(...).table(...)` refuses the table
  and every send and every respond-page load fails; without the last two, tenant deletion leaves
  rows behind that block the final `tenants` delete. It is cleared before `survey_templates`, the
  table it snapshots.

### B8 — migrating existing templates

Every existing template becomes a default form: a rating block (question = `prompt_text`, type /
scale / labels as stored — saved custom labels survive) plus one optional long-text field (label =
`comment_prompt`, bound to the `comment` column), `successMessage` = `thank_you_text`. Published as
version 1. New templates start from the same default.

### B9 — submission validation

Answers are validated server-side against the **pinned** schema, reusing the service-request
submission validation from `@alga-psa/forms` (required, visibility, option membership). The page is
public and unauthenticated, so the survey palette leaves out element types that need a signed-in
user or tenant data lookups: file upload and dynamic option sources.

### B10 — MSP UI

The survey template screen opens the designer for its form; the preview uses the real renderer.
Response detail shows every answer; export / print includes them. Analytics over choice answers is
the last group.

### B11 — strings

All MSP and public UI strings go through `t()` with translations; interactive elements carry
kebab-case ids.

Two seams the `t()` rule alone does not cover, because what they produce is *stored* or crosses the
server boundary as text:

- **Stored wording.** A template's question, comment label, thank-you line and every score label are
  read by the client, in the email and on the respond page. The settings form used to pre-fill them
  from the locale files; now that the form lives in the designer, `createSurveyTemplate` is the only
  writer left, so it resolves them with `getServerTranslation` —
  `settings.form.defaults.{promptText,commentPrompt,thankYouText}` and
  `rating.defaults.<scale>.<score>` — before zod's English defaults can stand. The resolver is
  threaded through `buildDefaultSurveyFormSchema` and `applySurveyTemplateSettingsToForm`, so a
  scale change re-words the labels in the same language. Outside a request scope the translator
  falls back to the default locale and a missing key to English; never a throw.
- **The publish pre-flight.** `withAuth` localizes a returned `actionError` through its `messageKey`,
  but a pre-flight list is not a refusal, so `validateSurveyFormForPublishAction` translates its own
  messages (every issue already carries a key via `describeSurveyFormIssue`). The headline above them
  comes from the host: `FormBuilderPublishHost.blockedMessage`, which the survey host fills with
  `settings.form.publishBlocked` — the designer's default sentence points at a service-request
  definition page a survey template does not have.

## Part C — scale-aware negative threshold

Today `NEGATIVE_RATING_THRESHOLD = 2` regardless of scale, in two places:
`packages/surveys/src/actions/surveyResponseActions.ts:30` (used at 310 and 355-362, including the
event payload's `threshold`) and `packages/surveys/src/services/SurveyAnalyticsService.ts:22` (SQL at
68 and 173). "Good" (2 of 3) is flagged; 3-4 of 10 is not. The dashboard label at
`ResponseMetrics.tsx:112` says "Negative Responses (<= 2 stars)".

Target: one shared rule — negative when `rating <= floor(scale * 2 / 5)`: 1 of 3, 1-2 of 5, 1-4 of 10.
**A4:** integer math on both sides so JS and SQL cannot disagree — `Math.floor(scale * 2 / 5)` in JS,
`(sr.rating_scale * 2) / 5` (Postgres integer division) in SQL.

The analytics SQL needs the scale each response was given on, so `survey_responses.rating_scale` is
added, backfilled from each response's template with **one update per (tenant, template)** (literal
values only — Citus), then defaulted and made NOT NULL. Submit writes it from the invitation's
template today, and from the pinned form version from group 3 on (A1). The dashboard label becomes
"Negative Responses (bottom 40% of scale)" in all 9 locales.

## Part D — defects fixed in the same card

1. `surveyService.ts:102` `appendDebug` appends to a local `survey-debug.log` on every send,
   including the contact's email address. Removed, with every call site.
2. `TemplateForm.tsx:150`: an effect keyed on rating type/scale resets the labels text to the
   defaults and runs on mount, overwriting saved custom labels when a template is opened. Settled by
   construction rather than guarded: the rating marks, the scale and the per-score wording are the
   form's now, edited in the designer, so the settings form holds no copy of them to overwrite and
   the effect is gone. The B8 migration carries the stored labels into the form (operator note D.2
   allows either route).
3. `SurveyResponsePage.tsx:185` ignores the template's `comment_prompt` and shows a fixed label. It
   reads `invitation.template.commentPrompt`, which the token service already delivers. (The B8
   migration carries the stored prompt into the form, so the designer keeps it too.)

## Order of work

Five groups, each green on its own:

1. **email-rules-defects** — email templates, shared emoji map, scale-aware threshold, the four
   defects, the branding classifier's superseded-stock rule.
2. **forms-extraction** — builder/renderer extraction with service requests unchanged, appearance
   settings, numeric visibility operators, the layering move (A5).
3. **rating-element-storage** — rating element, survey form storage and version pinning, projection
   on publish, migration of existing templates.
4. **designer-response-page** — designer entry, public response page, prefill, submission validation.
5. **answers-analytics** — answers in response detail / export, per-question distribution analytics.

## Boundaries

- Do not merge the survey into the ticket-closed email; do not change survey triggers or who
  receives surveys.
- No save-on-click, no editable responses, no tenant-branding row on the response page.
- Do not restyle other email templates and do not change the shared layout.
- Repo changes only. Migrations run on deploy; nothing here is a production action. Tenants with an
  applied email palette keep their rewritten copy, which still renders, until branding is re-applied
  — at which point the superseded-stock rule rebuilds it.

## As built — decisions taken during implementation

These are the places where the shipped code is more specific than the plan above, or where the
plan's wording had to be resolved one way or the other. Nothing here reopens a confirmed decision.

- **The accent colour now lands (review finding).** `settings.appearance.accent` was offered by the
  service-request host but honoured by nothing. The client portal's submit button wears it, with its
  label flipped to black or white by relative luminance; a form with no accent still emits no style
  at all, so A6 holds. The survey respond page honours it the same way.
- **Rating default labels are written in the author's language (review finding).** A rating
  element's labels are stored text, so `normalizeRatingConfig` takes an optional resolver and both
  writing paths in the designer (the palette's new element, the inspector's edits) pass one backed by
  `formBuilder.inspector.rating.defaultLabels.<scale>.<score>`, present in all nine shipped locales.
  The English table is only the fallback for a missing key.
- **Version 1 is written by a frozen builder.** `20261204130100_seed_survey_default_forms.cjs` builds
  the default form from its own literal rather than importing `buildDefaultSurveyFormSchema`: a
  migration must keep producing the same rows after the runtime builder moves on.
  `surveyDefaultFormMigration.test.ts` holds the two against each other so they cannot drift.
- **Both schema migrations are forward-only.** The repo's blue/green contract forbids a migration at
  or after `20261128120000_amp_workspace_import.cjs` from dropping a table, including in `down()`, so
  `create_survey_form_versions` throws from `down()` and the data migration's `down()` is a no-op.
- **The legacy card is the fallback, not dead code.** A template with no published form (one that
  predates the designer and has never been published) still answers its invitations through the
  original `SurveyResponsePage`, which keeps the B.8/D.3 comment-prompt fix meaningful.
  `SurveyPreviewPanel` is gone: the designer's own canvas is the real-renderer preview.
- **A public page's palette.** The survey builder host drops the file-upload entry, and
  `validateSurveyFormSchema` refuses both a file upload and a dynamic `optionSource` on save and on
  publish — the respond page has no session to serve either with.
- **A scale change starts the wording over.** `applySurveyTemplateSettingsToForm` (the path the old
  `updateSurveyTemplate` inputs take) drops the previous labels when the scale changes, because
  "Poor" from the 10-point map would otherwise read as the top of a 3-point scale. Within one scale
  the stored wording stands.
- **Answers in the export means the printed report.** `ExportOptions`' CSV button has no handler
  anywhere in the product (`onExportCsv` is optional and nothing passes it), so the answers landed in
  `SurveyPrintReport`, which is what the dashboard and analytics pages actually print.
- **Distributions are counted in JS over a bounded sample.** `collectSurveyQuestionDistributions` is
  a pure function over (schema, answers) pairs and the service reads the most recent 2 000 matching
  responses for it: the answer keys are the author's and the option lists live in the versions, so a
  jsonb query would have to join a schema to its own answers for no gain in a dashboard panel.
- **A second score is never offered (review finding).** The schema half of B2 was right and the UI
  half was not: the survey palette still carried a `rating` entry and the inspector's duplicate
  button was ungated, while `surveyElementConstraints` reported `canDelete: false` for *every* rating
  element. An author who clicked "Rating" therefore got a block they could not delete and a document
  every autosave refused with a generic "Failed to save the form." The palette entry is now gated on
  the form's contents (`paletteEntryAvailable`), duplication is gated per element
  (`canDuplicate`), only the first rating element is undeletable, and a refused save shows the
  action's own message.
- **The create path decides the stored language (review finding).** With the settings form trimmed
  to name/default/enabled, nothing sent the prompts any more and zod's English defaults stood, so a
  German MSP's clients would have read an English question and "Very Poor / Poor / Average" under the
  email's tiles — labels that this change made *visible* rather than `title` text. `createSurveyTemplate`
  now resolves the prompts and the score labels through `getServerTranslation` before parsing (B11).
- **The publish pre-flight speaks the author's language, in survey words (review finding).** The
  action translated nothing and the designer's generic headline told a survey author to "Fix what the
  definition page reports" — service-request wording on a screen with no definition page. The action
  localizes its list; the host supplies the headline (B11).
- **A conditional comment block could never be submitted (review finding).** The submit path folded
  the bound comment in from its own input whenever the page had not sent one, so a form whose comment
  block carried a visibility condition ("tell us more" only for a low score — the plan's own example)
  refused every submission where the condition was false: the injected empty answer belonged to a
  hidden element, which is a refusal. The fold now asks the schema first
  (`visibleFieldKeysForAnswers`), and a comment that arrived for a hidden block is still refused, so
  a page that disagrees with the published schema is not quietly trimmed. The rules moved into
  `resolveSubmittedSurveyAnswers` (pure) so they are unit-tested rather than only exercised through a
  DB-backed send.
- **Our own English score wording is ours to replace (review finding).** Labels are stored text, and
  for every tenant that never worded its scores that text was English: `seed_default_survey_template`
  wrote "Very Poor … Excellent" into every tenant in 2025 and the form migration carried the same
  table over for any score left blank. The change made those labels *visible* (under the email's
  tiles and on the respond page), so a German tenant's localized email read "Very Poor / Average".
  A label that still matches our shipped table for its score (`isStockRatingLabel`) is therefore
  treated as ours: `normalizeRatingConfig` lets a resolver replace it, and the two client-facing
  readers pass one — the email per *template-row language* (so a tenant with an English-only copy
  still gets English), the respond page per page language. Anything the author typed is untouched,
  and with no resolver nothing changes, which is what keeps the migration's frozen literal and
  `buildDefaultSurveyFormSchema` equal. `LanguageAwareTemplateProcessor.deriveData` may now be async,
  because the labels have to be read out of the locale files for the row's language.
- **Localization is not the caller's read (review finding).** `getServerTranslation` resolves which
  language to answer in by reading `user_preferences`, then `clients.properties.defaultLocale`, then
  `tenant_settings`, and can only return a `t`. The read-coverage analyzer charged every action that
  words a message with a `clients` read it never makes — three of this card's actions among them, and
  the contract forbids pinning a new one. `packages/ui/src/lib/i18n/serverOnly.ts` joins
  `OPAQUE_FILES`, which is what `OPAQUE_PATH` already does for auth and db infrastructure; the 13
  read-coverage and 4 permission-coverage pins whose stated reason was exactly that chain ("reads
  clients (client) via getServerTranslation / contactText / pageStrings / genericFailure") are
  deleted, which makes the contract stricter for them, not looser.
- **The designer's element ids still read `service-request-*`.** They are automation handles that the
  existing service-request suites and e2e selectors address by name, so renaming ~60 of them inside
  the shared builder is a change of its own rather than part of this card. Noted as debt: nothing a
  user sees, and the shared builder is one component with one id vocabulary.
- **The designer route declares the designer's namespace (review finding).** The survey builder host
  reads its copy from `msp/service-requests` — one designer, one id and copy vocabulary — but
  `ROUTE_NAMESPACES` only named `msp/surveys` for `/msp/surveys`. `I18nProvider` awaits exactly the
  namespaces that map answers and `preloadLocaleResources` embeds the same set, so the pack was not in
  memory at first paint: 82 of the designer's 117 `t()` calls carry no `defaultValue`, and inside that
  window `ratingDefaultLabelFrom` resolved to nothing, so a rating block added in those first moments
  stored *English* score labels — exactly the defect the author-language work above exists to prevent.
  A `/msp/surveys/settings` entry carrying `msp/service-requests` closes it (longest-prefix match
  covers `/msp/surveys/settings/<id>/form`), the host now names the namespace through the exported
  `DESIGNER_I18N_NAMESPACE` instead of a second literal, and `ratingDefaultLabels.test.ts` asserts
  that every route which mounts the builder preloads it.
- **The designer's permission is asked before it is offered (review finding).** The new form actions
  require `settings` read/update, which is narrower than the module around them: the rest of surveys —
  `createSurveyTemplate`, `updateSurveyTemplate`, the nav entry, the settings screen — reaches tenant
  rows with no check at all, each a pinned pre-S20 gap, and `settings` is granted to the MSP Admin role
  only. Dropping the check to match was tried and refused by the S20 contract, which will not let the
  pinned list grow, so the check stays: a survey form is a settings surface and asks what every other
  settings screen asks. What was wrong was the offer — "Design form" was rendered unconditionally on a
  screen that no longer edits the question anywhere else, so a non-Admin met a refusal from a button
  they had been invited to press. `canDesignSurveyFormAction` (a question about the caller; it reads no
  tenant data) now answers first: the link appears only for a user who can use it, a user who cannot is
  told who can, and while the answer is in flight the control is disabled rather than misleading. A
  probe that cannot answer shows the link, so a transport failure never hides a capability. Closing the
  module-wide gap — so that configuring a survey is one authority end to end — is a deliberate
  authorization change and belongs to its own card.
- **A sync export took the whole app down (review finding).** `describeSurveyFormIssue` was exported
  from `surveyFormActions.ts`, a `'use server'` module. Next compiles one Server Actions manifest for
  the app and requires every export of such a module to be async, so the manifest failed to build and
  the overlay — "Server Actions must be async functions" — replaced every MSP route the moment it
  recompiled, not just the designer. The function has one caller in its own file and nothing outside
  imports it, so it is simply no longer exported; the repo's own convention for a sync helper shared
  by actions is a sibling module carrying no directive, which is what the comment now records.
  `serverActionExports.contract.test.ts` reads every `'use server'` module under
  `packages/surveys/src/actions` (seven today) and fails on any value export that is not an async
  function or a wrapped one, so the whole-app failure mode cannot come back through this package.
  Verified against the running card app: `/msp/surveys/settings`, `/msp/surveys` and `/msp/dashboard`
  all return 200 with no overlay.
- **A two-layout email previews the layout its sample row describes (review finding).** The new stock
  body switches the rating row on `{{#if rating_compact}}`, and the template editor's preview showed
  every `{{#if}}` branch while "Send test email" showed every branch it had sample data for. The
  registry documents `rating_compact` as `false`, so both surfaces always rendered the *compact
  ten-point* row — with the legend "1 = Terrible · 5 = Perfect" — against five-point sample data, on
  the very screen this card set out to make reachable. A preview substitutes strings and cannot tell
  `"false"` from any other word, but the registry types the variable, so
  `previewConditionPredicate(templateName, sampleData?)` takes the else branch for a documented
  boolean the sample row sets to false and otherwise keeps each surface's existing habit (the editor
  shows every optional block; a test send only the blocks it can fill). Booleans only: a text
  variable with an empty example still shows its block so the author can see the markup. Of the stock
  templates, only the survey pair branches on such a flag today (`comment.isInternal` and
  `recipient.isInternal` are documented `false` but no stock body branches on them). Real sends were
  always correct — `surveyService` sets the flag from the pinned scale.
- **The respond page speaks the contact's language, not the device's (review finding).** The page is
  addressed by a token, so its reader is the person the invitation was sent to — the same reasoning
  the public quote link already follows. It was half-translated: the server-rendered half resolved
  off the visitor's cookie/Accept-Language (the title, the "Survey unavailable" card, and — new in
  this card — the stock score labels the page re-words), while the client half had no `I18nProvider`
  at all, so `useTranslation('msp/surveys')` returned each call's English `defaultValue`. A French
  contact could meet "Très bien" inside *"You picked 😀 Très bien. It is not sent yet: press Submit
  feedback to send it."* with all nine translations sitting unused. One rule now answers "what
  language is this invitation in": `resolveSurveyRecipientLocale` (the client-portal chain off the
  invitation's own client), used by `surveyService` when it sends the email and returned on the
  invitation view as `recipientLocale`. The page mounts `I18nProvider` on both branches with the
  `msp/surveys` and `common` bundles read off disk, and `registerSurveyRespondRouteLocale()` — beside
  the quote one in the root layout — points `getServerLocale()` at that same language for the whole
  route, which is what also brings `<html lang>`, the title and `submitSurveyResponse`'s refusals
  into line (a server action posts to the route it was called from, so `x-pathname` still matches).
  One token resolve per request: the page, its `generateMetadata` and the layout's resolver share a
  React `cache()`, so `opened_at` is still stamped once. A refused token has no reader, so that card
  keeps the request's own language — there is nobody else's to speak.
- **A refusal the author can read (review finding).** The form actions threw `permissionError(...)`,
  the only `throw` of one in the repo. `withAuth` does not catch it and Next does not serialize a
  thrown non-`Error` object, so someone who opened the designer without `settings` — from a bookmark,
  a shared link, or because the `canDesignSurveyFormAction` probe failed open — saw "Could not open
  this form" plus a generic transport message, never the sentence meant for them and never in their
  language. The refusal is returned now, keyed `msp/surveys:errors.form.permission` so the boundary
  localizes it; the publish pre-flight, which has no error channel, reports the same sentence through
  its own translator.
- **Statuses follow the boards the trigger names (operator feedback).** The survey trigger's Status
  list offered every ticket status in the tenant, so half a dozen identical "Closed" entries read
  alike and a status from a board the trigger ignores could be chosen for a condition that can never
  match. The list is scoped to the selected boards (a status with no board of its own still applies
  anywhere, so it stays), each option carries its board name while more than one board is in play,
  and the chosen chips read "<status> · <board>" because the chips are the saved condition. Removing
  a board takes its statuses with it — but only on an edit made here: board and status conditions are
  independent in storage, so opening a saved trigger whose status sits outside its boards must not
  quietly rewrite it.
- **The scoped-status note is themed (review finding).** That note shipped as a hardcoded
  `text-gray-500`, which took `TriggerForm.tsx` from the 8 raw palette classes its baseline allows to
  9 and reddened `themeContract.test.ts` layer 8. A fixed grey ignores the tenant's theme pair and
  ignores high contrast, where every surface is meant to collapse to black and white — the five older
  hint lines in the same dialog are the same mistake, baselined because they predate the ratchet, and
  the ratchet exists so new text does not join them. The note names the token instead:
  `text-[rgb(var(--color-text-500))]`, the muted-text rung every pair restates. The baseline stays at
  8.
- **A rating row previews as its scale (browser finding).** With the compact branch no longer taken
  against five-point sample data, the editor's preview — and "Send test email" — drew the roomy row
  with a *single* tile: "😞 Very Poor" stretched across the body, on both survey templates. The stored
  markup was right; the sample row was not. `expandEachBlocksForPreview` deliberately expands an
  `{{#each}}` once, because one row says everything a ticket's asset or time table has to say, and the
  registry documented `rating_options` as one illustrative entry to match. But a rating row *is* its
  scale: five tiles are not five repetitions of one tile, they are the thing being previewed, and an
  MSP admin opening the survey email to see what their clients get was shown an email no client ever
  receives. The registry example now spells out the whole default five-point scale (😞 Very Poor …
  😀 Excellent, each with its own `?rating=N` link, matching `DEFAULT_RATING_LABELS[5]` and
  `RATING_EMOJI_BY_SCALE[5]`), `rating_low_label` / `rating_high_label` are that scale's ends rather
  than the ten-point wording they had, and the expander draws one pass per row whenever an example
  parses as a JSON array of several objects — `{{#unless @first}}` separators included, so a row after
  the first keeps its comma. Every other array example is a single JS-literal entry, so every other
  preview is byte-identical; a one-row JSON example also keeps the established path-qualifying pass,
  whose per-field `path[].field` examples are what the editor's variable list shows. Real sends were
  never affected — `surveyService` builds `rating_options` from the pinned version's scale.
