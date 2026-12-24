# Analysis: ticket slide-out drawer layout and opening tickets in a new tab or pop-out

Ticket: alga-2026-0003303 (analysis/design review; no default click behavior or drawer layout change is decided here except the layout fix recommendation).

## Questions and findings

### 1. What is the layout problem, and is it a bug in the drawer or in the ticket content?
The ticket content is the Entry layout rendered inside a narrow drawer. `packages/ui/src/components/Drawer.tsx:83-85` gives an unsized drawer `w-fit max-w-[60vw]`. The client ticket drawer renders `TicketDetails` with a fixed `24rem` (384px) properties column (`packages/tickets/src/components/ticket/TicketDetails.tsx:5168`). At a 60vw drawer the properties column takes about half of a laptop-width drawer and leaves the main ticket column too narrow, so the ticket body is compressed. The grey header band is the `TicketDetails` app-ground background inside the drawer's `p-6` padding, not a content defect. This is a sizing/responsive-layout defect in the drawer presentation of the ticket, not broken ticket data.

### 2. How wide is the drawer at laptop, 1440p, and 4K, and how much of the ticket is usable?
The drawer is at most 60% of viewport width, and the main column is roughly `0.60 * viewport - 384px - padding/gaps`.
- Laptop (1280px): 768px drawer, ~330-380px main column.
- 1440p (1440px CSS): 864px drawer, ~430-480px main column.
- 4K at 100% scaling (3840px): 2304px drawer so it is roomy; at common OS scaling/effective CSS widths it collapses toward the 1440p/laptop case.
In every case the fixed 384px properties column is the main cause of compression on laptop and 1440p widths.

### 3. Which screens open tickets in a drawer today, and can users reach the full ticket page?
- Client-page ticket lists (including `Clients > Ticket history`) open the shared drawer on an ordinary title click (`MspClientTickets`).
- `TicketingDashboard` (main Tickets list) opens the full ticket page.
- `packages/tickets/src/lib/ticket-columns.tsx:276-302` uses real `<Link href="/msp/tickets/{id}">` titles; `onClick` returns early on Cmd/Ctrl (`:280`, `:298`), so Cmd/Ctrl-click opens a new tab from any list. Middle-click also opens a new tab.
- In the drawer header, the `#ticket-popout-button` "Open in new tab" button renders when `isInDrawer` (`TicketDetails.tsx:4399-4411`); its handler is `window.open('/msp/tickets/{id}', '_blank')` (`TicketDetails.tsx:3590-3594`).
So a full-page path and new-tab path already exist; discovery of them is the gap.

### 4. How do DeskDay, Zendesk, Autotask, and HaloPSA handle opening a ticket from a list?
Per the customer report and common PSA/helpdesk convention, these products open a ticket as a full page or a wide, resizable ticket view rather than a fixed 60vw drawer. Exact current behaviour for each vendor was not verified against their live products in this review; verify before citing specifics externally.

### 5. Does this connect to Entry vs Grid switching?
The customer's "same in Entry and Grid" most likely refers to the ticket's own Entry/Grid layout toggle inside the ticket (`TicketDetails.tsx:4397`), not to how a list opens tickets: the drawer is used regardless of the ticket's internal layout, so the compression appears in both. His unanswered 2026-11-13 question about what he gets from each view is still open and should be answered by him before changing default open behaviour.

## Recommendation
1. Fix the drawer layout now (the clear defect): pass an explicit, larger width for the ticket drawer from `TicketDetails` (same pattern as the activity-log drawer's `width="clamp(...)"`), e.g. `clamp(52rem, 90vw, 84rem)`, and make the properties column responsive — `clamp(240px, 28%, 24rem)` (or stack it below the main column) below ~1100px width, instead of the fixed 384px.
2. Keep the existing open behaviour (drawer on client pages, full page from the main Tickets list) and existing new-tab affordances (Cmd/Ctrl-click, middle-click, header "Open in new tab"). Make the header button label/location obvious; no default click-behaviour change yet.
3. Treat a user preference for "open tickets in new tab/pop-out from lists" as a separate product decision after the customer answers the Entry-vs-Grid question.

## Deliberately not doing
- No change to default click behaviour or new preference framework.
- No change to the shared `Drawer` default 60vw cap for other drawers (use an explicit width prop only for the ticket drawer).
- No competitor parity work.

## Verification / risks
- Visual check at 1280, 1440, 1920 and 3840 CSS widths: ticket main column reads comfortably, properties column stacks or shrinks, and drawer content no longer looks compressed.
- Existing drawer/TicketDetails tests pass; modifier-click and "Open in new tab" still navigate to the full ticket page.
- Risk: wide drawer may cover more of the client list; cap with vw and keep close/Escape behaviour.
