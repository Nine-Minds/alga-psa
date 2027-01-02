import type { ConversationKindRegistration } from '@alga-psa/conversations/server';

const SLOT = Symbol.for('alga-psa.email-conversations.kind-definition');
const host = globalThis as typeof globalThis & { [SLOT]?: ConversationKindRegistration };

/** One definition object per process, whichever bundled copy of this package registers first. The
 * conversation engine binds its server writers to that object, so registering again from another copy
 * must not replace it: the inbound publisher bound at boot would stop publishing vendor replies. */
export function shareEmailKindDefinition(definition: ConversationKindRegistration): ConversationKindRegistration {
  return (host[SLOT] ??= definition);
}

export function sharedEmailKindDefinition(): ConversationKindRegistration | undefined {
  return host[SLOT];
}
