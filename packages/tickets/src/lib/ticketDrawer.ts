/**
 * Width used when a ticket is shown inside the slide-out drawer from client or
 * contact screens. Wider than the shared Drawer default (fit-content, max 60vw)
 * so the ticket's main column and properties column are not squashed.
 * min(100vw, ...) keeps the drawer inside windows narrower than the 52rem floor.
 */
export const TICKET_DRAWER_WIDTH = 'min(100vw, clamp(52rem, 90vw, 84rem))';
