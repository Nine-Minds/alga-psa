import { describe, expect, it } from 'vitest';
import { AMP_ENTITY_REFERENCES, type AmpEntityType } from '@alga-psa/migration-spec';
import { connectWisePuller, mspManagerPuller, normalizePullOptions } from '../src';

describe.each([connectWisePuller, mspManagerPuller])('$sourceType record selection', puller => {
  const roster = puller.recordTypes!;
  it('matches the applier references within the external roster', () => {
    const types = roster.map(item => item.type);
    expect(types.includes('products')).toBe(puller === connectWisePuller);
    for (const item of roster) {
      // Ticket inventory looks up its owner in convert.ts. All other links
      // resolve via AMP references. Self-links never lock another checkbox.
      const targets = item.type === 'attachments' ? ['tickets']
        : AMP_ENTITY_REFERENCES[item.type as AmpEntityType].map(ref => ref.targetTable)
          .filter(target => target !== item.type && types.includes(target));
      expect([...item.requires].sort(), item.type).toEqual(targets.sort());
    }
    expect(roster.find(item => item.type === 'contracts')?.requires).toEqual(['organizations']);
    expect(roster.find(item => item.type === 'time_entries')?.requires).toEqual(['tickets']);
    expect(puller.feeds.filter(feed => !feed.recordType).map(feed => feed.feed))
      .toEqual(puller === connectWisePuller ? [] : ['Users']);
  });

  it('rejects unknown, mandatory and still referenced types', () => {
    const select = (...excludeRecordTypes: string[]) => normalizePullOptions(puller.options, { excludeRecordTypes });
    expect(() => select('bad')).toThrow(/Unknown record type/);
    expect(() => select('contacts')).toThrow(/requires|always required/);
    expect(() => select('tickets', 'attachments', 'ticket_comments')).toThrow(/tickets.*time_entries/);
    expect(select('contracts', 'assets', 'assets').excludeRecordTypes).toEqual(['assets', 'contracts']);
    expect(() => normalizePullOptions({ since: true, excludeBoards: true }, { excludeRecordTypes: ['assets'] }))
      .toThrow(/does not support/);
  });
});
