export interface ShutdownStep {
  name: string;
  stop: () => unknown;
  /** How long to wait before moving on to the next step. */
  timeoutMs?: number;
}

export interface OrderedShutdownOptions {
  steps: ShutdownStep[];
  /** Bound on the whole sequence. */
  deadlineMs: number;
  stepTimeoutMs: number;
  logger: { info: (message: string) => void; error: (message: string, error?: unknown) => void };
  exit: (code: number) => void;
}

/**
 * Attempt every step once, in order, then exit. A step that fails or outlasts its
 * timeout does not hold back the later ones. Repeated calls share the first run.
 */
export function createOrderedShutdown(options: OrderedShutdownOptions): () => Promise<void> {
  const { steps, deadlineMs, stepTimeoutMs, logger, exit } = options;
  let running: Promise<void> | undefined;

  const run = async () => {
    let index = 0;
    let expired = false;
    const deadline = setTimeout(() => {
      expired = true;
      const pending = steps.slice(index + 1).map((step) => step.name);
      logger.error(
        `Shutdown deadline of ${deadlineMs} ms reached while stopping ${steps[index].name}; ` +
          `not attempted: ${pending.join(', ') || 'none'}`,
      );
      exit(1);
    }, deadlineMs);

    for (; index < steps.length && !expired; index++) {
      const { name, stop, timeoutMs = stepTimeoutMs } = steps[index];
      let timer: NodeJS.Timeout | undefined;
      try {
        const finished = await Promise.race([
          Promise.resolve().then(stop).then(() => true),
          new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
        ]);
        if (finished) {
          logger.info(`Shutdown: stopped ${name}`);
        } else {
          logger.error(`Shutdown: ${name} did not finish within ${timeoutMs} ms`);
        }
      } catch (error) {
        logger.error(`Failed to stop ${name} during shutdown:`, error);
      } finally {
        clearTimeout(timer);
      }
    }

    if (!expired) {
      clearTimeout(deadline);
      exit(0);
    }
  };

  return () => (running ??= run());
}
