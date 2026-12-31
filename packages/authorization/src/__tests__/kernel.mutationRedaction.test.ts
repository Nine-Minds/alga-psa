import { describe, expect, it } from 'vitest';

import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  createAuthorizationKernel,
  type AuthorizationSubject,
  type BundleNarrowingRule,
  type MutationGuardResult,
} from '../kernel';

function subject(userId: string): AuthorizationSubject {
  return { tenant: 'tenant-a', userId, userType: 'internal' };
}

function updateRedaction(userId: string, redactedFields: string[], clientId = 'client-a'): BundleNarrowingRule {
  return {
    id: `update-redaction-${userId}`,
    resource: 'project',
    action: 'update',
    templateKey: 'selected_clients',
    constraintKey: 'hide_sensitive_fields',
    redactedFields,
    selectedClientIds: [clientId],
  };
}

function buildKernel(
  rulesFor: (userId: string) => BundleNarrowingRule[],
  options: { mutationGuards?: Array<() => MutationGuardResult> } = {}
) {
  return createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      relationshipRules: [],
      mutationGuards: options.mutationGuards,
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: async (input) => rulesFor(input.subject.userId),
    }),
    rbacEvaluator: async () => true,
  });
}

const projectRecord = { id: 'project-1', clientId: 'client-a' };

describe('authorization kernel: mutation decisions carry rule redactions', () => {
  it('returns wildcard update redactions from authorizeMutation', async () => {
    const kernel = buildKernel(() => [updateRedaction('user-a', ['*'])]);

    const decision = await kernel.authorizeMutation({
      subject: subject('user-a'),
      resource: { type: 'project', action: 'update', id: 'project-1' },
      record: projectRecord,
      mutation: { kind: 'update' },
    });

    expect(decision.allowed).toBe(true);
    expect(decision.redactedFields).toEqual(['*']);
  });

  it('returns specific update redactions for the requested action', async () => {
    const kernel = buildKernel(() => [updateRedaction('user-a', ['project_tasks.task_id', 'phase_id'])]);

    const decision = await kernel.authorizeMutation({
      subject: subject('user-a'),
      resource: { type: 'project', action: 'update', id: 'project-1' },
      record: projectRecord,
      mutation: { kind: 'update' },
    });

    expect(decision.allowed).toBe(true);
    expect(decision.redactedFields).toEqual(['project_tasks.task_id', 'phase_id']);
  });

  it.each([
    ['exact delete rule', () => [{
      id: 'delete-redaction',
      resource: 'project',
      action: 'delete',
      templateKey: 'selected_clients' as const,
      constraintKey: 'hide_sensitive_fields',
      redactedFields: ['phase_id'],
      selectedClientIds: ['client-a'],
    }]],
    ['update alias', () => [updateRedaction('user-a', ['*'])]],
  ])('returns delete redactions from %s', async (_label, rulesFor) => {
    const kernel = buildKernel(rulesFor);

    const decision = await kernel.authorizeMutation({
      subject: subject('user-a'),
      resource: { type: 'project', action: 'delete', id: 'project-1' },
      record: projectRecord,
      mutation: { kind: 'delete' },
    });

    expect(decision.allowed).toBe(true);
    expect(decision.redactedFields).toEqual(rulesFor()[0].redactedFields);
  });

  it('unions and deduplicates redactions across joint subjects', async () => {
    const kernel = buildKernel((userId) =>
      userId === 'user-a'
        ? [updateRedaction('user-a', ['phase_id'])]
        : [updateRedaction('user-b', ['phase_id', 'project_tasks.task_id'])]
    );

    const decision = await kernel.authorizeMutation({
      subject: subject('user-a'),
      jointSubject: subject('user-b'),
      resource: { type: 'project', action: 'update', id: 'project-1' },
      record: projectRecord,
      mutation: { kind: 'update' },
    });

    expect(decision.allowed).toBe(true);
    expect(decision.redactedFields).toEqual(['phase_id', 'project_tasks.task_id']);
  });

  it('propagates redactions when the action rule denies the mutation', async () => {
    const kernel = buildKernel(() => [updateRedaction('user-a', ['*'], 'other-client')]);

    const decision = await kernel.authorizeMutation({
      subject: subject('user-a'),
      resource: { type: 'project', action: 'update', id: 'project-1' },
      record: projectRecord,
      mutation: { kind: 'update' },
    });

    expect(decision.allowed).toBe(false);
    expect(decision.redactedFields).toEqual(['*']);
  });

  it('propagates redactions when a mutation guard denies', async () => {
    const kernel = buildKernel(() => [updateRedaction('user-a', ['phase_id'])], {
      mutationGuards: [() => ({ allowed: false, reasons: [] })],
    });

    const decision = await kernel.authorizeMutation({
      subject: subject('user-a'),
      resource: { type: 'project', action: 'update', id: 'project-1' },
      record: projectRecord,
      mutation: { kind: 'update' },
    });

    expect(decision.allowed).toBe(false);
    expect(decision.redactedFields).toEqual(['phase_id']);
  });

  it('fails closed on a denied prerequisite and propagates the prerequisite redactions', async () => {
    const kernel = buildKernel(() => [
      {
        id: 'read-redaction',
        resource: 'project',
        action: 'read',
        templateKey: 'selected_clients',
        constraintKey: 'hide_sensitive_fields',
        redactedFields: ['phase_id'],
        selectedClientIds: ['other-client'],
      },
      updateRedaction('user-a', ['*']),
    ]);

    const decision = await kernel.authorizeMutation({
      subject: subject('user-a'),
      resource: { type: 'project', action: 'update', id: 'project-1' },
      record: projectRecord,
      mutation: { kind: 'update' },
    });

    expect(decision.allowed).toBe(false);
    expect(decision.redactedFields).toEqual(['phase_id']);
    expect(decision.reasons).toContainEqual(
      expect.objectContaining({ code: 'prerequisite_action_denied' })
    );
  });
});
