/**
 * Which set of sizes a page gets: `data-ui-density` on `<html>`, read by the
 * variables in server/src/app/globals.css. See "Sizes and spacing" in
 * docs/ui/design_guidelines.md.
 */
export type UiDensity = 'compact' | 'comfortable';

const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';

/**
 * The MSP pages whose own spacing reads the named steps. A page joins this list
 * when its spacing is reworked, never before: smaller controls in unchanged gaps
 * look emptier, not tighter.
 */
const COMPACT_PAGES: readonly RegExp[] = [
  /^\/msp\/tickets\/?$/,
  new RegExp(`^/msp/tickets/${ID}/?$`, 'i'),
  /^\/msp\/clients\/?$/,
  /^\/msp\/settings\/billing\/?$/,
];

/** Dialog routes that open over the page the user is on; that page keeps its set. */
const DIALOG_ROUTES = /^\/msp\/(?:create-[a-z]+|tickets\/(?:bulk-[a-z-]+|import|export))\/?$/;

export function resolveUiDensity(pathname: string, current?: UiDensity): UiDensity {
  if (current && DIALOG_ROUTES.test(pathname)) return current;
  return COMPACT_PAGES.some((page) => page.test(pathname)) ? 'compact' : 'comfortable';
}
