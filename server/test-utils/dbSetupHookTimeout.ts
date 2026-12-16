// Hook budget for vitest suites whose beforeAll creates their disposable
// database. Shared by the CE server and EE integration configs.
//
// - Default backend: the database is a `CREATE DATABASE ... TEMPLATE` clone of
//   a content-addressed schema template. Postgres can hold each statement for
//   up to 5s while sessions from the previous file drain, so vitest's 10s
//   default is too tight on a busy runner; 120s covers it with margin.
// - Citus (`TEST_DB_BACKEND=citus`): template cloning is disabled (see
//   dbConfig.ts), so every suite's beforeAll runs the full migration chain and,
//   when asked, the seeds against a single-node Citus cluster. That alone takes
//   ~110-120s on CI runners and grows with every migration, so the clone-sized
//   budget times out suites before their assertions run.
//
// Kept free of vitest imports so configs from other projects (and tests that
// pin the budget) can import it without typechecking another project's config.
export const TEMPLATE_CLONE_DB_SETUP_HOOK_TIMEOUT_MS = 120_000;
export const FULL_MIGRATE_DB_SETUP_HOOK_TIMEOUT_MS = 360_000;

export function dbSetupHookTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  return env.TEST_DB_BACKEND === 'citus'
    ? FULL_MIGRATE_DB_SETUP_HOOK_TIMEOUT_MS
    : TEMPLATE_CLONE_DB_SETUP_HOOK_TIMEOUT_MS;
}

export const DB_SETUP_HOOK_TIMEOUT_MS = dbSetupHookTimeoutMs();
