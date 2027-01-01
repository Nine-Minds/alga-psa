/* @vitest-environment node */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function read(relativePath: string): string {
  return fs.readFileSync(path.resolve(__dirname, relativePath), 'utf8');
}

describe('resolution comment close contract', () => {
  // The third parameter still carries the close status of a resolution comment,
  // but it carries an open status now too, so it is named for the picker that
  // fills it — the name the conversation composer and TicketDetails already use.
  it('T049: bento comment callbacks carry the status after posting and suppression options', () => {
    const tile = read('./BentoTimelineTile.tsx');
    const layout = read('./TicketBentoLayout.tsx');

    expect(tile).toContain('statusAfterPostingId?: string | null');
    expect(tile).toContain('options?: TicketNotificationSuppressionValue');
    expect(layout).toContain('statusAfterPostingId?: string | null');
    expect(layout).toContain('options?: TicketNotificationSuppressionValue');
    expect(layout).toContain('onAddNewComment={props.onAddNewComment}');
  });

  // The grid composer's close-status select was folded into the single
  // "status after posting" picker, which carries the closed statuses too
  // (each option declares is_closed, and a closed pick drives the same
  // resolution-close path).
  it('T050: closed statuses are threaded into the grid composer select', () => {
    const details = read('../TicketDetails.tsx');
    const layout = read('./TicketBentoLayout.tsx');
    const tile = read('./BentoTimelineTile.tsx');

    expect(details).toContain('statusAfterPostingOptions={statusAfterPostingOptions}');
    expect(layout).toContain('statusAfterPostingOptions?: { value: string; label: string; is_closed?: boolean }[]');
    expect(layout).toContain('statusAfterPostingOptions={props.statusAfterPostingOptions}');
    expect(tile).toContain('statusAfterPostingOptions = []');
    expect(tile).toContain('id={`${id}-composer-status-after-posting-select`}');
    expect(tile).toContain('...statusAfterPostingOptions');
  });

  it('T051/T052/T053: resolution close uses the shared ticket status update path and forwards suppression', () => {
    const details = read('../TicketDetails.tsx');
    const tile = read('./BentoTimelineTile.tsx');

    // There is one way to publish a comment: the single call that writes the
    // comment and any status it carries. The close pairing rides on it as
    // `willCloseTicket` (the server stamps the comment's closes_ticket
    // metadata), and the close itself is still the shared status update.
    expect(details).toContain('const confirmed = await publishComment(');
    expect(details).toContain('willCloseTicket,');
    expect(details).toContain('await closeTicketForResolution(closeStatusId, options)');
    expect(details).toContain('await handleBatchSaveChanges({ status_id: closeStatusId }, options)');
    expect(details).toContain("await handleSelectChange('status_id', closeStatusId)");
    expect(tile).toContain('const success = await onAddNewComment(');
    // A closed pick always shows the suppression control, so its value is what
    // the send forwards (an unticked box forwards {false,false}, which the
    // close path reads the same way it read `undefined`).
    expect(tile).toContain('const suppressionOptions = showStatusAfterPostingSuppression ? notificationSuppression : undefined;');
    expect(tile).toContain('const showStatusAfterPostingSuppression = statusAfterPostingSelection !== NO_STATUS_CHANGE;');
  });

  it('T054: entry resolution composer exposes and forwards the same suppression control', () => {
    const conversation = read('../TicketConversation.tsx');

    expect(conversation).toContain('TicketNotificationSuppressionControl');
    // The control is no longer resolution-only (an internal note paired with a
    // status shows it too), so its ids follow the picker it governs.
    expect(conversation).toContain('idPrefix={`${compId}-status-after-posting-suppression`}');
    expect(conversation).toContain('const suppressionOptions =');
    expect(conversation).toContain('suppressionOptions');
    expect(conversation).toContain('setNotificationSuppression(defaultNotificationSuppression())');
  });

  it('bento composer keeps visibility and resolution independent, like the legacy composer', () => {
    const tile = read('./BentoTimelineTile.tsx');

    // Two-way visibility segment only: resolution rides along as its own toggle
    // so an internal note can also be the resolution.
    expect(tile).toContain("useState<'client' | 'internal'>");
    expect(tile).not.toContain("'resolution'");
    expect(tile).toContain('id={`${id}-composer-resolution-toggle`}');
    expect(tile).toContain("composerVisibility === 'internal',");
    expect(tile).toContain('const isResolution = isResolutionToggle;');
    expect(tile).toContain('setIsResolutionToggle(false)');
  });

  it('T055: no close status selected keeps a resolution comment as comment-only', () => {
    const conversation = read('../TicketConversation.tsx');
    const tile = read('./BentoTimelineTile.tsx');

    expect(conversation).toContain('value: NO_STATUS_CHANGE');
    expect(conversation).toContain(': null;');
    expect(tile).toContain('value: NO_STATUS_CHANGE');
    expect(tile).toContain(': null;');
  });

  it('T037: suppression controls default back to unchecked on each operation surface', () => {
    const sources = [
      '../TicketInfo.tsx',
      './BentoHero.tsx',
      '../TicketConversation.tsx',
      './BentoTimelineTile.tsx',
      '../../BulkChangeStatusDialog.tsx',
      '../../BulkChangePriorityDialog.tsx',
      '../../BulkAssignTicketsDialog.tsx',
      '../../BulkSetDueDateDialog.tsx',
      '../../TicketingDashboard.tsx',
    ].map(read);

    // Every surface seeds its suppression state from the shared factory, which
    // defaults to unchecked unless the tenant opts into
    // defaultDontNotifyCustomer (see lib/notificationSuppressionDefaults.ts).
    const defaults = read('../../../lib/notificationSuppressionDefaults.ts');
    expect(defaults).toContain('suppressContactNotifications: false');
    expect(defaults).toContain('suppressInternalNotifications: false');

    for (const source of sources) {
      expect(source).toContain('const defaultNotificationSuppression = useDefaultNotificationSuppression();');
      expect(source).toContain('defaultNotificationSuppression()');
    }

    expect(read('../TicketConversation.tsx')).toContain('setNotificationSuppression(defaultNotificationSuppression())');
    expect(read('./BentoTimelineTile.tsx')).toContain('setNotificationSuppression(defaultNotificationSuppression())');
    expect(read('./BentoHero.tsx')).toContain('setNotificationSuppression(defaultNotificationSuppression())');
    expect(read('../../TicketingDashboard.tsx')).toContain('setBulkMoveNotificationSuppression(defaultNotificationSuppression())');
  });
});
