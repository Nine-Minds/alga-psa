// @vitest-environment node

/**
 * Source contract for the Client Service Summary's place in the Reports hub
 * and for what its print variant is allowed to carry.
 *
 * The print variant is the copy an MSP hands to a client, so the fields it
 * renders are a product decision, not an implementation detail: no assignees,
 * no rates, no technician names, no survey comments.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(resolve(__dirname, rel), 'utf8');
const hubSource = read('./Reports.tsx');
const reportSource = read('./ClientServiceSummaryReport.tsx');

describe('Client Service Summary hub registration', () => {
  it('is a pro-tier PSA report in the operations category', () => {
    expect(hubSource).toContain("id: 'client-service-summary'");
    const entry = hubSource.slice(
      hubSource.indexOf("id: 'client-service-summary'"),
      hubSource.indexOf("id: 'contract-reports'"),
    );
    expect(entry).toContain("category: 'operations'");
    expect(entry).toContain("products: ['psa']");
    expect(entry).toContain("minimumTier: 'pro'");
    expect(entry).toContain("kind: 'embedded'");
    expect(entry).toContain('reportsPage.reportCatalog.clientServiceSummary.title');
  });

  it('is reachable from the selected-report switch with the shared window', () => {
    expect(hubSource).toContain(
      "selectedReportId === 'client-service-summary' ? (\n              <ClientServiceSummaryReport range={range} onWindowLoaded={setLoadedWindow} />",
    );
    expect(hubSource).toContain("type EmbeddedReportId = ");
    expect(hubSource).toContain("| 'client-service-summary'");
  });
});

describe('Client Service Summary client picker', () => {
  it('uses the shared picker action, so client-scope narrowing rides along', () => {
    // searchClientsForPicker asserts client:read and applies the viewer's
    // client-scope narrowing; a bespoke client list here would not.
    expect(reportSource).toContain("import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions'");
    expect(reportSource).toContain('searchClients={searchClientsForPicker}');
    expect(reportSource).not.toContain('getAllClients');
    // The client-page variant fixes the client instead of offering a picker.
    expect(reportSource).toContain('{fixedClientId ? null : (');
  });

  it('asks the server action for one client and one window', () => {
    expect(reportSource).toContain('getClientServiceSummaryReport(clientId, range)');
  });
});

describe('Client Service Summary print variant fields', () => {
  const printStart = reportSource.indexOf('<PrintReportRoot>');
  const printSection = reportSource.slice(printStart, reportSource.indexOf('</PrintReportRoot>'));

  it('prints the client name and the window the server echoed', () => {
    expect(printStart).toBeGreaterThan(0);
    expect(printSection).toContain('reportsPage.serviceSummary.printTitle');
    expect(printSection).toContain('client: report.clientName');
    // The window reads as locale dates, not the ISO days the server echoed:
    // this header is a translated sentence on a page handed to the client.
    expect(printSection).toContain('start: formatCalendarDate(report.period.from)');
    expect(printSection).toContain('end: formatCalendarDate(report.period.to)');
    expect(printSection).not.toContain('start: report.period.from');
  });

  it('prints tickets, hours, buckets and projects only through the section echo', () => {
    // Every print table hangs off the section the server actually returned, so
    // an omitted section cannot leak into the handed-over copy.
    expect(printSection).toContain('{report.tickets ? (');
    expect(printSection).toContain('{report.hours ? (');
    expect(printSection).toContain('{report.buckets ? (');
    expect(printSection).toContain('{report.projects ? (');
    expect(printSection).toContain('{report.sla ? (');
  });

  it('carries no internal-only ticket, rate or technician fields', () => {
    expect(reportSource).not.toContain('assignee');
    expect(reportSource).not.toContain('Assignee');
    expect(reportSource).not.toContain('technician');
    expect(reportSource).not.toContain('Technician');
    expect(reportSource).not.toContain('rate');
    expect(reportSource).not.toContain('cost');
    // Satisfaction is aggregates only: no verbatim comments on a client copy.
    expect(reportSource).not.toContain('comment');
  });

  it('names every omitted section in the print copy as well as on screen', () => {
    expect(printSection).toContain('report.omittedSections.length > 0');
    expect(printSection).toContain('omissionText(omission, t)');
  });
});
