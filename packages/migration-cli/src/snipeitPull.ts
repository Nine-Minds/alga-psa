import { createInterface } from 'node:readline';

/**
 * CLI credential acquisition and pull wrapper for `alga-migrate snipeit pull`.
 *
 * The API token comes from `SNIPEIT_API_TOKEN` or a masked TTY prompt, is
 * passed straight to the read-only puller in memory, and is never printed or
 * written to disk.
 */

export function snipeItTokenFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const token = env.SNIPEIT_API_TOKEN?.trim();
  return token ? token : null;
}

export async function promptSnipeItToken(): Promise<string> {
  const input = process.stdin;
  const output = process.stdout;
  if (!input.isTTY) {
    throw new Error(
      'No terminal is attached, so the Snipe-IT API token cannot be prompted for. Set SNIPEIT_API_TOKEN.',
    );
  }
  const question = 'Snipe-IT API token: ';
  const readline = createInterface({ input, output, terminal: true });
  const token = await new Promise<string>((resolve) => {
    const muted = readline as unknown as { output: NodeJS.WriteStream; _writeToOutput?: (text: string) => void };
    muted._writeToOutput = (text: string) => {
      if (text.includes(question)) output.write(question);
      else if (text.includes('\n')) output.write('\n');
    };
    readline.question(question, (answer) => {
      readline.close();
      output.write('\n');
      resolve(answer);
    });
  });
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error('Snipe-IT API token is required; nothing was entered.');
  }
  return trimmed;
}

export interface SnipeItCliPullOptions {
  outDir: string;
  baseUrl: string;
  apiToken: string;
  pageSize?: number;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

export interface SnipeItCliPullResult {
  outDir: string;
  feeds: Array<{ feed: string; file: string; records: number; pages: number }>;
}

export async function pullSnipeItFeedsCli(options: SnipeItCliPullOptions): Promise<SnipeItCliPullResult> {
  interface SnipeItConnectorsModule {
    pullSnipeItFeeds: (opts: {
      baseUrl: string;
      apiToken: string;
      outDir: string;
      pageSize?: number;
      fetchImpl?: typeof fetch;
      log?: (message: string) => void;
    }) => Promise<{ outDir?: string; feeds: Array<{ feed: string; file: string; records: number; pages: number }> }>;
  }
  const connectorsSpecifier = '@alga-psa/migration-connectors';
  const mod = (await import(connectorsSpecifier)) as SnipeItConnectorsModule;
  const result = await mod.pullSnipeItFeeds({
    baseUrl: options.baseUrl,
    apiToken: options.apiToken,
    outDir: options.outDir,
    pageSize: options.pageSize,
    fetchImpl: options.fetchImpl,
    log: options.log,
  });
  return {
    outDir: result.outDir ?? options.outDir,
    feeds: result.feeds,
  };
}
