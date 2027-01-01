# UI sweep

Opens every route and measures its controls and edges in a real browser. Lint reads one file at a
time; this finds what only shows when the parts stand together.

It reports, at 1440 px:

- a default button or field that is not 34 px high
- content closer to the side menu than the page edge, and a top bar that is not 55 px
- a page wider than the window, so that it scrolls sideways or is cut off (from 1024 px up; not behind a dialog)
- neighbouring controls less than 8 px apart, or with different heights or tops
- a measure of the side menu that differs between the MSP app and the client portal

Then it opens each tab and each view that a side menu picks by `?tab=`, clicks each button with a plus
icon, and measures what opens: a dialog, a drawer, one more row.

## Run it

Use a server and a database of your own. The sweep clicks "New" and "Add" buttons, so it can leave
records behind. It refuses the default development port. The browser is headless.

```sh
UI_SWEEP_MSP_EMAIL=… UI_SWEEP_MSP_PASSWORD=… \
UI_SWEEP_PORTAL_EMAIL=… UI_SWEEP_PORTAL_PASSWORD=… UI_SWEEP_PORTAL_TENANT=<tenant id> \
node tools/ui-sweep/measure-routes.mjs --base-url http://localhost:3999 --out /tmp/ui-sweep.md
```

| Option | Meaning |
|---|---|
| `--only '^/msp/billing'` | Only the routes that match |
| `--params file.json` | Records for dynamic routes, such as `{"/msp/tickets/[id]": "<ticket id>"}` |
| `--no-states` | Skip the second look at the tabs and behind the "New" and "Add" buttons |
| `--width 1024` | Another window width |
| `--dark` | The dark theme. The people who sign in have the theme "System" |
| `--screenshots dir` | A picture of each route |

Dynamic routes come last and take the first link to a record that a list showed. Routes that no
link leads to need `--params`; the report lists the ones it could not open. The exit code is 1
when there are defects, when a page or a sign-in failed, and when nothing was measured. A full run takes
about 25 minutes with four of them side by side (`--only`), and the development server needs 50 GB of
memory and 50 GB of disk for it.

What lies over a page (an open popover, a pinned footer) is measured apart from what it covers.
Underlined tabs may touch, a switch has a height of its own, and a bordered box of buttons is one
control.

What the two calendar pages and `/msp/test/ui-kit` report is meant; the report lists it apart
(`KEPT` in `routes.mjs`).

The measures are in `measure-page.mjs`. The values come from
[Sizes and spacing](../../docs/ui/design_guidelines.md#sizes-and-spacing); change them together.
