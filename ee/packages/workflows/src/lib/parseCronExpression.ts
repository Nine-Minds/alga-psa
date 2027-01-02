import { CronExpressionParser } from 'cron-parser';

type CronParseOptions = Parameters<typeof CronExpressionParser.parse>[1];

// cron-parser 5 accepts Jenkins-style `H` fields and, without a seed, resolves them to a
// different random time on every parse. Schedules need a stable time, so `H` stays invalid.
const HASH_FIELD = /(^|[\s,])H(?![a-z])/i;

/** Parse a cron expression. Throws when it is invalid. */
export function parseCronExpression(cron: string, options?: CronParseOptions) {
  if (HASH_FIELD.test(cron)) {
    throw new Error(`Unsupported cron expression: ${cron}`);
  }
  return CronExpressionParser.parse(cron, options);
}
