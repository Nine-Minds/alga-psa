/**
 * What an author reads when a step's input does not satisfy its action's
 * schema. Zod's own wording reached the run log as the whole message — "Too
 * small: expected string to have >=1 characters", naming neither the field nor
 * the action — for a condition that had been set in the designer and left
 * empty. Publish validation refuses that placeholder now, but a workflow
 * published before it, or one written through the API, still arrives here.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { describeActionInputValidationError, parseActionInput } from '../validation/actionInputValidation';

const action = {
  id: 'assets.find',
  version: 1,
  inputSchema: z.object({
    asset_type: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(50).default(25),
    conditions: z
      .object({
        antivirus_status: z.string().min(1).max(50).optional(),
        pending_patches_at_least: z.number().int().min(1).optional(),
        agent_status: z.enum(['online', 'offline', 'overdue', 'unknown']).optional(),
      })
      .optional(),
  }),
};

const describe_ = (args: unknown): string => {
  const result = action.inputSchema.safeParse(args);
  expect(result.success, 'the fixture must actually fail validation').toBe(false);
  return describeActionInputValidationError(action.id, action.version, (result as { error: unknown }).error);
};

describe('action input validation messages', () => {
  it('names the action, the field and the mistake for a condition set but empty', () => {
    const message = describe_({ conditions: { antivirus_status: '' } });

    expect(message).toContain('assets.find@1');
    expect(message).toContain('conditions.antivirus_status is set but empty');
    expect(message).toContain('leave the input unset');
    expect(message).not.toContain('>=1 characters');
  });

  it('keeps Zod\'s own wording for anything else, with the field in front of it', () => {
    expect(describe_({ conditions: { pending_patches_at_least: 0 } }))
      .toContain('conditions.pending_patches_at_least: Too small');
    expect(describe_({ conditions: { agent_status: 'sleeping' } }))
      .toContain('conditions.agent_status: Invalid option');
  });

  it('reports every bad field, not just the first', () => {
    const message = describe_({ asset_type: '', conditions: { antivirus_status: '' } });

    expect(message).toContain('asset_type is set but empty');
    expect(message).toContain('conditions.antivirus_status is set but empty');
  });

  it('survives a non-Zod failure', () => {
    expect(describeActionInputValidationError('assets.find', 1, new Error('connection lost')))
      .toBe('Input for assets.find@1 is invalid: connection lost');
  });

  it('parses valid input, defaults included', () => {
    expect(parseActionInput(action, { conditions: { pending_patches_at_least: 10 } }, 'root.steps[0]'))
      .toEqual({ limit: 25, conditions: { pending_patches_at_least: 10 } });
  });

  it('fails as a ValidationError the run records against the step, not as a raw Zod throw', () => {
    try {
      parseActionInput(action, { conditions: { antivirus_status: '' } }, 'root.steps[0]');
      throw new Error('expected the invalid input to be refused');
    } catch (error) {
      expect(error).not.toBeInstanceOf(z.ZodError);
      expect(error).toMatchObject({
        category: 'ValidationError',
        code: 'INVALID_ACTION_INPUT',
        nodePath: 'root.steps[0]',
      });
      expect((error as { message: string }).message).toContain('conditions.antivirus_status is set but empty');
    }
  });
});
