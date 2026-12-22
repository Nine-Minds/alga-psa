import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TICKET_DRAWER_WIDTH } from './ticketDrawer';

describe('ticket drawer sizing', () => {
  it('uses a wider-than-default clamped drawer width that never exceeds the window', () => {
    expect(TICKET_DRAWER_WIDTH).toBe('min(100vw, clamp(52rem, 90vw, 84rem))');
  });

  it('keeps the drawer properties column class literal in TicketDetails so Tailwind generates it', () => {
    const source = readFileSync(join(__dirname, '../components/ticket/TicketDetails.tsx'), 'utf8');
    expect(source).toContain(
      'isInDrawer ? "w-[clamp(240px,28%,24rem)] shrink-0" : "w-1/4 min-w-[min(100%,18rem)] shrink-0"'
    );
  });
});
