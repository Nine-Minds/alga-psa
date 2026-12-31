/**
 * The frame every overlay shares: dialogs, wizards and drawers. One padding (`dialog-x`, `dialog-y`),
 * one title bar, one row of buttons. The rules are in docs/ui/design_guidelines.md
 * ("Dialogs and drawers").
 */

// The close button stands on the title's line; the title's right padding leaves it room.
export const OVERLAY_TITLE_BOX = 'pl-dialog-x pr-12 py-dialog-y';
export const OVERLAY_TITLE = 'text-xl font-semibold break-words';
export const OVERLAY_LINE = 'border-[rgb(var(--color-border-100))]';
export const OVERLAY_BODY = 'px-dialog-x py-dialog-y flex-1 min-h-0';
// A row that a screen wraps in a box of its own fills the footer and adds no gap to it.
export const OVERLAY_FOOTER = `[&>div:only-child]:mt-0 [&>div:only-child]:w-full flex flex-shrink-0 flex-wrap justify-end gap-toolbar border-t ${OVERLAY_LINE} bg-[rgb(var(--color-card))] px-dialog-x py-dialog-y`;
/**
 * The same row for buttons that must stand inside the content, such as in a `<form>`: it sticks to the
 * bottom of the scroll area, as wide as the panel. The scroll area carries the padding, and a sticky
 * box stops at that padding, so the row is offset by it (`-bottom-dialog-y`): content must not show
 * under the row. The bottom margin is important because a `space-y-*` parent resets it.
 */
export const OVERLAY_FOOTER_IN_BODY = `sticky -bottom-dialog-y z-10 -mx-dialog-x !-mb-dialog-y border-t ${OVERLAY_LINE} bg-[rgb(var(--color-card))] px-dialog-x py-dialog-y`;
export const OVERLAY_CLOSE =
  'absolute text-muted-foreground hover:text-[rgb(var(--color-text-600))] focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 rounded z-10';
export const OVERLAY_CLOSE_BESIDE_TITLE = 'top-[1.125rem] right-dialog-x';
export const OVERLAY_CLOSE_ALONE = 'top-2 right-2';
