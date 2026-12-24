# Ticket description: keep 'Show less' reachable while expanded

## Problem

On a long ticket description in Grid view, 'Show more' expands the description to full height and places 'Show less' below the body, so collapsing requires scrolling to the end of the expanded description.

## Findings

- Grid view: `packages/tickets/src/components/ticket/bento/BentoHero.tsx` (~lines 1282-1305) renders the description body with collapsed class `max-h-40 overflow-hidden` and, when expanded, drops the cap entirely; the Show less button sits after the body.
- Entry view: `packages/tickets/src/components/ticket/TicketInfo.tsx` renders the full description with `RichTextViewer` and has no expand/collapse control, so it is already consistent (nothing to collapse).
- No other ticket description expand/collapse surface was found.

## Design

- In `BentoHero.tsx` keep collapsed state as `max-h-40 overflow-hidden`.
- In expanded state bound the body to a viewport-relative scroll box: `max-h-[60vh] overflow-y-auto overscroll-contain pr-1`. The existing 'Show less' toggle then remains directly below the box and visible without page scrolling; all content stays reachable by scrolling inside the box.
- Keep the existing button id (`` `${id}-description-expand` ``), label handling and the email-view switcher; add `aria-expanded` to the button for accessibility.
- No new sticky overlay, no change to Entry view, no persistence or layout restructuring.

## Verification

- Component test covering expanded long description: body carries the bounded scroll classes and the Show less button stays rendered adjacent to it while `aria-expanded=true`.
- Existing BentoTimelineTile/BentoHero tests pass; manual check in Grid view with a long description.
