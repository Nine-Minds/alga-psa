/**
 * `alga-migrate pull <source> <out-dir>` — run any registered puller into a
 * directory (FR49).
 *
 * The pull itself lives in `@alga-psa/migration-sources`, which the Temporal
 * worker runs the same code from. This module is only the terminal's half of
 * it: resolving the connection from the environment or a prompt, a progress
 * line per feed, and a directory sink. Credentials are read here, passed
 * straight into the puller, and never written to the dump directory, a file or
 * this output.
 */
import { createInterface } from 'node:readline';
import {
  DirectoryPullSink,
  createRedactingLogger,
  getPuller,
  listPullers,
  normalizePullOptions,
  pullSecretValues,
  validatePullConnection,
  type MigrationPuller,
  type PullCheckpoint,
  type PullContext,
  type PullFieldDescriptor,
  type PullOptions,
} from '@alga-psa/migration-sources';

export interface CliPullResult {
  source: string;
  outDir: string;
  options: PullOptions;
  feeds: Array<{ feed: string; file: string; records: number; parts: number }>;
}

export function listPullSources(): string[] {
  return listPullers().map((puller) => puller.sourceType).sort();
}

/**
 * A field's value from the environment. `ALGA_PULL_<FIELD>` in upper snake
 * case, plus the historical `MSPMANAGER_*` names, which worked before this
 * command was generalized and still do.
 */
function envValue(field: PullFieldDescriptor, env: NodeJS.ProcessEnv): string | undefined {
  const snake = field.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
  return env[`ALGA_PULL_${snake}`] ?? env[`MSPMANAGER_${snake}`];
}

/**
 * Resolve every declared field: environment first, then a prompt on a terminal.
 * Secrets are read with echo suppressed where the TTY allows it.
 *
 * Without a terminal the environment is all there is, and a field it does not
 * name is simply left out: the puller's own descriptors then report what is
 * missing, which is a better message than "no terminal is attached" for a field
 * that was optional anyway.
 */
export async function resolveCliConnection(
  puller: MigrationPuller,
  env: NodeJS.ProcessEnv = process.env,
  overrides: Record<string, string> = {},
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const field of puller.fields) {
    // A field given on the command line is neither read from the environment
    // nor prompted for.
    if (overrides[field.name] !== undefined) continue;
    const supplied = envValue(field, env)?.trim();
    if (supplied) {
      values[field.name] = supplied;
      continue;
    }
    if (!process.stdin.isTTY) continue;
    const optional = !field.required || (field.requiredUnless ?? []).some((other) => Boolean(values[other]));
    const label = `${field.name}${field.defaultValue !== undefined ? ` [${String(field.defaultValue)}]` : ''}`
      + `${optional ? ' (optional)' : ''}: `;
    const answer = (await prompt(label, field.kind === 'secret')).trim();
    if (answer) values[field.name] = answer;
  }
  return values;
}

function prompt(question: string, secret: boolean): Promise<string> {
  const input = process.stdin;
  const output = process.stdout;
  if (!input.isTTY) {
    return Promise.reject(new Error(
      'No terminal is attached, so the connection cannot be prompted for. Set the ALGA_PULL_* environment variables instead.',
    ));
  }
  const readline = createInterface({ input, output, terminal: true });
  return new Promise<string>((resolve) => {
    if (secret) {
      // Suppress echo so the secret never appears on screen, in a scrollback
      // buffer, or in a terminal recording.
      const muted = readline as unknown as { _writeToOutput?: (text: string) => void };
      muted._writeToOutput = (text: string) => {
        if (text.includes(question)) output.write(question);
        else if (text.includes('\n')) output.write('\n');
      };
    }
    readline.question(question, (answer) => {
      readline.close();
      if (secret) output.write('\n');
      resolve(answer);
    });
  });
}

export interface RunCliPullOptions {
  source: string;
  outDir: string;
  since?: string | null;
  excludeBoards?: string[];
  excludeRecordTypes?: string[];
  /** Resolved connection values; prompted for when absent. */
  connection?: Record<string, string>;
  /**
   * Overrides for declared connection fields, from flags like `--base-url`.
   * They win over the environment and skip the prompt.
   */
  overrides?: Record<string, string>;
  /**
   * Let the pull reach a private or loopback address. Off by default, exactly
   * as the deployment setting is (FR33); this is the developer's way to point
   * the CLI at a local mock of a source, which it could do before the outbound
   * policy applied to it.
   */
  allowPrivateAddresses?: boolean;
  log?: (message: string) => void;
}

export async function runCliPull(input: RunCliPullOptions): Promise<CliPullResult> {
  const puller = getPuller(input.source);
  if (!puller) {
    throw new Error(`Unknown migration source "${input.source}". Known sources: ${listPullSources().join(', ')}.`);
  }
  const log = input.log ?? ((message: string) => process.stderr.write(`${message}\n`));
  const overrides = input.overrides ?? {};
  const unknown = Object.keys(overrides).filter(
    (name) => !puller.fields.some((field) => field.name === name),
  );
  if (unknown.length > 0) {
    throw new Error(`Source "${puller.sourceType}" has no connection field ${unknown.join(', ')}.`);
  }
  const values = { ...(input.connection ?? (await resolveCliConnection(puller, process.env, overrides))), ...overrides };
  const connection = validatePullConnection(puller.fields, values);
  const options = normalizePullOptions(puller.options, {
    since: input.since ?? null,
    excludeBoards: input.excludeBoards ?? [],
    excludeRecordTypes: input.excludeRecordTypes,
  });

  // The CLI has no durable store, so a checkpoint is in-memory: it still makes
  // the pull's progress reporting honest and keeps one code path with the job.
  let checkpoint: PullCheckpoint | null = null;
  const secrets = pullSecretValues(connection);
  const context: PullContext = {
    signal: new AbortController().signal,
    logger: createRedactingLogger(secrets, {
      info: (message, fields) => log(`${message}${fields ? ` ${JSON.stringify(fields)}` : ''}`),
      warn: (message, fields) => log(`${message}${fields ? ` ${JSON.stringify(fields)}` : ''}`),
      error: (message, fields) => log(`${message}${fields ? ` ${JSON.stringify(fields)}` : ''}`),
    }),
    checkpoints: {
      load: async () => checkpoint,
      save: async (next) => { checkpoint = next; },
    },
    onProgress: () => undefined,
    ...(input.allowPrivateAddresses ? { outbound: { allowPrivateAddresses: true } } : {}),
  };

  const sink = new DirectoryPullSink(input.outDir);
  let result;
  try {
    result = await puller.pull(connection, options, sink, context);
  } catch (error) {
    // A feed's file is appended to as it arrives, so a pull that stopped
    // half-way would otherwise leave an unparseable file the connector reports
    // as broken rather than missing.
    await sink.discardIncomplete();
    throw error;
  }
  return {
    source: puller.sourceType,
    outDir: input.outDir,
    options,
    feeds: result.feeds.map((feed) => ({
      feed: feed.feed, file: feed.fileName, records: feed.records, parts: feed.parts,
    })),
  };
}
