import { z, type ZodSchema } from 'zod';

/**
 * A step whose resolved input does not satisfy its action's schema is an
 * authoring mistake, and the author is the one who has to read about it. Zod's
 * own wording reaches them as a bare sentence with no field and no action in
 * it — "Too small: expected string to have >=1 characters" was the whole of
 * what a run said when a condition had been set in the designer and left
 * empty. Publish validation now refuses that placeholder before it can be
 * saved (mappingValidator), but a workflow published before this, or one
 * written through the API, still arrives here: say which input of which action
 * and what is wrong with it.
 */
export function describeActionInputValidationError(
  actionId: string,
  version: number,
  error: unknown
): string {
  const head = `Input for ${actionId}@${version} is invalid`;
  if (!(error instanceof z.ZodError)) {
    return `${head}: ${error instanceof Error ? error.message : String(error)}`;
  }

  const issues = error.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join('.') : '(whole input)';
    // A string too short to hold one character is the empty one the designer's
    // "+ Set" leaves behind, and by far the commonest way to reach here. Name
    // it in the author's terms rather than in character counts.
    const blank = issue.code === 'too_small'
      && (issue as { origin?: unknown }).origin === 'string'
      && (issue as { minimum?: unknown }).minimum === 1;
    return blank
      ? `${field} is set but empty — enter a value, or leave the input unset`
      : `${field}: ${issue.message}`;
  });

  return `${head}. ${issues.join('; ')}.`;
}

/**
 * Validate an action's resolved input, failing as a ValidationError the run
 * records and a catch handler can match, rather than as whatever Zod threw.
 */
export function parseActionInput<T>(
  action: { id: string; version: number; inputSchema: ZodSchema<T> },
  args: unknown,
  stepPath: string
): T {
  try {
    return action.inputSchema.parse(args);
  } catch (error) {
    throw {
      category: 'ValidationError',
      code: 'INVALID_ACTION_INPUT',
      message: describeActionInputValidationError(action.id, action.version, error),
      nodePath: stepPath,
      at: new Date().toISOString(),
    };
  }
}
