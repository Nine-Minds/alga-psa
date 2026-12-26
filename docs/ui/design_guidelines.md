# UI Design Guidelines

Density, typography, and composition rules for AlgaPSA product surfaces. The
canonical reference implementation is the ticket "Grid" (bento) layout —
`packages/tickets/src/components/ticket/bento/` — which established this
language; new panels, tiles, and cards should match it. Color/token rules live
in [theming.md](./theming.md); this document covers how type, spacing, and
structure use those tokens.

## Principles

1. **One surface, one density.** A card ("tile") is a compact, self-contained
   unit: `p-4` padding, small type, quiet meta text. Don't mix full-page
   density (`p-6`, `text-xl` headings) into tile contexts.
2. **Tokens only.** All colors via `rgb(var(--color-*))` or semantic Tailwind
   tokens (see theming.md). No raw hex, no `text-gray-*` in new code.
3. **Truncate, never overflow.** Every flex row that carries text needs
   `min-w-0` + `truncate` on the text and `flex-shrink-0` on badges/meta.
   Horizontal scrolling inside a card is a defect.
4. **Fail visible.** Loading = pulse skeleton; error = red boxed message;
   empty = quiet sentence with an action. Never a blank card.

## Typography scale

| Role | Classes | Example |
|---|---|---|
| Page/hero title | `text-lg font-bold text-[rgb(var(--color-text-900))]` | Ticket title in the hero band |
| Tile/card title | `text-sm font-semibold text-[rgb(var(--color-text-800))] truncate` + leading `h-4 w-4` icon in `text-[rgb(var(--color-primary-500))]` | "Documents", "Next visit" |
| Eyebrow / section label | `text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]` | "Tracked intervals" |
| Row subject | `text-sm font-medium text-[rgb(var(--color-text-800))] truncate` | Schedule entry title |
| Row body | `text-sm text-[rgb(var(--color-text-700))] truncate` | Document name, interaction title |
| Meta / secondary | `text-xs text-[rgb(var(--color-text-500))]` (or `-400` for the quietest tier, right-aligned via `ml-auto flex-shrink-0`) | Dates, file sizes, "· done" |
| Empty state | `text-sm text-[rgb(var(--color-text-400))]` | "Nothing scheduled" |
| Inline action / link | `text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline`, optional `h-3 w-3` icon | "View all 7", "+ Schedule a visit" |
| Chip / pill | `text-[10px] font-semibold rounded-full bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-500))] px-2 py-0.5` | Board name chip, timeline event kind |
| Micro badge | `text-[9px] font-semibold tracking-wide` in a bordered `rounded` box (`border-border-200`, `bg-border-50`) | "PDF" / "DOC" extension badges |
| Timer / duration numerals | `font-mono text-xl text-[rgb(var(--color-text-900))]` on a `rounded-md bg-[rgb(var(--color-border-100))] px-3 py-2` field | `00:02:48` session timer |

Notes:
- Two meta tiers exist on purpose: `text-500` for labels the user reads,
  `text-400` for glance-only metadata and empty states.
- All-caps only at the eyebrow size (`text-[10px]` + `tracking-wider`/`wide`).
  Never uppercase `text-sm` or larger.
- Monospace is reserved for time/duration/ID numerals, so they align and don't
  jiggle while ticking. Use the mono field style above rather than ad-hoc
  `<code>` styling.

## Composition patterns

**Tile surface** (see `BentoTile.tsx`):
`rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-4 flex flex-col min-w-0`.
Header = icon + title + optional right-edge action slot (`ml-auto`), `mb-2`.

**Header action slot.** Exactly one compact control: a count chip, a
`h-6 w-6 p-0` ghost icon button (`＋`), or a "View all" text link. Full-size
buttons ("New Document", "Upload File") never live in a tile header — put the
rich management UI in a `Dialog` opened from the slot (see
`DocumentsTile.tsx`).

