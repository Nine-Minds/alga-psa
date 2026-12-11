import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The softphone link (#alga-2026-0003510): `/msp/call?number=…`.
 *
 * Two properties have to hold for a link a phone system opens unattended:
 * it is behind sign-in (and comes back to the same call afterwards), and a GET
 * creates nothing at all. Both are structural, so they are asserted against
 * the route and the middleware rather than mocked.
 */

const repoRoot = path.resolve(__dirname, '../../../../..');
const routeSource = fs.readFileSync(
  path.join(repoRoot, 'server/src/app/msp/call/page.tsx'),
  'utf8',
);
const middlewareSource = fs.readFileSync(path.join(repoRoot, 'server/src/middleware.ts'), 'utf8');
const formSource = fs.readFileSync(
  path.join(repoRoot, 'server/src/components/telephony/QuickCallTicketForm.tsx'),
  'utf8',
);

describe('/msp/call', () => {
  it('lives under the msp segment, so the layout and middleware enforce sign-in', () => {
    expect(fs.existsSync(path.join(repoRoot, 'server/src/app/msp/call/page.tsx'))).toBe(true);
    // The msp layout redirects a sessionless render; the page keeps its own
    // guard for a session that vanishes mid-render.
    expect(routeSource).toContain('getSession');
    expect(routeSource).toContain('quick-call-no-session');
  });

  it('is not listed as a public route, and sign-in returns to the same call', () => {
    expect(middlewareSource).not.toContain("'/msp/call'");
    // The callback carries the query, so the technician lands back on this call.
    expect(middlewareSource).toContain(
      "const callbackUrl = request.nextUrl.pathname + (request.nextUrl.search || '');",
    );
  });

  it('only reads: no claim, ticket, interaction or contact is written on a GET', () => {
    for (const writer of [
      'openCallTicketClaim',
      'openQuickCallClaim',
      'addTicket',
      'saveTimeEntry',
      'createInteractionRecord',
      'ingestCanonicalCall',
      'updateContact',
      'insert(',
    ]) {
      expect(routeSource).not.toContain(writer);
    }
    // What it does instead: resolve, scope, prefill.
    expect(routeSource).toContain('matchCallParty');
    expect(routeSource).toContain('resolveReadableScope');
    expect(routeSource).toContain('parseQuickCallNumber');
  });

  it('the form it renders claims the call only when the technician asked for the screen', () => {
    // A claim is a row, and for a link carrying a call id it also defers that
    // call's automatic ticket — so rendering the form from a bare link must not
    // write one either. The card's "New ticket" sets `claim=1`; everything else
    // waits for the first keystroke (`touch` → `ensureClaim`).
    expect(routeSource).toContain('claimOnOpen={quickCallClaimsOnOpen(first(params.claim))}');
    expect(formSource).toContain('if (!claimOnOpen) return;');
    expect(formSource).toContain('const touch = () => {');
    // The only unconditional claim is inside save, where a write is the point.
    const mountEffect = formSource.slice(
      formSource.indexOf('React.useEffect(() => {\n    if (!claimOnOpen)'),
      formSource.indexOf('const touch'),
    );
    expect(mountEffect).toContain('void ensureClaim();');
  });

  it('refuses to name a caller the technician may not see', () => {
    // Who the screen is about — and the rule that a party out of the read
    // scope is not named at all — lives in resolveQuickCallParty, which has
    // its own tests in packages/telephony. The route must ask it, and hand it
    // the ids the card corrected the caller with, or the screen would prefill
    // the number match the technician just rejected.
    expect(routeSource).toContain('resolveQuickCallParty({');
    expect(routeSource).toContain('explicitContactId,');
    expect(routeSource).toContain('explicitClientId,');
    expect(routeSource).toContain('restricted=');
  });

  it('enforces ticket-create permission before it offers the form', () => {
    expect(routeSource).toContain("hasPermission(user as any, 'ticket', 'create', knex)");
    expect(routeSource).toContain('quick-call-forbidden');
  });

  it('renders the time section only for a technician who may log time', () => {
    expect(routeSource).toContain("hasPermission(user as any, 'time_entry', 'create', knex)");
    expect(routeSource).toContain('canLogTime={canLogTime}');
  });

  it('hands an unresolved number to the picker rather than guessing', () => {
    expect(routeSource).toContain('QuickCallPartyPicker');
    expect(routeSource).toContain('candidates={candidates}');
  });
});
