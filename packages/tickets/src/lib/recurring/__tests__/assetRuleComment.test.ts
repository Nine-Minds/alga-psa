import { describe, expect, it } from 'vitest';
import type { AssetConditionSignalRecord } from '@alga-psa/shared/lib/assets/assetConditionsSchema';
import { ASSET_RULE_COMMENT_MAX_LINES, buildAssetRuleCommentText } from '../assetRuleComment';

const device = (name: string, signals: Partial<AssetConditionSignalRecord> = {}): AssetConditionSignalRecord => ({
  asset_id: `asset-${name}`,
  name,
  asset_tag: null,
  client_id: 'client-1',
  client_name: 'Emerald City IT',
  asset_type: 'workstation',
  pending_patches: null,
  failed_patches: null,
  agent_status: null,
  last_seen_at: null,
  last_reboot_at: null,
  warranty_end_date: null,
  warranty_days_remaining: null,
  disk_utilization_percent: null,
  antivirus_status: null,
  ...signals,
});

describe('the asset-rule device list on a generated ticket', () => {
  it('names each device and the reading that matched it', () => {
    const text = buildAssetRuleCommentText({
      assets: [
        device('LAPTOP04', { pending_patches: 12, asset_tag: 'WS-004' }),
        device('SERVER01', { pending_patches: 3 }),
      ],
      fields: ['pending_patches'],
      truncated: false,
    });
    expect(text.split('\n')).toEqual([
      "Devices matched by this schedule's asset rule: 2",
      'LAPTOP04 (WS-004) — pending patches: 12',
      'SERVER01 — pending patches: 3',
    ]);
  });

  it('reports only the signals the rule matched on, not everything known about the device', () => {
    const text = buildAssetRuleCommentText({
      assets: [device('LAPTOP04', { pending_patches: 12, failed_patches: 4, agent_status: 'offline' })],
      fields: ['failed_patches'],
      truncated: false,
    });
    expect(text).toContain('LAPTOP04 — failed patches: 4');
    expect(text).not.toContain('pending patches');
    expect(text).not.toContain('agent:');
  });

  it('leaves out a signal the device does not report, rather than writing it as zero', () => {
    const text = buildAssetRuleCommentText({
      assets: [device('NOAGENT01')],
      fields: ['pending_patches', 'failed_patches'],
      truncated: false,
    });
    expect(text).toContain('NOAGENT01');
    expect(text).not.toContain('pending patches');
    expect(text).not.toContain(': 0');
  });

  it('lists 50 devices and counts the rest', () => {
    const assets = Array.from({ length: 63 }, (_, index) => device(`WS-${String(index).padStart(3, '0')}`, {
      pending_patches: index + 1,
    }));
    const lines = buildAssetRuleCommentText({ assets, fields: ['pending_patches'], truncated: false }).split('\n');
    expect(lines).toHaveLength(ASSET_RULE_COMMENT_MAX_LINES + 2);
    expect(lines[0]).toBe("Devices matched by this schedule's asset rule: 63");
    expect(lines.at(-1)).toBe('and 13 more linked to this ticket');
  });

  it('says so when more devices matched than the read looked at', () => {
    const text = buildAssetRuleCommentText({
      assets: [device('WS-001', { pending_patches: 2 })],
      fields: ['pending_patches'],
      truncated: true,
    });
    expect(text).toContain('More devices matched than one ticket links (500)');
  });

  it('names the matched devices the links had no room for, rather than dropping them', () => {
    const text = buildAssetRuleCommentText({
      assets: [],
      unlinkedAssets: [device('WS-001', { pending_patches: 2 }), device('WS-002', { pending_patches: 9 })],
      fields: ['pending_patches'],
      truncated: false,
    });
    expect(text.split('\n')).toEqual([
      "Devices matched by this schedule's asset rule: 2",
      "Matched but not linked, because the client's own asset list already fills this ticket's 500 links: 2",
      'WS-001 — pending patches: 2',
      'WS-002 — pending patches: 9',
    ]);
  });

  it('counts the matched devices whichever side of the link cap they fell', () => {
    const text = buildAssetRuleCommentText({
      assets: [device('WS-001', { pending_patches: 2 })],
      unlinkedAssets: [device('WS-002', { pending_patches: 9 })],
      fields: ['pending_patches'],
      truncated: false,
    });
    expect(text.split('\n')).toEqual([
      "Devices matched by this schedule's asset rule: 2",
      'WS-001 — pending patches: 2',
      "Matched but not linked, because the client's own asset list already fills this ticket's 500 links: 1",
      'WS-002 — pending patches: 9',
    ]);
  });

  it('shares one line budget between the linked devices and the unlinked ones', () => {
    const made = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => (
      device(`${prefix}-${String(index).padStart(3, '0')}`, { pending_patches: index + 1 })
    ));
    const lines = buildAssetRuleCommentText({
      assets: made('LINKED', 48),
      unlinkedAssets: made('OVER', 5),
      fields: ['pending_patches'],
      truncated: false,
    }).split('\n');
    expect(lines[0]).toBe("Devices matched by this schedule's asset rule: 53");
    // Heading + 48 linked + the not-linked heading + the 2 lines left in the budget + "and 3 more".
    expect(lines).toHaveLength(ASSET_RULE_COMMENT_MAX_LINES + 3);
    expect(lines.filter((line) => line.includes('pending patches'))).toHaveLength(ASSET_RULE_COMMENT_MAX_LINES);
    expect(lines.at(-1)).toBe('and 3 more not linked');
  });

  it('writes nothing at all when the formatter is handed no device', () => {
    expect(buildAssetRuleCommentText({ assets: [], fields: ['pending_patches'], truncated: false }))
      .toBe("Devices matched by this schedule's asset rule: 0");
  });

  it('uses the injected translator for every line, headings and signals alike', () => {
    const text = buildAssetRuleCommentText({
      assets: [device('LAPTOP04', { pending_patches: 12 })],
      fields: ['pending_patches'],
      truncated: false,
      translate: (key, _defaultValue, params) => `[${key}|${JSON.stringify(params ?? {})}]`,
    });
    expect(text.split('\n')).toEqual([
      '[recurring.assetRule.comment.heading|{"total":1}]',
      'LAPTOP04 — [recurring.assetRule.summary.pendingPatches|{"value":12}]',
    ]);
  });

  it('falls back to the device id when a read decision redacted both its labels', () => {
    const text = buildAssetRuleCommentText({
      assets: [device('ignored', { name: null, asset_tag: null, pending_patches: 7 })],
      fields: ['pending_patches'],
      truncated: false,
    });
    expect(text).toContain('asset-ignored — pending patches: 7');
  });
});
