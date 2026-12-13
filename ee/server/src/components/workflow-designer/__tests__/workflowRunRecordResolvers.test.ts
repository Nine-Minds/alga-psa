import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/tickets/actions/ticketActions', () => ({
  getTicketById: vi.fn().mockResolvedValue({
    ticket_id: 'ticket-1',
    ticket_number: 'T-1001',
    title: 'Printer down',
    client_id: 'client-1',
    contact_name_id: 'contact-1',
    board_id: 'board-1',
    assigned_to: null,
    assigned_team_id: null,
    entered_at: '2026-10-01T10:00:00.000Z',
  }),
}));
vi.mock('../WorkflowActionInputFixedPicker', () => ({ loadWorkflowContracts: vi.fn().mockResolvedValue([]) }));
vi.mock('../workflowPickerServerActions', () => ({
  listWorkflowAssetOptionsAction: vi.fn().mockResolvedValue([
    { asset_id: 'asset-open', asset_name: 'Laptop', asset_tag: 'A-1', client_id: 'client-1', client_name: 'Acme', warranty_end_date: null, expected_checkin_at: '2026-12-16' },
    { asset_id: 'asset-none', asset_name: 'Phone', asset_tag: 'A-2', client_id: 'client-1', client_name: 'Acme', warranty_end_date: null, expected_checkin_at: null },
  ]),
  getWorkflowClientSummaryAction: vi.fn(),
  getWorkflowTicketReplySummaryAction: vi.fn().mockResolvedValue({
    comment_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    created_at: '2026-10-02T09:30:00.000Z',
    is_customer_reply: true,
  }),
}));

import { WORKFLOW_RUN_RECORD_SOURCES } from '../workflowRunRecordResolvers';
import { DATE_TRIGGER_OCCURRENCE_RULES } from '@alga-psa/shared/workflow/runtime/dateTriggerOccurrence';
import { buildRecordFill, fillableRecord, listRecordFillTargets } from '../workflowRunRecordFill';

describe('Run dialog record fill from a ticket for message events', () => {
  // Shaped like the TICKET_CUSTOMER_REPLIED payload.
  const customerRepliedSiblings = [
    { key: 'ticketId', pickerKind: 'ticket' },
    { key: 'messageId' },
    { key: 'contactId', pickerKind: 'contact' },
    { key: 'channel' },
    { key: 'receivedAt' },
  ];

  it('fills messageId and receivedAt from the ticket\'s latest customer reply', async () => {
    const source = WORKFLOW_RUN_RECORD_SOURCES.ticket!;
    const record = await source.resolve('ticket-1');
    expect(record).not.toBeNull();
    const fill = buildRecordFill(record!, 'ticketId', customerRepliedSiblings, {}, () => false, source.kindFields);
    expect(fill).toMatchObject({
      messageId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      contactId: 'contact-1',
      receivedAt: '2026-10-02T09:30:00.000Z',
    });
    expect(listRecordFillTargets(source, 'ticketId', customerRepliedSiblings)).toEqual(['messageId', 'contactId', 'receivedAt']);
  });
});

describe('Run dialog asset record for the Asset check-in due trigger', () => {
  const rule = DATE_TRIGGER_OCCURRENCE_RULES['asset.checkin_due'];
  const today = '2026-12-13';

  it('gives fromRecord the open checkout\'s expected date', async () => {
    const record = await WORKFLOW_RUN_RECORD_SOURCES.asset!.resolve('asset-open');
    expect(record).toMatchObject({ expected_checkin_at: '2026-12-16' });
    expect(rule.fromRecord(record!, today, {})).toEqual({
      occursOn: '2026-12-16',
      payload: { dueDate: '2026-12-16', phase: 'due', daysUntilDue: 0 },
    });
  });

  it('never fires for an asset with no open checkout', async () => {
    const record = await WORKFLOW_RUN_RECORD_SOURCES.asset!.resolve('asset-none');
    expect(rule.fromRecord(record!, today, {})).toBeNull();
  });

  it('does not copy the date into the date-time expectedCheckinAt field or promise it', async () => {
    const source = WORKFLOW_RUN_RECORD_SOURCES.asset!;
    const record = await source.resolve('asset-open');
    const siblings = [{ key: 'assetId', pickerKind: 'asset' }, { key: 'expectedCheckinAt' }];
    expect(buildRecordFill(fillableRecord(record!, source), 'assetId', siblings, {}, () => true, source.kindFields)).toEqual({});
    expect(listRecordFillTargets(source, 'assetId', siblings)).toEqual([]);
  });
});
