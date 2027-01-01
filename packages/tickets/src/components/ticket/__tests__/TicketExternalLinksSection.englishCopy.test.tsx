// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom/vitest" />
/** The dialog reads its explanations from the English locale file, not from the fallbacks in the code. */
import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const t = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t }) }));
vi.mock('../../../actions/externalLinks/externalLinkActions', () => ({ listExternalSystems: vi.fn(async () => []) }));

import { TicketExternalLinksSection } from '../TicketExternalLinksSection';

beforeAll(() => {
  const file = path.resolve(__dirname, '../../../../../../server/public/locales/en/features/tickets.json');
  const messages = JSON.parse(readFileSync(file, 'utf8'));
  // A key the locale lacks shows as the key.
  t.mockImplementation((key: string) => key.split('.').reduce((value: any, part) => value?.[part], messages) ?? key);
  // Radix Select asks for these, which jsdom lacks.
  Object.assign(Element.prototype, {
    hasPointerCapture: () => false, setPointerCapture: () => undefined, releasePointerCapture: () => undefined, scrollIntoView: () => undefined,
  });
});

it('explains in the dialog what a link does and what each relationship means', async () => {
  const user = userEvent.setup();
  render(<TicketExternalLinksSection id="links" ticketId="t1" initialLinks={[]} />);
  await user.click(document.getElementById('links-add-button')!);

  expect(screen.getByText('Adding a link does not sync data between systems.')).toBeInTheDocument();
  for (const [relationship, description] of [
    ['Reference', 'Supporting information for this ticket.'],
    ['Mirror', 'Another record tracking the same work as this ticket.'],
    ['Origin', 'Where this ticket started. Each ticket can have one origin link, which sets its origin badge.'],
  ]) {
    await user.click(document.getElementById('links-relationship')!);
    await user.click(screen.getByRole('option', { name: relationship }));
    expect(screen.getByText(description)).toBeInTheDocument();
  }
});
