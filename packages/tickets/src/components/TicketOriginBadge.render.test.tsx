import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TICKET_ORIGINS } from '@alga-psa/types';
import TicketOriginBadge from './TicketOriginBadge';

describe('TicketOriginBadge render contract', () => {
  it('T040: renders Created internally label and data attribute for internal', () => {
    const html = renderToStaticMarkup(
      <TicketOriginBadge origin={TICKET_ORIGINS.INTERNAL} />
    );

    expect(html).toContain('Created internally');
    expect(html).toContain('data-ticket-origin="internal"');
  });

  it('T041: renders Created via client portal label and data attribute for client_portal', () => {
    const html = renderToStaticMarkup(
      <TicketOriginBadge origin={TICKET_ORIGINS.CLIENT_PORTAL} />
    );

    expect(html).toContain('Created via client portal');
    expect(html).toContain('data-ticket-origin="client_portal"');
  });

  it('T042: renders Created via inbound email label and data attribute for inbound_email', () => {
    const html = renderToStaticMarkup(
      <TicketOriginBadge origin={TICKET_ORIGINS.INBOUND_EMAIL} />
    );

    expect(html).toContain('Created via inbound email');
    expect(html).toContain('data-ticket-origin="inbound_email"');
  });

  it('T043: renders Created via API label and data attribute for api', () => {
    const html = renderToStaticMarkup(
      <TicketOriginBadge origin={TICKET_ORIGINS.API} />
    );

    expect(html).toContain('Created via API');
    expect(html).toContain('data-ticket-origin="api"');
  });

  it('T044: renders safe fallback label for unknown future origin value', () => {
    const html = renderToStaticMarkup(
      <TicketOriginBadge origin={'ai_agent'} />
    );

    expect(html).toContain('Created via other');
    expect(html).toContain('data-ticket-origin="other"');
  });

  it('renders an imported ticket with its own label, not the Other fallback', () => {
    const html = renderToStaticMarkup(
      <TicketOriginBadge origin={'import'} systemLabel="Previous PSA" />
    );

    expect(html).toContain('Created via import');
    expect(html).toContain('data-ticket-origin="import"');
    expect(html).not.toContain('Created via other');
  });
});
