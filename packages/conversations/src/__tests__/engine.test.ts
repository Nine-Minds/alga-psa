import { describe, expect, it } from 'vitest';
import * as root from '../index';
import { registerEmailConversationKind } from '../../../ee/src/lib/conversations/registerEmailConversationKind';
import {
  getConversationKind, registerConversationKind, requireConversationKind, resolveConversationAccess,
  registerConversationAccessProvider, unregisterConversationAccessProvider,
} from '../server';

const id = '00000000-0000-4000-8000-000000000001';
const owner = { tenant: id, ownerType: 'widget', ownerId: id };
const actor = { tenant: id, userId: id };
const db = {} as never;

describe('conversation kinds', () => {
  it('registers internal and leaves email absent after Community composition', () => {
    registerEmailConversationKind();
    expect(requireConversationKind('internal')).toMatchObject({ publish: 'post', audiences: ['organization_private', 'shared_it'] });
    expect(getConversationKind('email')).toBeUndefined();
    expect(() => requireConversationKind('email')).toThrow(expect.objectContaining({ code: 'CONVERSATION_KIND_UNAVAILABLE' }));
  });

  it('rejects a definition the database or the audience rules would not accept', () => {
    const base = { kind: 'x', audiences: ['shared_it'] as const, publish: 'post' as const, composer: 'x' };
    expect(() => registerConversationKind({ ...base, kind: 'E mail' })).toThrow();
    expect(() => registerConversationKind({ ...base, audiences: [] })).toThrow();
    expect(() => registerConversationKind({ ...base, audiences: ['requester' as never] })).toThrow();
  });
});

describe('access seam', () => {
  it('denies without a provider, on a provider error and for a reader of another tenant', async () => {
    expect(await resolveConversationAccess(owner, actor, { db })).toEqual({ status: 'denied' });
    registerConversationAccessProvider('widget', async () => { throw new Error('boom'); });
    expect(await resolveConversationAccess(owner, actor, { db })).toEqual({ status: 'denied' });
    registerConversationAccessProvider('widget', async () => ({
      status: 'allowed', reader: { kind: 'staff', tenant: 'someone-else' }, ownerClientId: null, canWrite: true,
    }));
    expect(await resolveConversationAccess(owner, actor, { db })).toEqual({ status: 'denied' });
    unregisterConversationAccessProvider('widget');
  });

  it('denies a requester, who reads no named audience', async () => {
    registerConversationAccessProvider('widget', async () => ({
      status: 'allowed', reader: { kind: 'requester', tenant: id }, ownerClientId: id, canWrite: true,
    }));
    expect(await resolveConversationAccess(owner, actor, { db })).toEqual({ status: 'denied' });
    unregisterConversationAccessProvider('widget');
  });
});

describe('package root', () => {
  it('exports no server function', () => {
    expect(Object.keys(root).filter((key) => /Conversation(Kind|Access)|^create|^list|^get/.test(key))).toEqual([]);
  });
});
