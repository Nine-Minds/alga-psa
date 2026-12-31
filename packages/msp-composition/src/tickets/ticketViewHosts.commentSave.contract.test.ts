/* @vitest-environment node */

/**
 * "Post a comment, optionally with a status after posting" has one
 * implementation: `useAddTicketComment`, one server call that writes the comment
 * and the status on the same transaction. The ticket page reaches it through
 * `TicketDetailsContainer`; every drawer host here reaches it through
 * `TicketDetails`' own default, by supplying no handler of its own.
 *
 * Behaviour is driven by
 * `tickets/src/components/ticket/__tests__/TicketDetails.defaultCommentSave.test.tsx`
 * (a host with no handler writes comment + status in one call). What a render
 * cannot see is a host growing its own second copy of that handler, which is
 * what this structure pin is for: a host that passes `onAddComment` is a host
 * whose replies could go back to two writes, and whose customer email would then
 * carry the status the ticket held before the reply.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '..');

/** Every file in this package that renders the full ticket view. */
function ticketViewHosts(): string[] {
  const hosts: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
      const source = fs.readFileSync(full, 'utf8');
      if (/<TicketDetails[\s/>]/.test(source)) {
        hosts.push(path.relative(SRC, full));
      }
    }
  };
  walk(SRC);
  return hosts.sort();
}

describe('MSP hosts of the ticket view', () => {
  const hosts = ticketViewHosts();

  it('finds the drawer hosts that render the ticket view', () => {
    // Guards the pin below against silently matching nothing; a new host is
    // expected to appear here and is covered by the same rule.
    expect(hosts).toEqual([
      'assets/MspAssetCrossFeatureProvider.tsx',
      'clients/MspClientTickets.tsx',
      'clients/MspContactTickets.tsx',
      'clients/useTicketDetailsDrawer.tsx',
      'projects/useTicketIntegrationValue.tsx',
      'scheduling/MspSchedulingCrossFeatureProvider.tsx',
      'workflows/MspActivityCrossFeatureProvider.tsx',
    ]);
  });

  it.each(ticketViewHosts())('%s keeps the one-step comment save instead of its own handler', (host) => {
    const source = fs.readFileSync(path.resolve(SRC, host), 'utf8');

    expect(source).not.toMatch(/onAddComment\s*=/);
    expect(source).not.toContain('addTicketCommentWithCache');
  });
});
