import { describe, expect, it } from 'vitest';
import { parseReportLinkContext, serializeReportLinkContext } from './reportLinkContext';

const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
describe('report link context', () => {
  it.each([
    ['spend-by-billing-profile', { clientId: id, filters: { compare: true } }],
    ['csat-dashboard', { filters: { clientId: other, technicianId: id, templateId: other } }],
    ['csat-analytics', { filters: { clientId: other, technicianId: id, templateId: other } }],
    ['inventory-ghost-usage', { filters: { boardIds: [id, other], categoryIds: [other] } }],
  ])('round trips the complete declared context for %s', (reportId, context) => {
    expect(parseReportLinkContext(reportId, serializeReportLinkContext(context))).toEqual(context);
  });
  it.each([
    ['spend-by-billing-profile', { clientId: 'invalid', filters: { compare: true } }],
    ['spend-by-billing-profile', { clientId: id, filters: { compare: 'true' } }],
    ['csat-dashboard', { filters: { technicianId: 'invalid' } }],
    ['csat-analytics', { filters: { unknownFilter: id } }],
    ['inventory-ghost-usage', { filters: { boardIds: [id, 'invalid'] } }],
    ['ticket-workload', { clientId: id }],
    ['missing-report', { filters: {} }],
  ])('rejects undeclared or invalid context for %s', (reportId, context) => {
    expect(parseReportLinkContext(reportId, JSON.stringify(context))).toBeUndefined();
  });
  it('ignores malformed JSON and omits empty context', () => {
    expect(parseReportLinkContext('ticket-workload', '{')).toBeUndefined();
    expect(serializeReportLinkContext({ filters: {} })).toBeUndefined();
  });
});
