import { beforeEach, describe, expect, it, vi } from 'vitest';

const decisions = vi.hoisted(() => ({ project: vi.fn(), client: vi.fn() }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({
  createProjectActionDecider: (...args: unknown[]) => decisions.project(...args),
}));
vi.mock('@alga-psa/authorization/clientReadAuthorization', () => ({
  createClientAccessDecider: (...args: unknown[]) => decisions.client(...args),
}));
vi.mock('../models/project', () => ({ default: {} }));

import { createClientReadDecider, createProjectReadAuthorizer, createProjectReadDecider } from './projectReadAuthorization';

const user = { user_id: 'u1', user_type: 'internal', roles: [] } as never;
const conn = {} as never;

beforeEach(() => {
  decisions.project.mockReset();
  decisions.client.mockReset();
});

describe('shared record authorization adapters', () => {
  it('preserves the main project decision, including redactions and governed state', async () => {
    const decision = { allowed: true, redactedFields: ['description'], governed: true };
    decisions.project.mockResolvedValue(async () => decision);
    const decide = await createProjectReadDecider(conn, 't1', user);
    await expect(decide({ project_id: 'p1' })).resolves.toEqual(decision);
    expect(decisions.project).toHaveBeenCalledWith(conn, 't1', user, 'read', undefined);
  });

  it('uses the shared project action decider for the full read authorization', async () => {
    decisions.project.mockResolvedValue(async (project: { project_id?: string }) => ({
      allowed: project.project_id === 'p1', redactedFields: [], governed: false,
    }));
    const authorize = await createProjectReadAuthorizer(conn, 't1', user);
    await expect(authorize({ project_id: 'p1' })).resolves.toMatchObject({ allowed: true });
    await expect(authorize({ project_id: 'p2' })).resolves.toMatchObject({ allowed: false });
    expect(decisions.project).toHaveBeenCalledWith(conn, 't1', user, 'read', undefined);
  });

  it('delegates client decisions to main’s client access decider', async () => {
    const decision = { allowed: true, redactedFields: ['client_name'] };
    decisions.client.mockResolvedValue(async () => decision);
    const decide = await createClientReadDecider(conn, 't1', user);
    await expect(decide({ client_id: 'c1' })).resolves.toEqual(decision);
    expect(decisions.client).toHaveBeenCalledWith(conn, 't1', user);
  });
});
