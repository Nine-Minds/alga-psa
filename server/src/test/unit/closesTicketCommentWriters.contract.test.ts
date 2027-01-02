import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * `metadata.closes_ticket` suppresses a comment's own email, because the Ticket Closed email
 * carries that comment instead: its text, its files, its inline images and its one-off Cc/Bcc.
 * The close email only knows which comment that is from `closingCommentIds` on the close event,
 * so a writer that flags a comment and never names it leaves the comment with no message at all.
 * A new writer that skips the field fails this test.
 */
const repoRoot = path.resolve(__dirname, '../../../..');
const ROOTS = ['packages', 'shared', 'server/src', 'ee/packages'];
const NAMES_THE_COMMENT = 'closingCommentIds';

/** Writes the flag: either the stored metadata itself or the action argument that stores it. */
const FLAG_WRITE = /\bcloses_?[tT]icket:\s*true\b/;

// Writers that flag a comment without naming it on a close event, with the reason.
const EXEMPT: Record<string, string> = {};

function walk(dir: string, out: string[]) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.|\.d\.ts$/.test(entry.name)) out.push(full);
  }
}

describe('comments flagged as closing a ticket are named on the close event', () => {
  it('every writer of closes_ticket also passes closingCommentIds', () => {
    const files: string[] = [];
    for (const root of ROOTS) walk(path.join(repoRoot, root), files);

    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(repoRoot, file);
      if (EXEMPT[rel]) continue;
      const src = fs.readFileSync(file, 'utf8');
      if (!FLAG_WRITE.test(src)) continue;
      if (rel === 'packages/tickets/src/actions/ticketActions.ts' && !src.includes(NAMES_THE_COMMENT)) {
        const core = fs.readFileSync(path.join(repoRoot, 'packages/tickets/src/actions/optimizedTicketActions.ts'), 'utf8');
        const forwardsResolutionId = /const writeResolution = [\s\S]*closesTicket: true,[\s\S]*return resolution\?\.comment_id;[\s\S]*await updateTicketInTransaction\([\s\S]*undefined, undefined, writeResolution,/.test(src);
        const namesResolution = /const closingCommentId = await writeClosingComment\?\.\(\);[\s\S]*const closingCommentIds = closingCommentId \? \[closingCommentId\][\s\S]*closingCommentIds,/.test(core);
        if (forwardsResolutionId && namesResolution) continue;
      }
      if (!src.includes(NAMES_THE_COMMENT)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});