**Label/value rows** (see `BillingTile`):
```tsx
<div className="flex justify-between">
  <span className="text-[rgb(var(--color-text-500))]">Logged</span>
  <span className="font-medium text-[rgb(var(--color-text-800))]">2h 15m</span>
</div>
```
Stack with `space-y-1.5`, `text-sm` on the container.

**Item lists** (see `CallsEmailsTile`, `DocumentsTile`):
`ul.divide-y divide-[rgb(var(--color-border-100))]`, rows
`py-1.5 first:pt-0 last:pb-0 flex items-center gap-2`. Subject truncates;
meta hugs the right edge. Cap visible rows (~5) and add a "View all N" link
instead of scrolling.

**Date chip** (see `ScheduleRow`): `w-10` block, month in
`text-[10px] font-semibold uppercase tracking-wide text-primary-500`, day in
`text-base font-semibold text-primary-600` on a `bg-primary-50` rounded box
(dark: `bg-[rgb(var(--color-primary-400)/0.15)]`, day `text-primary-300`).

**Loading**: `animate-pulse bg-[rgb(var(--color-border-100))] h-16 rounded-md`.

**Error**: bordered box — `border-red-200 dark:border-red-800 bg-red-50
dark:bg-red-900/20 text-sm text-red-800 dark:text-red-300` — showing the
message, in place of the body.

**Density switching.** Components shared between full-page and tile contexts
read `useContentCardVariant()` (`'default' | 'bento'`) from
`ContentCardVariantProvider` rather than taking ad-hoc size props. When a
component can't reasonably compress (e.g. the documents manager), build a
compact tile representation and open the full component in a `Dialog`.

## Page chrome

Page chrome is the frame around a screen's content: the back control, the page
header, the save actions and the breadcrumbs. It looks and reads the same on
every screen.

**Back control.** An arrow-only button, the first item of the title row: before
the title, and before the avatar or icon when there is one. It never has a row of
its own. The arrow icon belongs to the control; callers never add one or type "←".

The full label, "Back to \<destination\>", is the button's accessible name and its
tooltip, on hover and on keyboard focus. It is never visible text on the page. Each
destination is one full string under `common:backTo.*`: "Back to tickets", "Back to
contracts". Never interpolate "Back to {{name}}": Polish and German decline the noun.

Use `BackNav` from `@alga-psa/ui/components/BackNav`. It is a 32 px square button in
the `soft` variant (tinted fill, neutral arrow) on every screen.

```tsx
<BackNav href="/msp/billing?tab=quotes" backTo="quotes" />
<BackNav id="board-editor-back" onBack={closeEditor} backTo="boards" />
<BackNav backTo="previous" />
```

Pass it to the `back` slot of `PageHeader`. A record page with its own header puts it
first in its title row, outside the part that wraps, so a long title wraps beside the
arrow and not under it:

```tsx
<div className="flex items-start gap-3">
  <BackNav href="/msp/billing?tab=client-contracts" backTo="contracts" />
  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
    <h1>{contract.contract_name}</h1>
    <Badge>{status}</Badge>
  </div>
</div>
```

A screen without a title, such as "not found", puts the arrow first in the row of its
message.

| Prop | Meaning |
|---|---|
| `backTo` | The destination, a key of `common:backTo`. The label names the destination page in lower case, except for names and acronyms: "Back to quote templates", "Back to SLA policies". |
| `href` | Goes to this address. Asks first when the screen has unsaved changes. |
| `onBack` | Runs a callback, for a panel that goes back without changing the page. The callback does its own unsaved-changes check. |
| `id`, `className` | A stable id, and spacing. The look is not configurable. |

Pass `href` or `onBack`, not both. A new destination needs a key in `BACK_TO_KEYS`
and a string in `common.json` of every locale.

`backTo="previous"` reads plain "Back". It is the one exception to "Back to
\<destination\>", for screens opened from several places: side drawers, license
purchase, platform notices, the equipment sheet. Without `href` or `onBack` it
goes one step back in the browser history.

