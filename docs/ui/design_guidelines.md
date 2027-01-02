# UI Design Guidelines

Density, typography, and composition rules for AlgaPSA product surfaces. The
canonical reference implementation is the ticket "Grid" (bento) layout —
`packages/tickets/src/components/ticket/bento/` — which established this
language; new panels, tiles, and cards should match it. Color/token rules live
in [theming.md](./theming.md); this document covers how type, spacing, and
structure use those tokens.

## Principles

1. **One surface, one density.** A card ("tile") is a compact, self-contained
   unit: `p-tile` padding, small type, quiet meta text. Don't mix full-page
   density (`p-card`, `text-xl` headings) into tile contexts. Sizes and gaps come
   from the named steps in [Sizes and spacing](#sizes-and-spacing).
2. **Tokens only.** All colors via `rgb(var(--color-*))` or semantic Tailwind
   tokens (see theming.md). No raw hex, no `text-gray-*` in new code.
3. **Truncate, never overflow.** Every flex row that carries text needs
   `min-w-0` + `truncate` on the text and `flex-shrink-0` on badges/meta.
   Horizontal scrolling inside a card is a defect.
   A row with long metadata wraps (`flex-wrap`, `basis-32` on the text), so that in a
   narrow tile the metadata takes a second line instead of the room of the text.
4. **Fail visible.** Loading = pulse skeleton; error = red boxed message;
   empty = quiet sentence with an action. Never a blank card.

## Sizes and spacing

Control heights, button padding and the gaps between things are named steps. The
values are CSS variables in `server/src/app/globals.css`, the names are listed in
`packages/ui/src/lib/uiSizes.ts`, and Tailwind and the class merger both read that
list. A live sample is at `/msp/test/ui-kit`, "Sizes and spacing".

**One set.** The MSP app, the client portal and the public pages (sign-in, quote, payment,
survey and share links) read the same values. No page, dialog or app picks other sizes.
Only a touch screen (`pointer: coarse`) gets larger controls. Extension iframes have their
own styles.

**Control sizes** in px:

| Size | Classes | Pointer | Touch |
|---|---|---|---|
| Default: buttons, fields, selects, pickers | `h-control` | 34 | 40 |
| `sm` | `h-control-sm` | 34 | 40 |
| `xs` | `h-control-xs` | 24 | 32 |
| `lg` | `h-control-lg` | 40 | 44 |
| Button side padding | `px-control-x` | 12 | 12 |

**A screen picks a name, never a number.** Use the control's own prop. Don't set `h-*`,
`min-h-*`, `p-*` or `text-*` on a shared control to change its size: lint reports it in every
file. If no name fits, change the shared control or add a step. A field or a read-only value
drawn by hand beside shared controls takes `h-control` and no vertical padding. A loading
placeholder of a control takes the same step as the control.

**Shapes of the shared controls:**

| Control | Write | For |
|---|---|---|
| `Button` with an icon alone | `size="icon"`, 34 square | A row of controls |
| | `size="icon-xs"`, 24 square | A table row, a card or tile heading |
| | `size="icon-bare"`, 16 | Inside a chip or a line of text |
| `Button` in a sentence | `size="inline"` | No height or padding, text size of the sentence |
| `Button` that is a whole row | `size="row"` | A list to choose from: full width, text at the left |
| `Input` | `leadingAdornment`, `trailingAdornment` | An icon, a unit, a "show password" button, a spinner. The field keeps room for it |
| `TextArea` | `minLines="few"` or `"many"` | 4 or 6 lines, 96 or 144 |
| `CardContent` | `flush` | A table or a map from edge to edge |
| `Card` without parts | `p-card`, `p-tile` or `p-empty` | The only classes a card takes for its padding |
| `Dialog` | `tall` | 85% of the window height, for content that scrolls inside |
| `Checkbox` | `help` | A sentence under the label, read out with it |

`CardContent` has its own padding at the top when no `CardHeader` stands above it. `Button` sets
the gap between its icon and its text, so the icon has no margin. A chip is a `Badge`.
A `Badge` without a `variant` has a gray border. One that brings its own fill takes `border-transparent`
outside the condition that picks the fill, so every state looks the same. Text without a fill is not a chip.
The spinner of a busy button is `<Spinner size="button" />`, so the button keeps its height. On a
filled button (the default, `secondary`, `accent` and `destructive`) it also takes
`variant="inverted"`: the normal ring has the colour of the button and does not show.

**No label is cut.** A button's height is a minimum: a label that wraps makes it taller.
A row of tabs (`CustomTabs`) goes to a second line in a narrow window. The options of a
`ViewSwitcher` stand all under each other when their row does not fit.
Let a row of buttons wrap (`flex-wrap`), so that a narrow window or a longer language
moves a button to the next line before its label breaks.

### Building a new page

Each part of a page has one shared component that brings its sizes and distances. Put them together
in this order and the page needs almost no class of its own.

| Part | Use | It gives |
|---|---|---|
| Page edge | Nothing in the page: the shell, or `SectionPageEdge` in the area's `layout.tsx`. A page that stands alone: `PublicPage` | `page-edge`, `page-top` |
| Heading row | `PageHeader` with `title`, `subtitle`, `badges`, `actions`; `RecordHeading` on a record | `page-head` under it |
| Toolbar | `ListFilterToolbar` above a list; `SettingsRow` in a settings group; elsewhere `flex flex-wrap items-center gap-toolbar` | Controls 8 apart on one line |
| Settings | `SettingsSections` with a `SettingsSection` per subject | `block` between groups, `field` between fields |
| List | `ListPage` with a `DataTable`, or `CardColumns` for cards | The bottom edge, the card, the pagination |
| Record | `RecordPage` with a `BentoBoard` | The two columns, `block` between tiles |
| Form in an overlay | `Dialog` or `Drawer` with `FormActions` in its `footer` | The frame and the row of buttons |
| Anything else | `Card` with `CardHeader` and `CardContent`, in a `space-y-block` | `p-card`, `card-head` |

A `page.tsx` or `layout.tsx` sets no padding and no `container` on its outermost box. Lint reports it.
The distances that remain are between the things you put inside a card:

```tsx
<CardContent className="space-y-field">   {/* field to field */}
  <FormField label={t('name')}>…</FormField>
  <div className="flex flex-wrap gap-toolbar">   {/* control to control */}
    <Button id="contract-add">{t('add')}</Button>
    <Button id="contract-import" variant="outline">{t('import')}</Button>
  </div>
</CardContent>
```

Name the relation first ("these two are fields of one form"), then take its step from
[Spacing rules](#spacing-rules). Don't look for the step that is nearest to a number you have in mind.
The assembled sample is at `/msp/test/ui-kit`, "Building a new page".

### Spacing rules

The closer two things belong together, the closer they stand. Nothing is scaled by a
factor: find the relation in this table and use its step.

| Relation | Step | Distance |
|---|---|---|
| Page content to the edge of the window | `page-edge` | 12 |
| Top bar to the first row | `page-top` | 8 |
| First row (title, actions) to what it heads | `page-head` | 8 |
| Any other row to what it heads, such as tabs to their content | `head` | 8 |
| Block to block: sections, cards, tiles, main column to side column | `block` | 12 |
| Group label to the card under it | `group-label` | 4 |
| Control to control in a toolbar, icon or chip to the text of its row | `toolbar` | 8 |
| Card padding, sides / top and bottom | `p-card` (`card-x`, `card-y`) | 16 / 12 |
| Card heading to the first field | `card-head` | 8 |
| Title to its description | `title` | 2 |
| Tile padding, sides / top and bottom | `p-tile` (`tile-x`, `tile-y`) | 16 / 12 |
| Tile heading to its content | `tile-head` | 6 |
| Text to a dividing line | `line` | 6 |
| Fact line to fact line | `fact` | 4 |
| Field to field | `field` | 12 |
| Label to its field | `label` | 4 |
| Field to its help text | `help` | 4 |
| Dialog, wizard and drawer padding, sides / top and bottom | `dialog-x`, `dialog-y` | 20 / 12 |
| List row, above and below its text | `list-row` | 8 |
| Comment author to the text | `comment-name` | 4 |
| Comment to comment | `comment` | 12 |
| Card to card in a board column, and small cards stacked as a list | `board-card` | 8 |
| Paragraph to paragraph in running text | `text` | 12 |
| A heading in running text to the paragraph above it | `text-head` | 16 |
| A level of a tree, a bullet list, a sub-field under its parent | `indent` | 20 |
| Padding of a small box inside a card or a field: a callout, a chosen item, a code sample; sides / top and bottom | `p-inset` (`inset-x`, `inset-y`) | 12 / 8 |
| Table cell, sides | `cell-x` | 12 |
| Room round an "empty" message, and round what stands alone in its place: loading, an outcome, a file drop area | `p-empty` | 24 |
| Top bar height | `min-h-topbar` | 55 |
| Side menu, one entry to the next: entry 36 and 4 between | `h-nav-item` | 40 |

The side menu values were set on 2026-12-24, the top bar and control heights on
2026-12-26, the overlay padding, the running text, `p-empty`, `indent`, `inset` and `cell-x` on
2026-12-31. The MSP app and the client portal
have the same top bar height, and the logo row is as tall as the bar beside it. The search
field and the collapsed menu follow the entry height.

**Page edge.** The shell gives it: `DefaultLayout`, `AlgaDeskMspShell` and
`CoManagedCustomerShell` around every page of the main menu, `ClientPortalLayout` in the
portal. The MSP shells give the sides and the top; a page there ends with `pb-page-edge`. A
page adds no other edge of its own. Pages that
replace the main menu with their own (settings, billing, inventory, extensions) bring the edge
themselves, with `px-page-edge pt-page-top pb-page-edge`. Settings pages get it from
`SettingsPageFrame`. In the other areas `SectionPageEdge` in the area's `layout.tsx` gives it once
for every page.

A screen that replaces the whole shell, such as the acceptance of a co-managed arrangement, stands on
`PublicPage`.

**Rows of controls.** Buttons beside each other, a picker with its button, and a switch or checkbox
with its label all take `toolbar`. `field` is for fields that each have a label of their own.

**Room for an icon, marker or button is not a step.** Do not place it absolutely and pad the text to
make room: no step is as wide as an icon, so the two meet. Put both in one flex row with `gap-toolbar`,
as `SearchPalette` and `AssetTimeline` do.

**The ground of an icon** has the same step on all four sides: `p-toolbar` (8), or `p-field` (12) when it
stands over a message. `p-inset` is for text; round an icon it makes an oval.

**Glyphs that read as one thing** stand `title` (2) apart: the stars of a rating, the dots of a day in
a calendar, the segments of one switch inside their track.

**Full height.** A view that scrolls inside itself (folder view, task list, layout designer) ends
where the page ends. Let it grow with flex, or measure the room with `useFitToAvailableHeight` from
`@alga-psa/ui/hooks/useFitToAvailableHeight`. Never subtract a guessed number from `100vh`. A
sticky column takes `100dvh` less the named measures above and below it.

**Side menus.** The MSP app and the client portal have the same side menu measures: entry
height and padding, the x an entry starts at, icon gap, section labels and dividers, logo
row, footer, collapse button and loading rows. Both take them from `sideMenu` in
`packages/ui/src/components/sideMenu.tsx`. Change a measure there, never in one menu.

A step is a normal Tailwind spacing name: `gap-block`, `space-y-field`, `mb-page-head`,
`px-page-edge`. `p-card`, `p-card-header`, `p-tile` and `p-inset` set a whole box and work with `p-`
only; one side takes `card-x`, `card-y`, `tile-x`, `tile-y`, `inset-x` or `inset-y`.

- Named classes come after the numbered ones in the stylesheet. In a component that
  joins its classes as text, `h-control` therefore beats a caller's `h-8`.
- `space-y-*` outranks a margin on a child. A child that needs another gap takes the
  important form, such as `!mt-line`.
- A line between two things needs the `line` step on both sides. Where the gap already
  separates them, leave the line out.

**Settings pages** use `SettingsSections`, `SettingsSection` and `SettingsField` from
`@alga-psa/ui/components/SettingsSection`: title and description at the left, controls
at the right, stacked when the card is under 900 px wide.

```tsx
<SettingsSections>
  <SettingsSection title={t('currency.title')} description={t('currency.description')}>
    <SettingsField label={t('currency.label')} htmlFor="default-currency" help={t('currency.help')}>
      <CustomSelect id="default-currency" … />
    </SettingsField>
  </SettingsSection>
</SettingsSections>
```

`SettingsSwitchField` puts a switch beside its label. `SettingsPart` starts a second
subject inside a section, under a line; directly at the top of a section it has none.

- **Frame.** `SettingsPageFrame` (`@alga-psa/ui/components/SettingsPageFrame`) holds the
  scroll area with the page edge, the page title and the sentence under it. Tabs come next, then
  the sections, directly on the page: never a card around them, and never a second title.
  A page of the MSP main menu (Profile, Security, Account, Add-ons, License) passes
  `edge="bottom"`, and a client portal page `edge="shell"`: the layout already gives the rest of
  the edge and the scroll area.
  `SettingsTab` and `SettingsPage` render it with the `headingKey` and `descriptionKey` of the
  tab in `settingsTabsRegistry.ts`. A screen whose header changes with its view (Users,
  Notifications) renders the frame itself and passes `ownFrame`.
- **Page title.** "Billing settings", "Team management", "Email configuration": what the screen
  is, not the menu label. A new screen reads "\<Name\> settings". The menu, the breadcrumb and
  the browser tab keep the menu label.
- **Tables** stand at the right like any other control, with their "Add" button under them.
  Declare the kind of every column ([Tables: column widths](#tables-column-widths)); text then
  narrows by itself before a column hides (the right column is about 790 px in a 1440 px window).
- **`wide`** puts the title and description above the content, in the same card. Use it for a
  list with search or [filters](#list-filters), so that the filters have room to stand in the
  row. Otherwise use it only when a table still hides a column at 1440 px, or for two panes side
  by side.
- **`SettingsList`** holds a `DataTable` and the rows above it when something stands at the right end of
  such a row: a count or a button in the `ListFilterToolbar`, an Add button. The row then ends where
  the table does.
- **`SettingsRow`** holds controls that stand beside each other: a picker and its button, the
  buttons of a group. It sets the `toolbar` step and one bottom line. Never put two controls side
  by side without it, except the filters of a list: those stand in a `ListFilterToolbar`.
- **Width of a control.** A dropdown, a picker, a date and a number field have one width in every
  group (`--ui-short-control-width`). `styles/settings-section.css` sets it (it finds the shared
  number controls by their `data-number-field` mark), so a screen gives such
  a control no width class. A dropdown is wider only when its chosen text is longer, so that no
  language is cut. In a `SettingsRow` a dropdown is as wide as its text, from 8rem up: short values
  such as "High" and "Low" keep one width, and the dropdown does not push its neighbours to a
  second line while the row has room. Free text (a name, an address, a domain, a key) fills the
  column, and so does the time zone picker: its value names the zone and its current time, and its
  list opens in place. A text field for a short value, such as "30, 7, 1", takes `w-short-control`;
  a narrow group shrinks it.
- **Saving.** A group's own Save stands under its fields and starts at their left edge:
  `FormActions`, or a `SettingsRow` when the button has its own label. One Save for several groups
  is a `FormActions` after them, straight in `SettingsSections`. The group places the row
  (`styles/settings-section.css`), so a caller passes no alignment class. A dialog declared inside a
  group keeps the row of a dialog, at the right.
- **`actions`** puts a control for the whole group, such as "Refresh", beside its title.
- **Narrow windows.** A group is never wider than a 390 px window. A `grid` names its columns at
  every width (`grid-cols-1 sm:grid-cols-2`), because a grid without them is as wide as its
  longest label. A plain `Table` stands in an `overflow-x-auto` block; `DataTable` does this itself.
  A word too long for the heading breaks by itself. A domain or an address in the text of a group
  gets `break-words`, and in a flex row `min-w-0` too.
- **`badges`** puts the state of a group ("Connected", "Default") beside its title.
- **A place to choose a provider** (accounting, RMM, telephony) is a list on the page, not a group:
  `ProviderList` and `ProviderListRow` from `@alga-psa/ui/components/ProviderList`, one row per
  provider with its `ProviderMark`, name, one sentence, its `ProviderState` and one button. The
  mark is a round colour with letters or an icon; in a long list it is found faster than a name.
  Never give each provider a `SettingsSection`. Two providers that will stay two stand side by side
  with `layout="cards"`. An opened provider replaces the list: `ProviderHeader` shows the way back,
  the mark, the name and the state, each once, and the provider's groups follow. Its first group is
  titled "Overview" or "Connection", never with the name again.
- **Every group has a description**, also while it loads: what the group is for, or what a change
  in it does.
- **`SettingsFacts` and `SettingsFact`** show a read-only label and value.
- **`tone="danger"`** marks a group that deletes or disconnects something.

**Cards of different heights** stand in `CardColumns` (`@alga-psa/ui/components/CardColumns`),
not in a grid, so a short card leaves no hole under it. It gives 1 to 4 columns by window
width, one `block` apart; card *i* stands in column *i* mod *N*, and the cards stay in list
order for Tab and screen readers. Cards that hold a chart or rows of their own take `wide`: never
more than 2 columns. Offer the page sizes of `@alga-psa/ui/lib/cardPageSizes`, which fill whole rows
at every width: 12, 24, 36, 48. In Firefox, which can't break a column on demand, each row is as tall as its
tallest card.

**Pagination** with `variant="clients"` has no background or padding. Under cards it stands on
the page, one `block` below them; `DataTable` puts it on its own card.

<a id="dialogs-and-drawers"></a>
**Dialogs and forms, wizards, drawers.** Every overlay has one frame: 20 px at the sides, 12 px at
top and bottom, a title bar with a line under it and a pinned row of buttons. `Dialog` and `Drawer`
draw it from `packages/ui/src/components/overlayFrame.ts`. A screen inside adds no padding of its own.

- The title is the `title` prop. A panel that knows its title only inside, such as a record opened in
  a drawer, renders a `DrawerHeader` with `title`, `badges` and `actions`, and `back` or `media` (a logo, a photo) before the title. It takes its place in the
  drawer's title bar, and is a plain heading row anywhere else.
- Buttons go in the `footer` prop, or in a `DialogFooter` or `DrawerFooter` when they must stand inside
  the `<form>` or a step. All of them draw the same pinned row, so none needs a wrapper or a margin, and
  none goes inside another. The row is the last thing in the content. A form that opens in both, such as a
  schedule entry, takes `DialogFooter` in the dialog and `DrawerFooter` in the drawer: outside a drawer
  `DrawerFooter` is a plain row.
- `DialogFooter` and `DrawerFooter` stand flush on the edge of the scroll area. A panel with a scroll
  area of its own, such as the client views, gives it the same `px-dialog-x pb-dialog-y`.
- Field to field is `field`, a label to its field `label`, a field to its help `help`, one group of
  fields to the next `block`.
- A plain dialog is 768 px wide, one with two columns of fields 1,024 px (`max-w-3xl`, `max-w-5xl`).
- In a window narrower than 640 px a drawer is as wide as the window, as a dialog is, whatever `width` it
  asks for. Two fields side by side stand under each other there when their values would be cut off.
  A list of views beside the content, as in the client and the asset views, becomes a select above it
  there (`DrawerViewSelect`). In a grid that has one column in a narrow window, a field across both columns
  takes `md:col-span-2`, never a bare `col-span-2`: that brings the second column back and the fields print
  over each other.
- A **wizard** is a dialog with one row on top: `WizardProgress`, one `block` above the step. It has no
  measures of its own.
- A panel in a drawer that can open another shows `BackNav` in the title bar. The drawer adds it. The panel
  passes `back` only for a step inside itself, such as from a document to its notification. When the
  step opens a panel with a `DrawerHeader` of its own, it wraps its `BackNav` in `DrawerBack`.
- No screen draws a window of its own with `fixed inset-0`. These keep a shape of their own on purpose:
  - The viewer of a picture, video or PDF: the file alone on a dark ground.
  - The quick question to the assistant: one text field, sent with its own button.
  - The workflow designer's full-screen view: the tool itself, not a dialog.
  - The charge breakdown of the contract simulator: a side panel without a backdrop, because the amounts
    beside it must stay in view and clickable. It takes the drawer's padding.
- A button that is the content, not the end of a form, stays in the content: "Copy" under a key that is
  shown once, the pages of a list of articles.

**An "empty" message** with a ground or a border of its own has `p-empty`: 24 px on all four sides. One
that stands straight in a card, a dialog or a drawer has `py-empty`, because the sides come from there.

**Tiles in a row** start on one line, and so do their titles. Give the row `items-stretch` (the default
of a grid), the same padding on every tile, and no margin on a single tile. An icon or a button in one
title must not make that title row taller than its neighbours.

**Dashboards.** Tile to tile is `block`, a tile has `p-tile`, its heading is `tile-head` above its
content. A row of figures is a row of tiles.

**Calendars** keep their own time grid: 15-minute slots at the height the calendar sets. The steps do not
apply to the grid.

**Public pages** (sign-in, accept, pay, quote, share, survey) stand on `PublicPage` from
`@alga-psa/ui/components/PublicPage`: one card in the middle of the window, `page-edge` from its sides.
Legal text uses `text` between paragraphs and `text-head` above a heading.

## Typography scale

| Role | Classes | Example |
|---|---|---|
| Page title | `PageHeader` sets it (`text-2xl`) | Heading of a list, name of a client or contract |
| Title in the ticket's hero band | `text-lg font-bold text-[rgb(var(--color-text-900))]` | Ticket title; the ticket keeps its own first box |
| Tile/card title | `text-sm font-semibold text-[rgb(var(--color-text-800))] truncate` + leading `h-4 w-4` icon in `text-[rgb(var(--color-primary-500))]` | "Documents", "Next visit" |
| Eyebrow / section label | `text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--color-text-400))]` | "Tracked intervals" |
| Row subject | `text-sm font-medium text-[rgb(var(--color-text-800))] truncate` | Schedule entry title |
| Row body | `text-sm text-[rgb(var(--color-text-700))] truncate` | Document name, interaction title |
| Meta / secondary | `text-xs text-[rgb(var(--color-text-500))]` (or `-400` for the quietest tier, right-aligned via `ml-auto flex-shrink-0`) | Dates, file sizes, "· done" |
| Empty state | `text-sm text-[rgb(var(--color-text-400))]` | "Nothing scheduled" |
| Inline action / link | `text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline`, optional `h-3 w-3` icon | "View all 7", "+ Schedule a visit" |
| Chip / pill | `Badge` (`size="sm"` beside small text); it brings its own text size and padding | Board name chip, timeline event kind |
| Micro badge | `text-[9px] font-semibold tracking-wide` in a bordered `rounded` box (`border-border-200`, `bg-border-50`) | "PDF" / "DOC" extension badges |
| Timer / duration numerals | `tabular-nums text-xl text-[rgb(var(--color-text-900))]` on a `rounded-md bg-[rgb(var(--color-border-100))] p-inset` field | `00:02:48` session timer |

Notes:
- Two meta tiers exist on purpose: `text-500` for labels the user reads,
  `text-400` for glance-only metadata and empty states.
- All-caps only at the eyebrow size (`text-[10px]` + `tracking-wider`/`wide`).
  Never uppercase `text-sm` or larger.
- Numbers that stand in a column or tick take `tabular-nums`. Every digit is then
  equally wide, so they align and don't jiggle. Monospace is for something else, see
  [Typeface](#typeface).

## Typeface

The product has one typeface, Inter. Monospace is for code and for machine identifiers, which
people copy or compare character by character. It is never for a sentence, a label, a hint, an
amount, a quantity, a date or a duration. The operator decided this on 2026-12-31.

A screen never writes `font-mono` or a `fontFamily`. It says what the text is:

| The text is | Such as | Write |
|---|---|---|
| Code in a line of text, or a value in a box to copy | An expression, a variable, a password, a web address to paste elsewhere | `<Code>`, with `boxed` for the box |
| Code on lines of its own | JSON, a log, a template | `<CodeBlock>`. The caller adds a margin and a `max-h-*` |
| A key to press | Ctrl, K | `<KeyCap>`, or `Kbd` from `@alga-psa/ui/keyboard-shortcuts` for a whole shortcut |
| Code in a field, a cell or a badge | A field that edits JSON or an expression | `className="font-code"` |
| A machine identifier | A ticket number, asset tag, serial number, SKU, record id, event name, error code, IP or MAC address, web address, file path, version, currency code | `className="font-identifier"` |
| A number in a column, a total, a clock | An amount in a money table, a stopwatch | `tabular-nums`, with `text-right` in a column |

`Code`, `CodeBlock` and `KeyCap` come from `@alga-psa/ui/components/Code`. They replace `<code>`,
`<pre>` and `<kbd>`, which the browser sets in monospace on its own. `boxed={false}` takes the box off
a `CodeBlock` that fills a dialog or has a frame already.

- Mark the identifier, not the words around it: `SN <span className="font-identifier">…</span>`.
- When a value can be missing and a sentence takes its place, the sentence has no marker.
- Field placeholders and tooltip labels stay in Inter, even beside a code value.
- Text that must keep its line breaks, such as a call transcript, is a `<div>` with
  `whitespace-pre-wrap`. For document previews, `TextPreview` from the same module uses
  the file's MIME type to distinguish structured data such as JSON or CSV from prose.

## Composition patterns

**Tile surface** (see `BentoTile.tsx`):
`rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile flex flex-col min-w-0`.
Header = icon + title + optional right-edge action slot (`ml-auto`), `mb-tile-head`.

**Header action slot.** Exactly one compact control: a count chip, a
ghost icon button (`＋`, `size="icon-xs"`), or a "View all" text link. Full-size
buttons ("Add document", "Upload file") never live in a tile header — put the
rich management UI in a `Dialog` opened from the slot (see
`DocumentsTile.tsx`).

**Label/value rows** (see `BillingTile`):
```tsx
<div className="flex justify-between">
  <span className="text-[rgb(var(--color-text-500))]">Logged</span>
  <span className="font-medium text-[rgb(var(--color-text-800))]">2h 15m</span>
</div>
```
Stack with `space-y-fact`, `text-sm` on the container.

**Item lists** (see `CallsEmailsTile`, `DocumentsTile`):
`ul.divide-y divide-[rgb(var(--color-border-100))]`, rows
`py-line first:pt-0 last:pb-0 flex items-center gap-toolbar`. Subject truncates;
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

### List pages

A list page is a page whose main content is a list of records: tickets, clients, invoices,
stock. Every one has the same top, in this order: heading row, filter row, list. The pieces
are in `@alga-psa/ui/components/ListToolbar`.

```tsx
<ListPage>
  <ListPageHeading
    title={t('campaigns.title')}
    summary={t('campaigns.count', { count })}
    actions={
      <ListPageActions
        id="campaigns"
        controls={<ViewSwitcher … />}
        secondary={[{ id: 'import-campaigns', label: t('campaigns.import'), icon: Upload, onSelect: openImport }]}
        primary={<CreateButton id="new-campaign" label={t('campaigns.new')} onClick={openDialog} />}
      />
    }
  />
  <ListCard>
    <ListToolbarSurface>
      <ListFilterToolbar controller={list} />
    </ListToolbarSurface>
    <ListCardBody><DataTable … /></ListCardBody>
  </ListCard>
</ListPage>
```

- **Frame.** `ListPage` gives the bottom edge on a page of the MSP main menu. Pass `edge="shell"`
  where the layout gives the whole edge: client portal, billing, inventory. The page adds no
  margin of its own.
- **Heading row.** One row on every list: heading left, actions right. The heading is the page's
  menu name, so a new list needs no new text. No second title under it.
- **Actions**, in order: view switch and share menu (`controls`), secondary buttons, primary button
  last. Where the row is under 768 px wide, the secondary buttons go into a "More actions" menu
  beside the primary button; more than four of them already under 1280 px. `controls` and the primary button never fold. A menu item can't own a
  dialog, so the page holds the dialog's open state. A second create action takes `create: true`
  and stays out of the menu, see [Create buttons](#create-buttons).
- **Live line.** A count, a total or a rule in force ("Credits expire after 90 days") is the
  `summary`. It stands beside the heading and costs no height.
- **Sentence under the heading.** Keep it (`subtitle`) only when it says something the page doesn't
  show elsewhere, such as what a number includes. Drop it when it repeats the heading.
- **Filter row of a table** stands in the card with the table, as in the example. A table without
  filters needs no card. The card ends with its table
  ([rule](#tables-column-widths)).
- **Filter row of a card list** stands on the page: a `ListFilterToolbar` with `className="mb-head"`.
- **Select all.** A list of cards has `ListToolbarSelectAll` as the `start` of its filter row. A
  table has the checkbox in the header of its checkbox column. Neither gets a row of its own.
- **Tabs with one frame** (billing): the page renders one heading, the open tab's name. The tab
  puts its buttons in that row with `PageHeaderActions`
  (`@alga-psa/ui/components/PageHeaderActions`).
- **Density.** The ticket list has a density setting and passes its preset to `ListToolbarSurface`
  and `ListFilterRow`. Every other list leaves `density` out. The density of a project's task list
  is a setting of its own. People change both in the [view button](#list-view-control).
- **Loading.** The heading row, actions and filter row stand in place while the records load; only
  the list under them is a skeleton. A live line with figures keeps its place unseen until they
  arrive, so nothing below it moves.
- **Narrow windows.** A filter row wraps whole controls. Lists have no layout of their own for
  phones: the mobile app covers those.

| Relation on a list page | Step |
|---|---|
| Heading row to what it heads | `page-head` (set by `ListPageHeading`) |
| Tabs to the filter row or list, filter row to the list | `head` |
| Control to control | `toolbar` |
| Notice or tiles to the filter row, card to card, list to the pager | `block` |
| Filter row and table to the edge of their card | `list-x`, `list-y` (set by `ListToolbarSurface` and `ListCardBody`) |

Heading, live line, sentence, density and phone rules were decided with the operator on
2026-12-27.

### Record pages

A record page shows one record: a client, a contract, an asset. It stands on the page as a list
does, and its name is where a list has its heading. The pieces are in
`@alga-psa/ui/components/RecordPage`; the tiles come from `@alga-psa/ui/components/bento`.

```tsx
<RecordPage>
  <RecordHeading
    back={<BackNav href="/msp/clients" backTo="clients" />}
    media={<div className="flex h-control items-center"><ClientAvatar … /></div>}
    title={client.client_name}
    badges={<Badge variant="success">{t('active')}</Badge>}
    actions={
      <PageActions
        id="client-actions"
        secondary={[
          { id: 'delete-client', label: t('delete'), icon: Trash2, onSelect: askDelete, destructive: true },
          { id: 'print-client', label: t('print'), icon: Printer, onSelect: print },
        ]}
        primary={<Button id="edit-client" onClick={edit}>{t('editDetails')}</Button>}
      />
    }
  />
  <BentoBoard id="client-board" main={…} tiles={[{ key: 'timeline', zone: 'end', rank: 1, node: … }]} />
</RecordPage>
```

- **Frame.** `RecordPage` is `ListPage`: it gives the bottom edge, or nothing with `edge="shell"`.
  In billing the area gives the frame, and `BillingDashboard` hides the list heading while a record
  is open (`openBillingRecord.ts`).
- **First row.** Back arrow, logo or photo, name, status, and the buttons in the same row. The name
  is the page's `<h1>`, in the size of a list heading. No word before it says what is done to it:
  a template is named "Managed services", not "Edit quote template". A record that is not saved yet
  is named by what it is: "New quote template".
- **Buttons.** The primary button is last. The others fold into "More actions" where the row is
  under 768 px wide, and more than four of them already under 1280 px, so that the name keeps its
  line. An action that deletes the record is `destructive`: first in the row, last in the menu.
  Every action of the record stands in this row, with no second menu elsewhere.
- **The row scrolls away.** Nothing is pinned at the top. The breadcrumb names the record for as long
  as the page is open.
- **Under the row** comes one box with the figures and notices of the record, when it has them
  (contract, asset), then the tabs, directly on the page. A record without tabs starts with its tiles.
- **Sections** are `BentoTile`s: never a `Card` around several of them, and none around the page.
- **Side column.** `BentoBoard` places it: beside the main column from 760 px of board width, 300 to
  360 px wide, and under the main column below that. A `pinned` tile then stands above it. Two side
  columns need 1440 px and tiles on both sides. The side column stays in view while the page scrolls.
  One that is taller than the window is limited to its height and scrolls inside; when it is a single
  tile, the tile keeps its heading and only its list scrolls.
- **The board measures itself,** not the window. Inside a tile use container queries (`@3xl:`), because
  an open menu takes 256 px.
- **The ticket page** has the same board and side column, and keeps its own first box: its status
  fields belong to its name. Its first row scrolls away like every other.

| Relation on a record page | Step |
|---|---|
| First row to the summary, the tabs or the tiles | `page-head` (set by `RecordHeading`) |
| Summary to the tabs, tile to tile, main column to side column | `block` (between tiles set by `BentoBoard`) |
| Tabs to their content | `head` |

The arrangement was chosen by the operator on real pages on 2026-12-30. Every page that shows
one record has it since 2026-12-31. The few with a frame of their own, and why, are listed in
`docs/plans/2026-12-19-page-chrome-consolidation.md`.

### Tables: which columns stay

When a `DataTable` is too narrow for all its columns, it hides some. `keep` in the column
definition says which.

```tsx
const columns: ColumnDefinition<Invoice>[] = [
  { title: t('number'), dataIndex: 'invoice_number' },               // first data column: never hidden
  { title: t('date'), dataIndex: 'invoice_date', keep: 3 },          // leaves first
  { title: t('status'), dataIndex: 'status', keep: 2 },
  { title: t('amount'), dataIndex: 'total_amount', keep: 1 },        // stays longest
  { title: t('actions'), dataIndex: 'invoice_id', keep: 'always', render: … },
];
```

- **Never hidden:** `keep: 'always'`. Mark the column that names the record when it isn't the first
  one, the row actions, and any other column a person works in: a checkbox, a switch, a "Details"
  button. Also mark the only column that reports a failed action.
- **Order of the rest:** a number, 1 stays longest. Ask what the table is opened for. The answer to
  that question gets 1, and what the record page also shows leaves first. Position and width play
  no part.
- **Every new table** with two or more columns that can hide gives them numbers.
- **Without a mark**, the checkbox column (`selection`, `checkbox` or `select`), the first data
  column and a last column of row actions stay. The others leave from the right. Row actions are
  recognised by the id `actions` or `action`, or by the word "Actions" in the current language. A
  title that is an icon, empty or worded differently is not, so mark that column.
- **An order a person chose** wins over the numbers. The ticket list drops them when the columns
  were arranged in the [view button](#list-view-control), so the rightmost leaves first.
- **Too narrow even for those that never hide:** they shrink to their minimum, then the table
  scrolls sideways. Row actions keep their width, because their buttons need the room.

**The hidden-columns button** ("+6 →") stands at the right end of the header row, and only while
columns do not fit. It is a `soft` button: the pale purple fill is always there, not only on hover.
Its tooltip and accessible name give the full sentence. A click shows every column with a sideways
scroll, and the button reads "−6 ←". The choice is remembered per table `id`.
Never give this notice a row of its own. In a last column under 104 px the header word gives way to
the button and stays readable for screen readers.
The table is its own stacking context (`isolate`), so a sticky bar of the page with any `z-*` covers
the button on scroll. A header cell a screen pins inside the table stays at `z-20` or lower.
A table drawn by hand that hides columns by width uses the same piece, `HiddenColumnsToggle`. The task
list of a project does.

### Tables: column widths

**Declare the kind; set a width only for a reason, and write the reason.** A column of a `DataTable`
says what it holds, not how many pixels it wants. The table measures the header and the rows on
screen and gives each column what its content needs, inside the limits of its kind.

```tsx
const columns: ColumnDefinition<Invoice>[] = [
  { title: t('number'), dataIndex: 'invoice_number', kind: 'identifier' },
  { title: t('client'), dataIndex: 'client_name', kind: 'text', keep: 1 },
  { title: t('amount'), dataIndex: 'total_amount', kind: 'number', keep: 2 },
  { title: t('actions'), dataIndex: 'invoice_id', kind: 'actions', keep: 'always', render: … },
];
```

| `kind` | What it holds | Narrowest | Widest | Share of spare room |
|---|---|---|---|---|
| `name` | The name of the record. One per table | 220 | 480 | 3 |
| `longText` | A description, an address | 160 | 400 | 2 |
| `text` | Short text, a period from one date to another | 96 | 240 | 1 |
| `control` | A picker or a text field edited in the row. Not measured: it starts at 200 | 140 | 320 | 1 |
| `person` | A person or a company with a picture | 120 | 220 | – |
| `identifier` | A number or code: ticket number, SKU, phone | 88 | 200 | – |
| `status` | A status, a priority, a badge, yes or no, a type with its icon, a switch with a label or a long heading, also an amount with a badge or with its total | 80 | 200 | – |
| `date` | A date or a time | 96 | 200 | – |
| `number` | An amount or a count, also a number field | 72 | 160 | – |
| `tags` | Tags | 96 | 280 | – |
| `selection` | A checkbox, a switch alone, a drag handle, the arrow that opens a row | 48 | 120 | – |
| `actions` | The row menu or row buttons | 56 | 180 | – |

The values are px and live in `packages/ui/src/components/dataTableColumnKinds.ts`. Change them there,
for every table, never on one screen.

- **Every column declares its kind**, in the column itself and not in a spread; the lint rule
  `ui-table-column-kind` checks it. The table still guesses for a column without one, such as a column
  of an extension: `text`, except the ids `selection`, `checkbox` and `select`, `actions` and `action`,
  `tags`, and `title` (a `name`), and a last column of row actions known by its title. A badge, a date or
  an amount taken for `text` narrows to 96 before a column hides.
- **No cut text beside spare room.** Spare room goes first to every column whose content is cut, past the
  widest of its kind and also with a px width, until its content fits or the room runs out. Only a
  dragged width stays as it is. So do not cap a value inside its cell (`max-w-…`): the column limits it.
- **The rest of the spare room** goes only to the kinds with a share, up to their widest.
- **The card ends with the table.** A table that needs less room than there is never shows a blank band:
  its frame ends with its last column, and the `ListCard` or `Card` around it does too, with everything
  in it. Several tables in one card: the widest says how wide it is, and the others fill it. The page
  heading keeps the full width. The shared components do this; a screen sets no width, and draws no card
  of its own around a table: a box made of `rounded-lg border` or `shadow` does not follow. Do not put a
  card around a card that holds a table. While a spinner or "no results" stands in for the table, the
  card keeps its width. Another tab (`Tabs`, `CustomTabs`) starts anew, so one without a table has the
  full width. A view that takes the whole width (a calendar, groups) turns it off with
  `data-list-card={undefined}` or `data-card={undefined}`. A `SettingsSection` keeps the width of the
  groups around it, and only the frame ends; a `SettingsList` in it ends the filter row there too.
- **The floor.** The card is never narrower than its toolbar row and its paging row need on one line. The
  columns then share the rest, past their widest, by the same shares.
  The filters stand in a `ListToolbarRow`, also in a `Card`; a toolbar without one takes
  `data-list-toolbar` and counts at its content. A heading, messages, chips and an open filter panel wrap
  inside the card.
- **Too little room:** text narrows to its narrowest first, then columns hide in their
  [keep order](#tables-which-columns-stay). A name goes down to 140 only on a phone, when the columns
  that never hide do not fit otherwise. A value that is cut ends in "…" and shows in full on hover.
- **Widths stand still.** They are measured once, when a list first shows its rows, and kept until the
  person leaves the page. Paging, sorting, filters and live updates change nothing, and a resized
  window only shares the room again. A changed set of columns or another language measures again.
  When cells load after their rows (tags, a sync state), pass `cellsLoading` until they are there, with
  their buttons. The last of it must be in the render that ends `cellsLoading`: a cell that copies its
  props into state in an effect is measured without them.
- **A width a person dragged** always wins, is remembered per table `id`, and counts when the table
  decides what fits. A double-click on the column edge forgets it and fits the column to the rows on
  screen.
- **`width` and `minWidth`** win over the kind. Their one use is a cell of buttons that needs more than
  180 px, see "Row buttons with text" below; `ui-table-column-fixed-width` holds the list of
  columns that have one. A px or rem width is taken as it is, grows only when it
  cuts its content in a table with room to spare, and narrows only to a declared `minWidth`, so never
  give one to a badge, a date, an amount or a phrase: another language needs more.
- **No percent widths.** A percent does not say how wide a column is, and no table has one any more.
  `ui-table-column-percent` rejects it; declare the kind.
- **Row buttons with text** cannot end in "…", and in a full table `actions` stops at 180. Up to 180 the buttons are
  measured: set no width. When they need more, declare a `minWidth` that holds the widest row of
  buttons in the longest language, with 28 px of cell padding. That room is empty in the shorter
  languages.
- **A cell with a container query** has no width of its own while it is measured, and shows its narrow
  form. Name the container (`@container/status`), so that no outer one answers.

## View switcher

`ViewSwitcher` offers two to four ways to see the same content in the same place: Grid /
List, Month / Week / Day, Form / JSON. One option is always chosen. The change shows at
once and saves no data.

| You need | Use |
|---|---|
| Another view of the same content | `ViewSwitcher` |
| Separate sections of a page, more than four items, or a section kept in the address | `CustomTabs` |
| A shorter list | A filter |
| Something on or off | A toggle button or a `Switch` |
| A value that a form saves or sends | A form control |

It has one look on every screen: the chosen option is tinted (`soft`), the others are plain
(`ghost`), inside one thin frame. It is never filled, because a filled button is the page's
primary action.

- `size` changes the height, the text size and the icon size, never the look. Use `sm`
  inside a record body or a dense toolbar.
- It has two layouts: all options in one row, or all under each other at equal width. It
  stacks by itself when the row does not fit the space it has, and goes back to a row when it
  fits again. It needs no prop, and the window width plays no part. A stack is as wide as the
  space it gets, not as narrow as its longest label.
- Long text beside it takes the space first and forces a stack. Give the text a basis
  (`flex-[1_1_16rem]`), so that the text wraps before the switcher stacks.
- Never stop it from getting narrower: no `shrink-0`, `flex-none` or fixed width on the
  switcher or on a wrapper around it. In a row that wraps (`flex-wrap`), it goes to its own
  line first and stacks only if it still does not fit.
- Callers pass no colour, border, height or text size class. `className` is for layout only:
  `ml-auto`, `self-end`.
- If the tint is too weak somewhere, change the shared control, not the screen.
- Inside a calendar toolbar the calendar library's button styles win over utility classes, so
  `CalendarStyleProvider` restates the same look there. Change both together.
- Extensions use the `ViewSwitcher` of `packages/ui-kit`, which has the same look and the
  same two layouts.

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

Use `BackNav` from `@alga-psa/ui/components/BackNav`. It is a square button of the control
height in the `soft` variant (tinted fill, neutral arrow) on every screen.

```tsx
<BackNav href="/msp/billing?tab=quotes" backTo="quotes" />
<BackNav id="board-editor-back" onBack={closeEditor} backTo="boards" />
<BackNav backTo="previous" />
```

Pass it to the `back` slot of `PageHeader`, or of `RecordHeading` on a record page. A long
title then wraps beside the arrow and not under it.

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
| `media` | The logo or photo of a record, between the back control and the title. `h-control` high, so that it does not change the row. |
| `title` | The text of the `<h1>`. No icon beside it. |
| `badges` | Status badges beside the title. They stay outside the `<h1>`, so they are not part of the page's name. |
| `subtitle` | One grey line under the title. Rendered inside a `<p>`, so pass text and inline elements only. |
| `actions` | Buttons and view controls, in reading order: destructive action, controls, secondary buttons, primary button. |
| `id`, `titleId`, `className` | Stable ids for the header and the `<h1>`, and spacing. The look is not configurable. |

A list page uses `ListPageHeading`, a `PageHeader` with the spacing of a list and a `summary`.
See [List pages](#list-pages). A record page uses `RecordHeading`, see [Record pages](#record-pages).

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
  onCancel={onClose}
/>
```

| Prop | Meaning |
|---|---|
| `mode` | `create` reads "Save", `edit` reads "Save changes". |
| `id` | Gives the buttons the ids `${id}-cancel` and `${id}-save`. `cancelId` and `saveId` keep an id that tests or automation already use. |
| `isSaving` | The primary button reads "Saving…" and both buttons are disabled. |
| `saveDisabled` | Any other reason the entry cannot be saved yet. Not for an empty or wrong field, see [Dialogs and forms](#dialogs-and-forms). |
| `onCancel` | Without it the row holds only the primary button. |
| `onSave` | Runs a callback. Without it the primary button submits the surrounding form, or the one whose id is in `form`. |
| `extra` | Extra buttons, at the far left: "Delete", "Save as draft". |
| `children` | The old place of extra buttons, right before Cancel. |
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

<a id="create-buttons"></a>
**Create buttons.** A button that starts something new says "New <thing>" or "Add <thing>"
and carries a plus in front. The first line that fits gives the word:

1. You are inside a record (its page, tab, drawer, editor or wizard) and the new thing belongs
   to it: **Add**. "Add line" on an invoice, "Add ticket" on a client.
2. The thing exists elsewhere and is brought in: a domain, a mailbox provider, a calendar, a
   connection, a key: **Add**. "Add domain".
3. Otherwise it is a record with its own page or its own row in the list on screen, settings
   lists included: **New**. "New ticket", "New priority".

- "Create" is not used on a button that opens a form. It stays where the click acts at once
  ("Create type from layout") and on the button that confirms a form (see "Save actions").
- No "new" after "Add", no article, no typed "+": "Add contact", not "Add new contact", "Add a
  contact" or "+ Add contact".
- An empty state uses the same translation key as the page's button.
- Other verbs keep their own text and icon: Import, Upload, Invite, Generate, Assign.

Use `CreateButton` from `@alga-psa/ui/components/CreateButton`.

```tsx
<CreateButton id="new-ticket" label={t('tickets.new')} onClick={openDialog} />
```

| Prop | Meaning |
|---|---|
| `label` | The full translated text. Never put it together from "New" and a name. |
| `href` | Where it leads, for a create form with a page of its own. |
| `collapse` | `auto` (default) shows the plus alone where the row has no room. `always` shows the plus alone, for tile headers and board columns. |
| `busy` | A spinner in place of the plus while the form is on its way. The button is disabled. |
| `variant`, `size`, `disabled`, `className` | As on `Button`. `variant="link"` is the small text link of a tile or a panel. |

**Narrow rows.** Where the row has no room for the text, only the plus is left. The text becomes
the accessible name and the tooltip. Create buttons of one row collapse together. The room of
the row decides, not the width of the window. `PageHeader`, `ListToolbarRow`, `PageHeaderActions`
and `SettingsSection` mark their row with `data-action-row`; in any other flex row the button
finds its row by itself. A button whose text would stick out of the card or panel around it
collapses too. Add the attribute where a row must collapse and does not.

A create action never goes into "More actions" while it can stand as an icon. In
`ListPageActions`, give a second one as `{ id, label, create: true, onSelect }`: it is drawn
with the plus, beside the primary button. An `ActionTrigger` that starts something new gets
`create` too, instead of an icon.

**Breadcrumbs.** The last crumb is the page you are on, as bold text. On a record
page it is the record's own name, with its number in front when people know it by one:
Home > Tickets > All tickets > **TIC001047 Printer is down**. Every crumb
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
- **A record page** calls `useRecordCrumb(name, { number })`
  (`@alga-psa/ui/components/RecordCrumb`). A record known by its number alone, such as an
  invoice, passes the number as its name.
- **A record that opens on another list's address** also names its own list, as a menu
  link: `useRecordCrumb(label, { under })`, or `crumbUnder` on `PageHeader`. A quote
  template opens on the Quotes address and passes the Quote Templates link.
- **A billing or settings page with tabs** calls `useTabCrumb(label)` with the open tab's
  label: Home > Settings > Security > **Sessions**. Do this only for a tab kept in the
  address, so that a reload or a shared link opens the same tab. The first tab is named
  too. A page that returns early while it loads renders `<TabCrumb label={…} />` instead.

Use the record's own name, never the name of its list, and pass nothing while it loads. A new, unsaved
record is named by what it is, in sentence case: "New quote". An open record is always
the last crumb, so its tabs are not named. The name follows the record and clears when
the page is left. Inside a `Drawer` or `Dialog` none of these do anything, so a quick
view never changes the trail of the page under it.

Render a trail with `Breadcrumbs` (`@alga-psa/ui/components/Breadcrumbs`). Its `items`
list the crumbs in order, and `iconOnly` shows a crumb's `icon` alone with its label
kept for screen readers. The trail fits the width of its parent and stays on one line.
A name that does not fit ends in "…"; the number before it is never cut. In a trail under
672 px the group goes first, then the list name is cut, and at the narrowest only the last
crumb is left. The full text of a cut crumb shows in a tooltip.

### How the rules are enforced

The lint checks and the label check run in the required check "Run ext-v2 guard and
ESLint". A check with a baseline is a ratchet: it holds today's count as a ceiling that may
fall but never rise. The same check runs the rules' own tests.

| Check | Counts | Use instead | Baseline |
|---|---|---|---|
| `custom-rules/ui-back-nav` | A button or link holding an `ArrowLeft` icon, a typed "←", a `common:backTo.*` label, or a `ChevronLeft` whose text or id says "back"; any `<BackButton>` | `BackNav` | per file, `eslint-plugin-custom-rules/ui-chrome-baseline.json` |
| `custom-rules/ui-page-heading` | `<h1>` | `PageHeader` | same file |
| `custom-rules/ui-raw-button` | `<button>` | `Button` | same file |
| `custom-rules/ui-list-filter` | In a file that renders a `DataTable`: a search field, or a button that clears or resets the search or filters. A button that calls the reset, or empties the search, of a `useListController` in the same file is not counted | [`ListFilterToolbar`](#list-filters) with `useListController` | same file |
| `custom-rules/ui-list-view-control` | A menu or popover button about columns, or one that says only "View"; any `ViewDensityControl` | [`ListViewMenu`](#list-view-control) | same file |
| `custom-rules/ui-raw-number-field` | `<Input>` or `<input>` with `type="number"` or `inputMode="decimal"`, also as one side of a condition; `event.target.value` turned into a number with `Number`, `parseInt` or `parseFloat` | `NumericInput` or `CurrencyInput`, see [Number fields](#number-fields) | none: every occurrence is an error |
| `custom-rules/ui-raw-choice` | `<input>` or `<Input>` with `type="checkbox"` or `type="radio"`, also as one side of a condition | `Checkbox`, `Switch`, `RadioGroup` or `Radio`, see [Tick boxes, radios and switches](#tick-boxes-radios-and-switches) | none: every occurrence is an error |
| `custom-rules/ui-typeface` | The classes `font-mono`, `font-serif` and `font-[…]` with a typeface; a `fontFamily` in an object, unless it is `inherit`; `<code>`, `<pre>`, `<kbd>` and `<samp>` | `Code`, `CodeBlock`, `KeyCap`, `font-code`, `font-identifier` or `tabular-nums`, see [Typeface](#typeface) | same file, no entries |
| `custom-rules/ui-settings-group` | On settings, profile and account screens, and in any file that uses `SettingsSection` or another part of the settings layout ("Settings pages" above): `CardHeader`, `CardTitle`, `CardDescription`, `<h2>` to `<h6>`, and a `SettingsSection` without a `description`. Headings and card headers inside a dialog, drawer or alert belong to `ui-dialog-heading` | `SettingsSection` with a `description`, and `SettingsPart` for a sub-heading | same file |
| `custom-rules/ui-view-switcher-class` | A `<ViewSwitcher>` whose `className` sets a colour, border, height or text size | The shared look; see [View switcher](#view-switcher) | same file, no entries |
| `custom-rules/ui-control-size` | On a shared button, field, select, picker, card or overlay: a height or padding class, and `height`, `minHeight` or `padding` in its `style`. Also through a condition, a constant, a lookup, a helper or spread props of the same file | The prop that the message names, see [Sizes and spacing](#sizes-and-spacing) | none: every occurrence is an error; `packages/ui` is checked too |
| `custom-rules/ui-route-page-edge` | On the outermost box of a `page.tsx` or `layout.tsx`: padding with a number, and `container`, also through a constant of the same file | The shell's edge, see [Building a new page](#building-a-new-page) | none: every occurrence is an error, test pages included |
| `custom-rules/ui-list-spacing` | In a file that renders `<ListPage>`: margin, padding and gap classes with a number, and control heights with a number (`h-7` to `h-12`, any height in px, and one in rem or em up to `3rem`) | The named steps, see [List pages](#list-pages) | none: every occurrence is an error |
| `custom-rules/ui-record-spacing` | In a file that renders `<RecordPage>`, `<RecordHeading>` or `<BentoBoard>`: the same classes. Not inside a dialog, drawer or alert | The named steps, see [Record pages](#record-pages) | none: every occurrence is an error |
| `custom-rules/ui-overlay-spacing` | Inside a dialog, wizard, drawer or alert, on every page: the same classes | The frame gives the sides, see [Dialogs and drawers](#dialogs-and-drawers); the gaps inside take the named steps | same file, no entries; a ceiling never rises |
| `custom-rules/ui-page-spacing` | The same classes in every other file. A class is counted by one rule only, also when it stands in a constant that a `className` takes. The height of a picture is not counted, nor is that of a pane, a box taller than a control, which is written in rem (`h-[30rem]`) | The named steps, see [Spacing rules](#spacing-rules) | same file; a ceiling never rises |
| `custom-rules/ui-padding-name` | A whole-box name (`card`, `card-header`, `tile`, `inset`) with anything but `p-`: `pt-card`, `py-tile`, `gap-card`. Such a class sets nothing | The step of that side, see [Spacing rules](#spacing-rules) | none: every occurrence is an error; `packages/ui` is checked too |
| `custom-rules/ui-settings-spacing` | Inside a `SettingsSection`, its `className` and `actions` included: the same classes. Not inside a dialog, drawer or alert | The named steps, or no class where the group already gives the distance, see [Spacing rules](#spacing-rules) | none: every occurrence is an error |
| `custom-rules/ui-create-button` | A button holding a plain plus icon (`Plus`, `PlusCircle`, …) or text that starts with "+ ". Icons like `UserPlus` don't count | `CreateButton`, see [Create buttons](#create-buttons) | same file |
| `custom-rules/ui-error-text` | A `<p>`, `<span>`, `<div>`, `<small>`, `<ul>` or `<li>` with a red text class that speaks of an error: `role="alert"`, or the word error, invalid or validation in its `id`, in its condition or in its content | `error` of `FormField`, `error` of `Form` or `Alert`; see [Dialogs and forms](#dialogs-and-forms) | same file |
| `custom-rules/ui-required-mark` | A `*` typed as text in JSX | `required` of `FormField` | same file |
| `custom-rules/ui-dialog-footer` | A `DialogFooter`, or the `footer` of a dialog, without `FormActions`; a hand-made row with a Cancel or Close button in a dialog's body | `FormActions` in the dialog's `footer` | same file |
| `custom-rules/ui-dialog-heading` | `<h1>` to `<h6>`, `CardHeader`, `CardTitle`, `CardDescription` and `DialogTitle` inside a dialog, drawer or alert, on every screen | The dialog's `title`, a section, `AlertTitle` | same file |
| `custom-rules/ui-raw-label` | `<label>` | `label` of `FormField` | same file |
| `custom-rules/ui-native-date` | `type="date"`, `datetime-local`, `time`, `month` or `week`, also as one side of a condition | `DatePicker`, `DateTimePicker`, `TimePicker` or `MonthSelect`, see [Date and time fields](#date-and-time-fields) | none: every occurrence is an error |
| `custom-rules/ui-editor-look` | Each class that reaches into the editor through `.bn-editor` or `.editor-paper` | The look of `TextEditor` | same file |
| `custom-rules/ui-table-column-kind` | A column of a `DataTable` (an object with a `title` and a `dataIndex`) without a `kind` of its own | The kind, see [Tables: column widths](#tables-column-widths) | none: every occurrence is an error |
| `custom-rules/ui-table-column-percent` | A percent in the `width` or `minWidth` of a column, also as one side of a condition | Same | none: every occurrence is an error |
| `custom-rules/ui-table-column-fixed-width` | A column with a px or rem `width` or with a `minWidth`, counted once | Same; a new one needs a reason beside it and a raised ceiling | same file |
| `tools/i18n/check-chrome-labels.cjs` | English values outside `common.json` that read "Save", "Save changes", "Saving…" or "Cancel", start with the word "Back", or contain "←" (any letter case) | `common:actions.*` | per namespace, `tools/i18n/chrome-labels-baseline.json` |
| Same script, `common.json` included | English values that start with "+ ", "Add new", "Create new" or "Create a" | "New <thing>" or "Add <thing>" | same file |
| Same script, `common.json` included | English values that end with "*" | `required` on the field | same file |
| `tools/i18n/sentence-case.cjs --check` | Title case in supported languages except German, and code fallbacks that differ from their English labels | See [Capitalisation](#capitalisation) | zero findings in every namespace |
| `tools/i18n/find-untranslated-ui.cjs --fail-on-high` | English page text or a label written in a component instead of a translation key; runs in "Validate translations" | A key in `server/public/locales/en`, or an `i18n-literal` comment with the reason | none |

For checks with a baseline, unlisted files and namespaces have a ceiling of zero. The lint
rules skip `packages/ui`, `packages/ui-kit`, tests and stories. They read one file at a time:
`ui-settings-group` misses a heading in a child component from another file, unless that file is in
a settings folder or uses the settings layout itself. `ui-dialog-heading` and `ui-dialog-footer`
miss a heading or a footer that a dialog takes from another file.

- **You removed one.** If a check asks for a lower ceiling, run
  `npm run lint:ui-chrome:baseline` or
  `node tools/i18n/check-chrome-labels.cjs --write-baseline` and commit the result.
- **You moved or renamed a listed file.** Run
  `npm run lint:ui-chrome:baseline -- --allow-raise` in the same change.
- **You have a justified exception**, such as a sign-in page that needs its own
  title. Raise that file's ceiling with the same command and say why in the pull
  request, where the reviewer sees it. Comments that switch these rules off are
  rejected by `npm run lint:ui-chrome:check`.
- **The spacing ceilings have no exception.** `ui-page-spacing` and `ui-overlay-spacing` refuse
  `--allow-raise`. A moved file takes the named steps in the same change. The rest of
  `ui-page-spacing` is the three calendars, the canvas of the invoice designer and the workflow
  graph, which are drawings with measures of their own.

## List filters

Search and filters look and behave the same above every list. A screen describes its
filters once and gives them to `useListController`; `ListFilterToolbar` draws them and
`DataTable` shows the rows.

**Search** is the first field, on the left of the toolbar. It applies itself as you type: on
each key when the browser already has the rows, and after a short rest in the typing when the
server searches. A `textFilter` waits like a server search, and applies at once when the user
leaves the field or its panel closes. A list that is short, or has nothing to search in, has no
search: leave out `search`, and the filters start the row.

**Filters** all stand in the row, next to search, or all behind a Filters button. As long
as search, every filter and the view controls fit on one line, the filters stand in the
row. When one of them does not fit, all of them go behind the button: nobody has to guess
which filters matter most. The button shows how many of them are active and opens a panel
under the row. The row never takes a second line of filters. Search is not one of the
filters, in this rule or in that number.

In a narrow window Reset and the view controls go onto a line under search, also on a list
without filters. Nothing in the row stands outside the window.

The toolbar measures itself and decides. Do not choose in a screen which filters go behind
the button, and do not set a width at which they do.

**A filter's name** stands inside its control, as the placeholder. The chosen value
replaces it. There is no label above a filter. Only a switch has its
name beside it. A list that starts filtered, such as
"Active clients", shows that value from the start, so write options that say what they
filter. A control is as wide as its longest text, up to a limit, so choosing a value moves
nothing. The name stays available on hover and to a screen reader.

**Reset** clears the search and every filter. It shows only while one of them is active,
and keeps its place while hidden, so the toolbar does not jump. Behind the Filters button there is
little room, so there a hidden Reset takes none, and search and the view controls stay on one line
longer.

**Chips.** While the filters are behind the button, one chip under the row stands for each
active filter, with its own clear, because a closed panel hides what is set. A filter in
the row shows its own value and gets no chip, and neither does the search text. A filter
that only a link sets, such as the quarantined emails of one ticket, has no control in the
row. It always has its chip, which says what is shown and takes the filter off. A list with
nothing but such filters shows the chips and no empty row. A filter with several values that
people take off one at a time can give one chip per value; the button still counts it once.

The count, the chips and what each of them clears follow from the description of the filter.
Do not write any of them in a screen.

**Paging.** Every change of search, filter, sort or page size leads to page 1. A table
that has all its rows needs no paging state: leave out `currentPage`, and `DataTable`
keeps the page itself. Pass `currentPage` only when the server pages.

**Filters survive opening a record.** The controller keeps them in the page address, with
the sort and the page, so coming back shows the same list and a copied link opens it for
someone else. The address holds only what differs from the state the list opens with. For
a record with a `BackNav`, build links with `recordHref` and open the record with
`openRecord`; its back control then returns to the same list. A list inside a dialog or a
drawer starts clean each time and leaves the address alone. The controller sees that by
itself; a component that renders the drawer around its own list says `address: false`.
Code that writes other parameters of the page, such as the open task, changes only those
and keeps the rest.

**No Apply button.** A filter applies as it is chosen, and a text once the typing rests. A
control with several fields, such as a period with two times, is still one filter.

A screen that switches between two lists, such as staff and client portal users, keeps the
open one in the address too, with `useAddressView`. Otherwise a reload applies the filters to
the wrong list.

```tsx
const list = useListController({
  id: 'api-keys',
  search: { placeholder: t('apiKeys.search') },
  filters: [
    selectFilter({ key: 'status', name: t('apiKeys.status'), options: statusOptions, defaultValue: 'active' }),
    dateFilter({ key: 'expiresBefore', name: t('apiKeys.expiresBefore') }),
  ],
  rows: apiKeys,
  match: (key, { search, values }) => matches(key, search, values),
});

<ListFilterToolbar controller={list} />
<DataTable id="api-keys-table" columns={columns} pagination {...list.table} />
```

The rows come from one of three places:

- `rows` and `match`: the rows are loaded and the browser filters them (`ApiKeysSetup`).
- `fetch`: the server filters, sorts and pages. A page that loads the first rows itself
  reads the same address with `readListAddress` and passes them as `initial`
  (`EmailLogsClient`).
- Neither: the screen has its own loader and reads `list.query` (`Clients`, which also has
  saved views and a page size kept as a preference). Spread `list.paging` instead of
  `list.table` where the server returns the rows in a fixed order: the table then sorts the
  page it shows.

| Part | Use |
|---|---|
| `useListController` | Search, filters, sort, page and page address of one list. Give `address.prefix` when the page has other tabs or lists, or when the list stands inside a record. |
| `selectFilter` | One value from a few, also instead of a group of buttons; counts go into the option texts. `all` is the value of the option that filters nothing; `defaultValue` is for a list that starts filtered. Options that load after the list need `optionsLoadLater`. `missing` names a chosen value without an option, such as a retired record. An option can have a `color` (a dot) or an `icon`. |
| `multiSelectFilter`, `tagsFilter` | Several values. The control shows its name and how many are chosen. A list that starts with some gives `defaultValue`, and in `none` what the chip says without any. |
| `toggleFilter` | On or off, as a switch. One that starts on needs `offText`, what its chip says once it is off. `usable` turns it off while the other filters give it no meaning. |
| `dateFilter`, `dateRangeFilter` | A day, a period. A period can have times (`time`) and usual periods to choose with one click (`presets`, such as "Last 24h"). |
| `textFilter` | A second text to look for, or a whole number (`number`, with `min`). `placeholder` says what an empty field means where that is not "anything". |
| `clientFilter`, `contactFilter`, `userFilter` | One client, contact or user. The client picker opens with active clients; `offers: 'all'` is for records that outlive a client, such as credits. With `clientKey`, a contact filter offers the contacts of the client chosen in that filter. |
| `clientsFilter` | Several clients (`Contacts`, User activities). The ticket list has a definition of its own. |
| `assigneeFilter` | Several users, teams if the list gives any, and "Unassigned". `splitAssignees` takes the value apart. |
| `ticketCategoryFilter` | Ticket categories to include and to exclude, from `@alga-psa/tickets`. |
| `linkFilter` | A filter that only a link to the page sets. |
| `customFilter` | Any other picker. It fills the width it is given and shows the name while nothing is chosen. |
| `ListFilterToolbar` | The row, the button, the panel and the chips. `start` is for select-all of a card list, `end` for view controls and for actions on the rows shown. |
| `ListToolbarSurface` | The band above a table in a `ListCard`. Not needed in a settings section. |

Less common needs also have an option on the controller. Do not build around it:

| Need | Option |
|---|---|
| One filter changes another, such as a new board that clears the status | `adjust` |
| Older links use other parameter names | `address.upgrade`; `address.searchKey` for the search |
| Filters are remembered for the user | `kept`: the preference is the source, and a link wins for one visit (`ActivitiesTableFilters`) |
| Page size is a preference | `pageSize` with `onPageSizeChange` |
| Enter or Escape in the search field does more, or a button uses its text | `search.onEnter`, `search.onEscape`, `afterSearch` on the toolbar (`Projects`, smart search) |
| A drawer opens with a search text | `search.initial` |
| Enter does something else with the text and must not search | `search.enterApplies: false` (`TicketingDashboard`, smart search) |
| The screen filters loaded rows itself, for several views at once | `search.onEveryKey` (`useProjectTaskFilters`) |
| One chip per chosen value | `chips` on the filter (`ticketListFilters`) |
| The list has a density setting | `density` on `ListFilterToolbar` |
| Saved views | `applyView` and `viewSaved`. `useOpenedListViews`, `loadInitialListView`, `listViewParam` and `keepSavedViewsInAddress` in `@alga-psa/list-views` read and write the view in the address (`Contacts`, `Projects`). The button is the [list view control](#list-view-control) |

The ticket list uses the same toolbar and definitions, but keeps its own page address and
loading. Do not copy that part for a new list.

The lint rule `ui-list-filter` counts hand-made search fields and clear buttons in files
that render a `DataTable`. It cannot see a dropdown that filters, or a filter bar in
another file than its table, so check those in review. The
[enforcement table](#how-the-rules-are-enforced) covers ceilings and exceptions, and the
[tracking document](../plans/2026-12-19-page-chrome-consolidation.md#list-filters) lists
the screens still to migrate.

## List view control

A list has one button for how it looks: saved views, columns and density. It is `ListViewMenu`
from `@alga-psa/list-views/components`, and it stands last in the filter row. Only a
[view switcher](#view-switcher) stands after it, on a page without a heading row for it, such as a
project's page. A list has no second button for any of these.

```tsx
const columns = useListColumns(INVOICE_LIST_COLUMNS, opened);       // optional
const listViews = useListViews({ adapter, live, onApply, … });

<ListFilterToolbar
  controller={list}
  end={<ListViewMenu id="invoices-view" controller={keepSavedViewsInAddress(listViews, list)} columns={columns} />}
/>
```

**The button** has the `Settings2` icon and shows the name of the applied view, or "Default view".
Without saved views it says "View". A dot before the name means the list has changed since the view
was saved, or, with no view applied, that it differs from the default view. Search text and the
page never count as a change. The default view keeps no column widths, because the table remembers
those per person, so a resized column counts only while a saved view is applied. Without saved views
the dot means that a column is hidden.

**The panel**, in this order:

| Part | Where | Shown when |
|---|---|---|
| Default view, "My views", "Shared views" | left | the list has saved views |
| Columns, with density in the heading line | right | the list has a column catalog |
| Display: what is on or off, such as a pinned header | right, under the columns | the screen passes `display` |
| "Save changes to …", "Discard changes" | across the bottom | something has changed |
| "Save as new view…" | across the bottom | the list has saved views |

Without saved views the display part takes the left side, beside the columns. With only one half the
panel is as wide as that half. In a narrow window the halves stand one under the other.

### Columns in the panel

- Shown columns come first, in table order. Hidden ones follow under "Hidden".
- The checkbox shows or hides a column, by click or Space.
- Each shown column has one handle: drag it, or focus it and press the up and down arrow keys. Focus
  stays on the handle, and a screen reader hears the new position.
- The column that names the record is `required`: listed and ticked, but it can't be hidden ("Always
  shown"). It moves like every other column, so another one can stand first.
- The checkbox column and the row menu are `fixed`: not listed. They stay at the two ends.
- The status columns of a board use the same rows. Their order belongs to the project, so the catalog
  is `fixedOrder`: checkboxes without handles. A status with a colour shows it as a dot (`color`).

### Two kinds of default

| Whose | Words | Who sets it |
|---|---|---|
| One person's: the view a list opens with | "My start view", "Set as my start view" | everyone, on the row of a view |
| A board's or everyone's: what "Default view" is | "This board's default", "Default for everyone" | an admin, under the "Default view" row |

Never write "default" alone, "my default" or "tenant default". Today only tickets have a default
for a board and for everyone (`defaults`).

### How a list joins

| The list has | Give the control |
|---|---|
| Saved views | `controller` from `useListViews`, with an adapter and a key in `LIST_VIEW_KEYS`. The adapter says what a view keeps, so the list needs no `DataTable` |
| A choice of columns | `columns` from `useListColumns` with a `ListColumnCatalog`. Spread `columns.value` into the table and the live state, and give `createTableListViewAdapter` the same catalog as `columnCatalog` |
| Density | `density`. Another size in the same steps, such as the column width of a board, takes a `label` |
| A choice of a few that is part of the look | `scale`, such as day, week or month |
| Settings that are on or off | `display` |

- A saved view stores column ids, so an id never changes.
- A column added after views were saved is `addedLater`: older views keep it hidden.
- Opening a view never rewrites it.
- If a list needs something the control lacks, add it to the control for every list.

**A screen without saved views** leaves out `controller`. A project's page does: its panel holds the
settings of the open view (Kanban, List or Timeline), and each is remembered for the person. On
Kanban that includes which status columns show. The switcher between the views stays outside, because it chooses the view and the button says how the view
looks. The operator decided on 2026-12-30 that this page gets no saved views: "No, just the current
buttons and remembering user's preference - the current".

The [tracking document](../plans/2026-12-19-page-chrome-consolidation.md#list-view-control) lists
the lists that could join.

### A list that remembers its filters

User activities remembers filters for the person (`kept`) and has saved views too. The operator
decided on 2026-12-30 what such a list opens with. The first that applies wins:

1. **A link**, for that visit: to a view, with filters, or to one record. Nothing is remembered until
   the person changes a filter.
2. **Filters the person left changed**, with the name of the view they came from and the dot.
3. **"My start view".**
4. **The list as it was left.** A view that was applied opens as it is saved now.

- Request rows only once this is decided, so a visit makes one request.
- Remember beside the filters which view was applied and whether they had left it
  (`activitiesAppliedListView`). Filters remembered before the list had views count as changed.
- Only filters are remembered. Columns, sort and page size come from the view, or last until the
  page is left. A page size chosen without a view stays a preference of the table.
- `useActivityListViews` is the example. The server page loads the views, but doesn't apply the start
  view: only the browser knows what was left.

## Dialogs and forms

Every form reads the same way: sections with their title at the left and their fields at the
right, one mark for a required field, one place for help and one for errors. The rules hold for
a dialog, a page and a settings screen. The operator chose the look on 2026-12-29 from five
designs built on real screens. The
[tracking document](../plans/2026-12-19-page-chrome-consolidation.md#dialogs-and-forms) shows
where to find the pictures, lists the forms still to migrate and names what is still open.

[Which piece draws what](#form-pieces) names the shared pieces and shows a form that uses them.

**Sections.** The title and one sentence stand at the left, the fields at the right, with a line
between two sections, as on [settings pages](#spacing-rules). The sentence says what the
section is for. Under 900 px of room the title and the sentence stand above the fields. A form
with only a few fields has no sections: it is one column of fields.

**Dialog width.** A dialog takes one of two steps. Do not give a dialog a width of its own.

| Step | Width | For |
|---|---|---|
| Ordinary, `Dialog` without a `width` | 768 px | A form without sections, such as Quick add ticket |
| With sections, `width="sections"` | 1,024 px | A form with sections, such as Edit contract |

A dialog with sections never keeps a narrower width, because its columns would stack on a
desktop window. They stack only when the window itself is too narrow.

**Label.** It stands above its field, also in a form whose placeholder says the same. A switch
or a checkbox comes first, with its label at its right.

**Required.** A star in the accent colour stands before the label. The field draws it. Do not
type a star into JSX or into a translation. A field that is not required has no mark.

**Help** stands behind an info icon after the label, in the shared `Tooltip`. Do not put a grey
sentence under a field.

**Errors.** The message stands under its field, in the shared style. It appears when the person
leaves the field. Pressing Save shows the messages of all fields at once. The message says what
to do: "Enter a contract name."

<a id="needs-attention"></a>
**After a failed save**, a red box says how many fields need attention and names each one:
"3 fields need attention", then "Contract name", "End date", "PO number". A name is a link that
takes the person to the field.

The box is pinned. It is in view at the moment Save fails, wherever the person had scrolled to:

- In a dialog it stays under the dialog's title while the body scrolls.
- On a page it stays under the page's heading row while the page scrolls.
- A field that is put right leaves the box. The box goes with the last one.

`Form` draws the box, so no screen places it. An error that belongs to no field, such as a lost
connection, is an `Alert` in the same place.

**Save can always be pressed**, also while a field is empty or wrong. It is off only while a save
runs. A greyed button does not say what is missing; the box does.

**Buttons** stand in the dialog's sticky `footer`, drawn by `FormActions`, with Cancel at the
left of the primary button. It reads "Save" for a new record and "Save changes" for an edit. See
[Save actions](#page-chrome). Extra buttons, such as "Save as draft" or "Save and open", stand at
the far left of the row, away from Cancel and Save.

**A dialog with nothing to save** has no button row. The X in its corner closes it.

**Titles.** "New \<thing\>" for a dialog that creates a record, "Edit \<thing\>" for one that changes
it. "Add \<thing\>" only attaches something that already exists. A title never says "Create" or "Add
new". Titles, labels and buttons are in [sentence case](#capitalisation).

**Headings in a dialog.** The dialog's name goes into `title`. A group of fields is a section, as
above. An alert takes `AlertTitle`. Do not write an `<h3>` or a card header inside a dialog.

**Sizes.** A form uses the [named steps](#spacing-rules) and nothing else: `field` between
fields, `label` between a label and its field, `title` between a section's title and its sentence,
`dialog-x` and `dialog-y` around the dialog's content. Controls are 34 px high.

**Dates and times** follow [Date and time fields](#date-and-time-fields), numbers follow
[Number fields](#number-fields).

**Rich text.** The text and the placeholder of an editor start on the same line as the text of the
inputs around it. The toolbar shows under the text while the person types. The look belongs to
the shared `TextEditor`. A screen never reaches into it with `.bn-editor` or `.editor-paper`.

<a id="forms-that-change"></a>
**Forms that change while they are filled in.** A field that depends on another choice appears
and disappears with it: Quick add ticket shows Contact and Location once a client is chosen. The
pinned box counts and names only the fields that are on the form at that moment. `Form` does this
by itself.

<a id="form-pieces"></a>
**Which piece draws what.** All of them are in `@alga-psa/ui/components`, the editor in
`@alga-psa/ui/editor`.

| Part | Piece |
|---|---|
| Label, star, help, error | `FormField` around any shared control. The control finds its label and messages by itself: pass no `htmlFor`, no `aria-*` and no `label` to it |
| Switch or checkbox | `FormField` with `layout="inline"` |
| A doubt that does not stop a save | `warnings` of `FormField` |
| The form, the pinned box, an error that belongs to no field | `Form`. Its `error` takes the last one |
| Section | `FormSection` with `title` and `description` |
| Two or three fields beside each other | `FormRow`, for three with `columns={3}` |
| Dialog width | `Dialog` without a `width`, or with `width="sections"`. No width class |
| Buttons | `FormActions` in `footer`, linked to the form by `form`. Extra buttons go into `extra` |
| Dialog without a button row | `Dialog` without `footer`. It draws the X |
| Editor | `TextEditor`. Inside a `FormField` it takes the look of a field, everywhere else that of a writing surface |

```tsx
<Dialog
  isOpen={isOpen}
  onClose={onClose}
  title={location ? t('locations.edit') : t('locations.new')}
  footer={
    <FormActions
      id="location"
      form="location-form"
      mode={location ? 'edit' : 'create'}
      isSaving={isSaving}
      onCancel={onClose}
    />
  }
>
  <Form id="location-form" onSubmit={save} error={saveError}>
    <FormField
      label={t('locations.name')}
      required
      help={t('locations.nameHelp')}
      error={name.trim() ? null : t('locations.nameMissing')}
    >
      <Input id="location-name" value={name} onChange={(event) => setName(event.target.value)} />
    </FormField>
  </Form>
</Dialog>
```

- **Pass an error as long as it is true.** Work it out from the current value; do not keep it in
  a state. `Form` decides when it shows, and `onSubmit` runs only when no field has one.
- **A button that saves in another way**, such as "Save as draft", asks the form first:
  `formRef.current?.check()`. It returns true when every field is right and otherwise shows the box.
- **An error of a field that only the server finds** opens the box in the same way: put it on the
  field, inside `flushSync`, then call `check()`. An error that belongs to no field goes into `error`.
- **A control that is not in `@alga-psa/ui`**, or a group of controls with labels of their own,
  goes into a `FormFieldBoundary` inside the field. The frame then names it as a group.
- **A form inside another form** takes `nested`, because HTML allows no form in a form.
- **The two looks of the editor.** In a field its text starts where the text of an `Input` starts,
  the toolbar shows under it, and there is no drag handle or plus sign at the left of a line. On a
  writing surface (a comment, the description on the ticket page, a document) both stay. The
  editor sees by itself where it stands. A screen has no switch for it.

Older screens still use `label`, `required` and `error` of a control. These draw the same label,
star and message, but show the error as soon as it is passed and are not named in the box. The
form at `/msp/test/ui-kit`, "Form with sections", shows every control in the frame.

Six lint rules and a label check hold the hand-made parts at today's count. The
[enforcement table](#how-the-rules-are-enforced) names them. They cannot see everything, so check
these in review: a heading or a footer that another file draws, an error whose name and guard
never say "error", and a message in a table cell.

## Number fields

Every number is entered through one of two shared controls: `NumericInput`
(`@alga-psa/ui/components/NumericInput`), or `CurrencyInput` for money. Both keep the text
the user types. Neither uses `type="number"`, which cannot hold "1,5" or a half-typed number.

**A number field can always be emptied.** While the user types, nothing is put back,
rounded or rewritten. The text is tidied when the field is left (Enter counts as leaving):
"01.50" becomes "1.5", a number outside the bounds becomes the nearest bound, and a
whole-number field cuts a fraction ("1.5" becomes 1, never 15). A whole-number field never
ends up with decimals, whether the number is typed, pasted or stepped with the arrow keys.

**Scrolling never changes a number**, whether the field is focused or not: the page scrolls
as it does anywhere else. The controls see to it. Do not add a wheel handler, a blur on
wheel, or CSS that hides browser arrows to a screen.

**An empty field has one of three outcomes.** Choose one per field. Never save a 0 that
the user did not type and cannot see.

| Outcome | When | In code | Examples |
|---|---|---|---|
| It stays empty | The value is optional | State is `number \| undefined`; "nothing" is not 0 | Estimated hours, budgeted hours, max appointments per day |
| Saving asks for a value | The value is required and has no obvious default | Same state; the form's usual required message, or Save is off | Quantity to reserve, day of the month |
| The default, or the last value, comes back when the field is left | There is one sensible value | `onChange={(value) => setDays(value ?? 1)}`; ignoring `undefined` keeps the last number typed | Quantity 1 on a material, display order 0, recurrence interval |

**A value that overrides another one is removed when its field is emptied**, so that the original
applies and shows again. Do not ignore `undefined` there: `onChange` runs on every key, so 120
backspaced to empty would leave the override at 1. For the same reason, a condition that shows or
hides the field must not depend only on the number in it: the field would vanish while it is typed.

Estimated hours on a project task are optional but stored as 0 minutes: an empty field
saves 0, and a stored 0 shows as an empty field.

**One way to show each kind.**

| Kind | Control | Decimals |
|---|---|---|
| Hours | `NumericInput` | Up to 2, not padded: 1.5, not 1.50 |
| Minutes, days, quantities, counts, order | `NumericInput` with `maxDecimals={0}` | None |
| Percent | `NumericInput` | Up to 2, not padded |
| Money | `CurrencyInput` with the row's `currencyCode`; without it, the tenant's currency | The currency's own, padded: 1.50 |

**Decimals follow what is stored.** If the column keeps more decimals than the table says,
the field accepts as many, so a stored number is never shown rounded: `maxDecimals={4}` on a
tax rate, `{3}` on a multiplier. If it keeps none, use `maxDecimals={0}`. A field whose
number has no fixed scale, such as a workflow input, takes `maxDecimals={20}`.

**Converting units is the screen's job.** The controls hold the number the user reads: hours,
or 12.50 in the currency's major unit. A screen that stores minutes or cents converts in its
own `value` and `onChange`, and keeps doing it the way its save path expects.

- **Decimal sign.** Both controls show the one of the user's language and read both: "1,5"
  typed in English is 1.5, and "22.50" typed in French is 22.5. Only a separator that groups
  thousands is skipped, so "1,500" in English and "1.500" in German are 1500.
- **Thousands** are not grouped in `NumericInput`. `CurrencyInput` groups them only while it
  is not focused, so that deleting a digit cannot turn a group sign into a decimal sign.
- **Alignment.** Left in a form, right in a table column of numbers.
- **Width in a table.** A table cell shrinks to its content, and an input has none to hold it
  open: give the field a smallest width, `containerClassName="min-w-32"` for money and
  `"min-w-20"` for a quantity. The currency sign and the padding alone take 46 px.
  When a click turns a cell into a field, bring the field into view: the wider table may
  scroll sideways, and `select()` does not scroll to it.
- **Unit.** Say it once: in the label ("Duration (days)") or beside the field with `unit`.
- **Placeholder.** A field without a value shows a grey 0, which the control draws itself.
  Pass words only when empty does not mean zero: "No limit", "No start date".
- **Bounds and step** go to the control as `min`, `max` and `step`, not into `onChange`.
  In billing, give the control a limit only where saving already refuses a number outside it:
  otherwise the field would change an amount that is valid today.
  With `min` at 0 or above, the field does not take a minus sign.
- **No arrows in the field.** The up and down arrow keys of the keyboard change the number by
  `step` (1 unless set). `CurrencyInput` has no step. Separate − and + buttons beside a
  quantity are fine.

## Date and time fields

Every day and time is entered through one family of shared controls. They look, type and open the
same way. The browser's own fields (`type="date"`, `datetime-local`, `time`, `month`, `week`) are
not used: each browser draws them differently, and they ignore the country's date format.

| What is entered | Control (`@alga-psa/ui/components/…`) | Value |
|---|---|---|
| A day | `DatePicker` | `Date`, local midnight |
| A day with a time | `DateTimePicker` | `Date` |
| A time without a day | `TimePicker` | `"HH:mm"` |
| A month | `MonthSelect` | `"yyyy-MM"` |
| A period in a list's filters | `dateRangeFilter` of [`ListFilterToolbar`](#list-filters) | See there |
| A period elsewhere, as one filter | `DateRangePicker`, or `StringDateRangePicker` for `yyyy-MM-dd` text | Two ends, either may be open |

**Placeholder.** A field with a visible label shows only the shape to type: "mm/dd/yyyy",
"h:mm am". The control draws it itself, in the reader's language and the country's order, so pass
no `placeholder`. Pass words in two cases only:

- Empty means something: "No end date", "Ongoing", "No time", "No due date".
- A list filter has no label above it: "From date".

Where nothing on the screen is tied to the field with `htmlFor` or `FormField`, name it for screen
readers with `label`, not with the placeholder. "Select date" says nothing the icon does not.

**Emptying.** `clearable` adds the cross, and deleting the text then empties the value too. Use it
wherever the value is optional, and on both ends of a period. Without it, an emptied field shows its
last value again when it is left. A date with a time has one cross for both.

**Typing.** Every field takes typed text, and commits it when the field is left or on Enter; Enter
does not submit the form then. Text that is no date keeps the old value and shows a message. A day
outside `minDate` and `maxDate` becomes the nearest one inside. The up and down arrow keys move by a day or a time step.

**Times** are offered every 15 minutes. Any minute can be typed.

**Language and country.** The country sets the order of day, month and year and the 12- or 24-hour
clock. The display language sets the names of months, the letters of the placeholder and the first
day of the week. A screen sets none of these.

**Look.** Fields are 34 px high like all [controls](#dialogs-and-forms), with the calendar or clock
icon at the right edge and the cross before it. A field too narrow for both and a whole date shows
the date and the cross, without the icon. A click or tap in the text opens the panel, also right after
a pick. Set only the width. On a phone the calendar stands
above the times, and the panel never grows past the screen.

**Values kept as text.** Convert with `dateFromString` and `dateToString`
(`@alga-psa/ui/lib/dateInput`), or `dateTimeFromString` and `dateTimeToString`. They work in local
time. `new Date('2026-09-01')` and `date.toISOString().slice(0, 10)` go through UTC and can move
the day by one.

## Tick boxes, radios and switches

| The control | Use |
|---|---|
| One setting, saved the moment it is clicked | `Switch` |
| Yes or no in a form with a Save button, a confirmation, or any number of choices from a list | `Checkbox` |
| One choice from a short list | `RadioGroup` |
| One choice where each option is a table row, a card, or a label with a field beside it | `Radio`, from the same file as `RadioGroup` |

All of them are in `@alga-psa/ui/components`. They have the accent colour, one size and one focus
ring. Never write `<input type="checkbox">` or `<input type="radio">`: the browser draws those in
its own blue.

- The control comes first, with its label at its right and `toolbar` between them. Pass `label`, or put the
  control inside your own `<label>` when the label holds more than text.
- A control without a visible label, as in a table, takes an `aria-label`.
- Every `Radio` of one choice has the same `name`, so that the arrow keys move between them.
- `indeterminate` on a `Checkbox` shows that some of a list is ticked.
- `size="sm"` is for dense panels.
- A control that saves at once in one mode and waits for Save in another is a `Checkbox` in both.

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
again with a capital: `Create + View client`, `Click "Add status" to start`.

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
  + "Schedule a visit"; "No documents yet" + "Add document"; "Nothing yet.
  The ticket was opened {date}."
- Prefer product terms over cleverness: "Documents" not "Files",
  "Waiting on us" / "Waiting on client" for response state.
- Separate inline facts with a middle dot (`·`): `1.2 MB`, `Jul 4 · done`,
  `2h · 1h 30m billable`.

## Checklist for a new tile/panel

- [ ] Uses `BentoTile` (or matches its surface exactly) with `p-tile`, `min-w-0`
- [ ] Title `text-sm font-semibold`, `h-4 w-4` primary icon
- [ ] Body type from the scale above — nothing larger than `text-sm` except
      hero numerals/timers
- [ ] Meta right-aligned, `text-xs`, `flex-shrink-0`
- [ ] Truncation-safe at 280–320px tile width (right-rail span)
- [ ] Loading skeleton, visible error state, empty state with action
- [ ] One compact header action max; heavy flows go to a Dialog
- [ ] Both themes verified (see theming.md)
