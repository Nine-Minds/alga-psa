import { describe, expect, it } from 'vitest';
import {
  extensionForUser,
  mergeYeastarExtensions,
  userForExtension,
  type YeastarExtensionMapping,
} from './extensionMap';

const users = new Map([
  ['ada@msp.test', 'user-ada'],
  ['dorothy@msp.test', 'user-dorothy'],
]);

describe('mergeYeastarExtensions', () => {
  it('F015: matches PBX extensions to internal users by email, case-insensitively', () => {
    const merged = mergeYeastarExtensions(
      [],
      [
        { number: '1001', email_addr: 'Dorothy@MSP.test', caller_id_name: 'Dorothy Gale' },
        { number: '1000', email_addr: 'ada@msp.test', caller_id_name: 'Ada Byron' },
        { number: '1002', email_addr: '', caller_id_name: 'Front desk' },
      ],
      users,
    );
    expect(merged).toEqual([
      { extension: '1000', pbxDisplayName: 'Ada Byron', pbxEmail: 'ada@msp.test', userId: 'user-ada', mappedBy: 'auto' },
      { extension: '1001', pbxDisplayName: 'Dorothy Gale', pbxEmail: 'Dorothy@MSP.test', userId: 'user-dorothy', mappedBy: 'auto' },
      { extension: '1002', pbxDisplayName: 'Front desk', pbxEmail: '', userId: null, mappedBy: null },
    ]);
  });

  it('F015: a manual mapping survives a sync that would map the extension elsewhere', () => {
    const existing: YeastarExtensionMapping[] = [
      { extension: '1000', pbxDisplayName: 'old', pbxEmail: 'old@msp.test', userId: 'user-dorothy', mappedBy: 'manual' },
    ];
    const merged = mergeYeastarExtensions(existing, [{ number: '1000', email_addr: 'ada@msp.test', caller_id_name: 'Ada Byron' }], users);
    expect(merged[0]).toEqual({
      extension: '1000',
      pbxDisplayName: 'Ada Byron',
      pbxEmail: 'ada@msp.test',
      userId: 'user-dorothy',
      mappedBy: 'manual',
    });
  });

  it('F015: extensions the PBX no longer lists are dropped, and ext_num is accepted', () => {
    const existing: YeastarExtensionMapping[] = [
      { extension: '1000', pbxDisplayName: 'Ada', pbxEmail: 'ada@msp.test', userId: 'user-ada', mappedBy: 'auto' },
    ];
    const merged = mergeYeastarExtensions(existing, [{ ext_num: '2000', email_addr: 'ada@msp.test' }], users);
    expect(merged.map((row) => row.extension)).toEqual(['2000']);
    expect(merged[0].userId).toBe('user-ada');
  });

  it('F015: rows without an extension number are ignored and ordering is numeric', () => {
    const merged = mergeYeastarExtensions(
      [],
      [{ number: ' ' }, { number: '1010' }, { number: '99' }, {}],
      users,
    );
    expect(merged.map((row) => row.extension)).toEqual(['99', '1010']);
  });
});

describe('extension lookups', () => {
  const config = {
    extensions: [
      { extension: '1000', pbxDisplayName: 'Ada', pbxEmail: 'ada@msp.test', userId: 'user-ada', mappedBy: 'auto' as const },
      { extension: '1002', pbxDisplayName: 'Desk', pbxEmail: '', userId: null, mappedBy: null },
    ],
  };

  it('F015: resolve both ways and answer null for anything unmapped', () => {
    expect(extensionForUser(config, 'user-ada')).toBe('1000');
    expect(extensionForUser(config, 'user-nobody')).toBeNull();
    expect(extensionForUser(config, null)).toBeNull();
    expect(userForExtension(config, '1000')).toBe('user-ada');
    expect(userForExtension(config, '1002')).toBeNull();
    expect(userForExtension(config, undefined)).toBeNull();
  });
});