**Page header.** Back control, then the title with an optional subtitle under it,
and the actions right-aligned in the same row with the primary action last. On a narrow screen the
actions drop under the title.

Use `PageHeader` from `@alga-psa/ui/components/PageHeader`. It renders the page's
only `<h1>`, in one size on every screen.

```tsx
<PageHeader
  className="mb-6"
  back={<BackNav href="/msp/assets/licenses" backTo="licenses" />}
  title={license.name}
  badges={<Badge variant="success">{t('status.active')}</Badge>}
  subtitle={license.client_name}
  actions={<Button id="license-edit" variant="outline">{t('actions.edit')}</Button>}
/>
```

| Prop | Meaning |
|---|---|
| `back` | The `BackNav` of the page, first in the title row. It stays beside the title when the actions wrap. |
| `title` | The text of the `<h1>`. No icon beside it. |
| `badges` | Status badges beside the title. They stay outside the `<h1>`, so they are not part of the page's name. |
| `subtitle` | One grey line under the title. Rendered inside a `<p>`, so pass text and inline elements only. |
| `actions` | Buttons and view controls, in reading order: destructive action, controls, secondary buttons, primary button. |
| `id`, `titleId`, `className` | Stable ids for the header and the `<h1>`, and spacing. The look is not configurable. |

`ListPageHeading` is a `PageHeader` with the spacing of the ticket list.

**Save actions.** "Save" when creating an entry, "Save changes" when editing one,
"Saving…" (the single ellipsis character) while pending. Cancel
sits to the left of the primary button.

Use `FormActions` from `@alga-psa/ui/components/FormActions`. It holds the Cancel
and primary buttons of a form, a dialog or a settings card, right-aligned, and
takes the labels from `common:actions.*`.

```tsx
<FormActions
  id="tax-rate-dialog"
  mode={taxRate ? 'edit' : 'create'}
  isSaving={isSaving}
  saveDisabled={!name.trim()}
  onCancel={onClose}
/>
```

| Prop | Meaning |
|---|---|
| `mode` | `create` reads "Save", `edit` reads "Save changes". |
| `id` | Gives the buttons the ids `${id}-cancel` and `${id}-save`. `cancelId` and `saveId` keep an id that tests or automation already use. |
| `isSaving` | The primary button reads "Saving…" and both buttons are disabled. |
| `saveDisabled` | Any other reason the entry cannot be saved yet. |
| `onCancel` | Without it the row holds only the primary button. |
| `onSave` | Runs a callback. Without it the primary button submits the surrounding form, or the one whose id is in `form`. |
| `children` | Extra buttons, placed before Cancel: "Delete", "Save as draft". |
| `size`, `className` | `sm` for compact panels, and spacing. The look is not configurable. |

- **In-place editors say "Save".** A field, comment or table row that turns into an
  input where it stands keeps the short label, even though it edits an existing
  value. It is the one exception to "Save changes". Such editors may keep their own
  small buttons, with `common:actions.save`. The order does not change: Cancel sits
  left of Save.
- **Buttons that name the action keep their text:** "Create ticket", "Add charge",
  "Save as draft". Use one when a plain "Save" would not say what happens. Their
  pending text is still `common:actions.saving`.
- **A row `FormActions` cannot hold** (icons, a "\*" for unsaved changes, more than one
  primary action) keeps its own buttons and uses `common:actions.*` for the labels.

**Breadcrumbs.** The last crumb is the page you are on, as bold text. On a record
page it is the record: Home > Tickets > All tickets > **#TIC001047**. Every crumb
before it is a link, with two exceptions that stay plain text:

