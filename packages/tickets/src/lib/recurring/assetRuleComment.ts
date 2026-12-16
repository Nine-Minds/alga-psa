import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  formatAssetConditionSummary,
  type AssetConditionSignalRecord,
  type AssetConditionSignals,
  type AssetSummaryTranslate,
} from '@alga-psa/shared/lib/assets/assetConditionsSchema';
import { createTicketRichTextParagraph } from '../ticketRichText';
import { RECURRING_ASSET_RULE_LINK_CAP } from './assetRule';

/**
 * The device list a rule-driven recurring ticket opens with: which devices matched, and the reading
 * that put each of them there ("LAPTOP04 (WS-004) — pending patches: 12"). It is a first comment, not
 * the description, because the description belongs to the shared ticket template (R1) — every schedule
 * using that template would otherwise have to carry the same paragraph.
 */

/** Lines listed before the rest are summarised as "and N more": a ticket body, not a report. */
export const ASSET_RULE_COMMENT_MAX_LINES = 50;

export interface AssetRuleCommentInput {
  /** The matched devices the ticket links. */
  assets: readonly AssetConditionSignalRecord[];
  /**
   * Matched devices the ticket could not link, because the client's fixed asset list already fills the
   * {@link RECURRING_ASSET_RULE_LINK_CAP} links. Named all the same: a match the ticket says nothing
   * about is a match nobody acts on.
   */
  unlinkedAssets?: readonly AssetConditionSignalRecord[];
  /** The signals the rule matched on, so each line says why that device is listed. */
  fields: ReadonlyArray<keyof AssetConditionSignals>;
  /** The match read stopped at the cap: more devices match than were even looked at. */
  truncated: boolean;
  /**
   * The tenant's own `t`, bound to `features/tickets`. Absent on a caller with no locale to honour
   * (a test, a worker without a tenant locale), which falls back to the English defaults.
   */
  translate?: AssetRuleCommentTranslate;
}

/** `(key, defaultValue, params)` — the shape `getServerTranslation`'s `t` is adapted to. */
export type AssetRuleCommentTranslate = (key: string, defaultValue: string, params?: Record<string, unknown>) => string;

function translator(translate: AssetRuleCommentTranslate | undefined) {
  return (key: string, defaultValue: string, params?: Record<string, unknown>): string => (
    translate ? translate(key, defaultValue, params) : interpolate(defaultValue, params ?? {})
  );
}

function interpolate(phrase: string, params: Record<string, unknown>): string {
  return phrase.replace(/\{\{(\w+)\}\}/g, (match, token: string) => (
    token in params ? String(params[token]) : match
  ));
}

/** The comment's text: a heading, one line per device, and what was left out. */
export function buildAssetRuleCommentText(input: AssetRuleCommentInput): string {
  const t = translator(input.translate);
  const summaryTranslate: AssetSummaryTranslate = (key, defaultValue, params) =>
    t(`recurring.assetRule.summary.${key}`, defaultValue, params);
  const describe = (asset: AssetConditionSignalRecord) =>
    formatAssetConditionSummary(asset, { fields: input.fields, translate: summaryTranslate });
  const unlinkedAssets = input.unlinkedAssets ?? [];

  const lines: string[] = [
    t('recurring.assetRule.comment.heading', 'Devices matched by this schedule\'s asset rule: {{total}}', {
      total: input.assets.length + unlinkedAssets.length,
    }),
  ];
  const listed = input.assets.slice(0, ASSET_RULE_COMMENT_MAX_LINES);
  for (const asset of listed) lines.push(describe(asset));
  const hidden = input.assets.length - listed.length;
  if (hidden > 0) {
    lines.push(t('recurring.assetRule.comment.moreLines', 'and {{total}} more linked to this ticket', { total: hidden }));
  }

  // The devices the links had no room for, under their own heading so the list never implies they are
  // linked. They share the line budget with the linked ones: this is a ticket, not a report.
  if (unlinkedAssets.length > 0) {
    lines.push(t(
      'recurring.assetRule.comment.notLinked',
      'Matched but not linked, because the client\'s own asset list already fills this ticket\'s {{cap}} links: {{total}}',
      { cap: RECURRING_ASSET_RULE_LINK_CAP, total: unlinkedAssets.length }
    ));
    const listedUnlinked = unlinkedAssets.slice(0, Math.max(0, ASSET_RULE_COMMENT_MAX_LINES - listed.length));
    for (const asset of listedUnlinked) lines.push(describe(asset));
    const hiddenUnlinked = unlinkedAssets.length - listedUnlinked.length;
    if (hiddenUnlinked > 0) {
      lines.push(t('recurring.assetRule.comment.moreNotLinked', 'and {{total}} more not linked', { total: hiddenUnlinked }));
    }
  }

  if (input.truncated) {
    lines.push(t(
      'recurring.assetRule.comment.truncated',
      'More devices matched than one ticket links ({{cap}}); narrow the rule if the rest also need work.',
      { cap: RECURRING_ASSET_RULE_LINK_CAP }
    ));
  }
  return lines.join('\n');
}

/**
 * System-authored internal note on the generated ticket (comment_threads row first: comments.thread_id
 * is NOT NULL), mirroring the alert ticket creator's note. One paragraph block per line, so the device
 * list reads as a list rather than as one run-on paragraph.
 */
export async function insertAssetRuleComment(
  trx: Knex.Transaction,
  tenant: string,
  ticketId: string,
  input: AssetRuleCommentInput
): Promise<void> {
  if (input.assets.length === 0 && (input.unlinkedAssets?.length ?? 0) === 0) return;
  const text = buildAssetRuleCommentText(input);
  const now = new Date().toISOString();
  const generated = await trx.raw('SELECT gen_random_uuid() AS comment_id, gen_random_uuid() AS thread_id');
  const ids = generated.rows?.[0] as { comment_id: string; thread_id: string } | undefined;
  if (!ids?.comment_id || !ids?.thread_id) {
    throw new Error('Failed to generate comment/thread identifiers');
  }

  const db = tenantDb(trx, tenant);
  await db.table('comment_threads').insert({
    tenant,
    thread_id: ids.thread_id,
    ticket_id: ticketId,
    project_task_id: null,
    root_comment_id: ids.comment_id,
    is_internal: true,
    reply_count: 0,
    last_activity_at: now,
    created_at: now,
    created_by: null,
  });
  await db.table('comments').insert({
    tenant,
    comment_id: ids.comment_id,
    thread_id: ids.thread_id,
    ticket_id: ticketId,
    user_id: null,
    // comment_author_type is internal|client|unknown — there is no 'system' member, and a non-unknown
    // author owes a user_id this note has none of. System authorship is carried by is_system_generated,
    // which is what the reader resolves the "System" author from.
    author_type: 'unknown',
    note: JSON.stringify(text.split('\n').flatMap((line) => createTicketRichTextParagraph(line))),
    markdown_content: text,
    is_internal: true,
    is_resolution: false,
    is_system_generated: true,
    created_at: now,
  });
}