- A crumb never links to the page a later crumb names, or to the open page. "Tickets"
  and "All tickets" open the same list, so only "All tickets" is a link (changed on
  2026-12-22, after the operator's review).
- A crumb never links to a page the install does not have (License on hosted AlgaPSA).

A nav group with no page of its own links to its first page that the user's product
and edition include.

The top bar builds the trail from the menu and the page's full address, `?tab=` included.
Every billing, inventory, extensions and settings page starts with its area: Home >
Settings > **Users**, Home > Billing > **Invoicing**. A section title in the sidebar
("QUOTES") has no page and is not a crumb. A new menu entry needs no breadcrumb code:
`Header.breadcrumb.test.ts` walks every entry and fails when one has no full trail. A page
that no menu entry names shows its own heading.

A page adds only its own name:

- **A page with `PageHeader` needs no change.** A text title is handed to the top bar.
  It is used only below the pages the menu names, so a list page does not repeat itself.
- **Pass `crumb` to `PageHeader`** when the title is not plain text, when it is a
  sentence ("Activity feed for …"), or when the record opens on its list's URL
  (`?article=…`).
- **A record page with its own header** calls `useRecordCrumb(label)`
  (`@alga-psa/ui/components/RecordCrumb`).
- **A record that opens on another list's address** also names its own list, as a menu
  link: `useRecordCrumb(label, { under })`, or `crumbUnder` on `PageHeader`. A quote
  template opens on the Quotes address and passes the Quote Templates link.
- **A billing or settings page with tabs** calls `useTabCrumb(label)` with the open tab's
  label: Home > Settings > Security > **Sessions**. Do this only for a tab kept in the
  address, so that a reload or a shared link opens the same tab. The first tab is named
  too. A page that returns early while it loads renders `<TabCrumb label={…} />` instead.

Use the record's number or short name, and pass nothing while it loads. A new, unsaved
record is named by what it is, in sentence case: "New quote". An open record is always
the last crumb, so its tabs are not named. The name follows the record and clears when
the page is left. Inside a `Drawer` or `Dialog` none of these do anything, so a quick
view never changes the trail of the page under it.

Render a trail with `Breadcrumbs` (`@alga-psa/ui/components/Breadcrumbs`). Its `items`
list the crumbs in order, and `iconOnly` shows a crumb's `icon` alone with its label
kept for screen readers. The trail fits the width of its parent and stays on one line.
As it narrows, the group goes first, then the list name is cut, and at the narrowest
only the last crumb is left. The full text of a cut crumb shows on hover.

### How the rules are enforced

The ratchets run in the required check "Run ext-v2 guard and ESLint". Each holds
today's count as a ceiling that may fall but never rise. The same check runs the
ratchets' own tests.

| Check | Counts | Use instead | Baseline |
|---|---|---|---|
| `custom-rules/ui-back-nav` | A button or link holding an `ArrowLeft` icon, a typed "←", a `common:backTo.*` label, or a `ChevronLeft` whose text or id says "back"; any `<BackButton>` | `BackNav` | per file, `eslint-plugin-custom-rules/ui-chrome-baseline.json` |
| `custom-rules/ui-page-heading` | `<h1>` | `PageHeader` | same file |
| `custom-rules/ui-raw-button` | `<button>` | `Button` | same file |
| `custom-rules/ui-list-filter` | In a file that renders a `DataTable`: a search field, or a button that clears or resets the search or filters | [`ListToolbar`](#list-filters) components | same file |
| `tools/i18n/check-chrome-labels.cjs` | English values outside `common.json` that read "Save", "Save changes", "Saving…" or "Cancel", start with the word "Back", or contain "←" (any letter case) | `common:actions.*` | per namespace, `tools/i18n/chrome-labels-baseline.json` |
| `tools/i18n/sentence-case.cjs --check` | Title case in supported languages except German, and code fallbacks that differ from their English labels | See [Capitalisation](#capitalisation) | zero findings in every namespace |
| `tools/i18n/find-untranslated-ui.cjs --fail-on-high` | English page text or a label written in a component instead of a translation key; runs in "Validate translations" | A key in `server/public/locales/en`, or an `i18n-literal` comment with the reason | none |

For checks with a baseline, unlisted files and namespaces have a ceiling of zero. The lint
rules skip `packages/ui`, `packages/ui-kit`, tests and stories.

- **You removed one.** If a check asks for a lower ceiling, run
  `npm run lint:ui-chrome:baseline` or
  `node tools/i18n/check-chrome-labels.cjs --write-baseline` and commit the result.
- **You moved or renamed a listed file.** Run
  `npm run lint:ui-chrome:baseline -- --allow-raise` in the same change.
- **You have a justified exception**, such as a sign-in page that needs its own
  title. Raise that file's ceiling with the same command and say why in the pull
  request, where the reviewer sees it. Comments that switch these rules off are
  rejected by `npm run lint:ui-chrome:check`.

## List filters

Search and filters look and behave the same above every list. The ticket list is the
model. The parts come from `@alga-psa/ui/components/ListToolbar`.

**Search** is the first field, on the left of the toolbar. It applies itself as you type.

**One or two filters** stay in the row, next to search. **More than two** go behind a
Filters button that shows how many are active and opens a panel under the row. Search is
not one of the filters, in this rule or in that number.

**Reset** clears the search and every filter. It shows only while one of them is active,
and keeps its place while hidden, so the toolbar does not jump.

**Chips.** A list with a filter panel shows one chip per active filter above the table,
each with its own clear, because a closed panel hides what is set. The search text gets no
chip. A list without a panel has no chips.

**Filters survive opening a record.** Keep them in the page address, not in user
preferences: coming back shows the same list, and a copied link opens it for someone else.
If the record has a `BackNav`, pass it the filtered address, as `QualifiedTicketList` does
with `returnTo`. A list inside a dialog or a drawer starts clean each time and leaves the
address alone.

A list with two filters, shortened from `QualifiedTicketList`:

```tsx
const { draft, setDraft, flush } = useDebouncedSearchField(
  filters.searchQuery,
  searchQuery => apply({ searchQuery }),
);

<ListToolbarSurface density={LIST_FILTER_DENSITY_PRESETS[0]}>
  <ListToolbarRow>
    <ListToolbarSearchInput
      id="customer-tickets-search"
      aria-label={t('coManaged.queue.search')}
      value={draft}
      onChange={event => setDraft(event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter') flush(); }}
    />
    <CustomSelect id="customer-tickets-workspace" {...workspaceFilter} />
    <CustomSelect id="customer-tickets-state" {...stateFilter} />
    <ListToolbarResetButton
      id="customer-tickets-reset"
      active={isFiltered}
      label={t('coManaged.queue.reset')}
      onClick={reset}
    />
  </ListToolbarRow>
</ListToolbarSurface>
```

| Component | Use |
|---|---|
| `ListToolbarSurface`, `ListToolbarRow` | The band above the table and its first row. |
| `ListToolbarSearchInput` | The search field. `useDebouncedSearchField` holds its text, applies it after a pause and follows the address when it changes. |
| `ListToolbarFiltersToggle` | The Filters button. `activeCount` is the number on it. |
| `ListFilterPanel`, `ListFilterRow` | The panel the button opens, and a row of filters in it. |
| `ListFilterChips` | The chips, between the row and the panel. |
| `ListToolbarResetButton` | Reset. Pass `active`; do not render it conditionally. |
| `ListToolbarEnd` | View controls, on the right of the row. |

The lint rule `ui-list-filter` counts hand-made search fields and clear buttons in files
that render a `DataTable`. It cannot see a dropdown that filters, or a filter bar in
another file than its table, so check those in review. The
[enforcement table](#how-the-rules-are-enforced) covers ceilings and exceptions, and the
[tracking document](../plans/2026-12-19-page-chrome-consolidation.md#list-filters) lists
the screens still to migrate.

## Capitalisation

Use sentence case throughout the UI. In English, capitalise the first word and use
lower case for the rest, as in "Create ticket", "Print page" and "Save changes".
Do not put `capitalize` on labels because it brings title case back and the
sentence-case check cannot see it.

The rule covers buttons, menu items, links, tabs, page and dialog titles, browser
tab titles, column headers, field labels, badges, built-in statuses and empty states. The
names of the app's own areas follow it too, as a page title, a tab or a menu entry:
"Service requests", "User activities", "Time entry".

These keep their capitals:

| What | Example |
|---|---|
| Product, company and plan names | "Connect Microsoft Teams", "Sync with QuickBooks", "Upgrade to Pro" |
| Acronyms | "SLA policy", "Import CSV", "API keys" |
| Keyboard keys | "Type a tag and press Enter" |
| Other proper nouns: weekdays, months, languages, Kanban, Markdown, ITIL | "Every second Monday", "Kanban board" |
| Names a tenant typed in: boards, statuses, categories, locations | A board named "Service Desk" stays "Service Desk" |
| A screen, button or status that a sentence mentions by name: its first word only | "Go to Settings → Time entry", "press Save", "back to Changes requested" |

A new sentence, a separator (`→`, `·`, `—`, ` - `, `+`) and an opening quote start
again with a capital: `Create + View ticket`, `Click "Add status" to start`.

Follow each language’s spelling rules. Keep product names, acronyms, keys and
tenant-entered names intact in every language. For example, use "Guardar cambios"
in Spanish. Use lower case for months, weekdays and language names within labels
in Spanish, French, Italian, Portuguese, Swedish and Polish. Dutch uses lower case
for months and weekdays but capitalises language names, as in "Systeemstandaard
(Engels)". Afrikaans and German capitalise all three. In Afrikaans the first
word after an initial ’n takes a capital. German also capitalises nouns and
nominalised verbs, as in "Neues Ticket" and "Ohne Speichern verlassen". Other
verbs take lower case within the label, as in "Änderungen speichern".

`tools/i18n/sentence-case.cjs --check` checks each language except German, which
needs human review. A single finding fails the check. There is no sentence-case
baseline. Record names and key-specific exceptions in
`tools/i18n/sentence-case-names.json`. Use “AI Assistant” for the feature and
“AI assistant” for a description such as “Your favorite AI assistant”.
The printed labels in `documents` follow the customer document templates.

A fallback in code is a character-for-character copy of the English label in `server/public/locales/en`.
`tools/i18n/sentence-case.cjs --check` enforces this rule, and
`--write-defaults` copies labels into code without changing locale files.

```sh
node tools/i18n/sentence-case.cjs --write-defaults msp/settings  # copy current English labels
node tools/i18n/sentence-case.cjs --report es msp/settings  # Spanish preview
node tools/i18n/sentence-case.cjs --write msp/settings    # change it, then read the review list
npm run generate:pseudo-locales
node tools/i18n/sentence-case.cjs --check
```

## Voice and microcopy

- Sentence case everywhere: "Customer feedback", "Team and watchers",
  "Time logged". See [Capitalisation](#capitalisation).
- Empty states are short human sentences with a next step: "Nothing scheduled"
  + "Schedule a visit"; "No documents yet" + "Add a document"; "Nothing yet.
  The ticket was opened {date}."
- Prefer product terms over cleverness: "Documents" not "Files",
  "Waiting on us" / "Waiting on client" for response state.
- Separate inline facts with a middle dot (`·`): `1.2 MB`, `Jul 4 · done`,
  `2h · 1h 30m billable`.

## Checklist for a new tile/panel

- [ ] Uses `BentoTile` (or matches its surface exactly) with `p-4`, `min-w-0`
- [ ] Title `text-sm font-semibold`, `h-4 w-4` primary icon
- [ ] Body type from the scale above — nothing larger than `text-sm` except
      hero numerals/timers
- [ ] Meta right-aligned, `text-xs`, `flex-shrink-0`
- [ ] Truncation-safe at 280–320px tile width (right-rail span)
- [ ] Loading skeleton, visible error state, empty state with action
- [ ] One compact header action max; heavy flows go to a Dialog
- [ ] Both themes verified (see theming.md)
