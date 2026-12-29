/** Stop waiting on cancellation, even when the dependency ignores its signal. */
export function awaitWithAbort<T>(
  signal: AbortSignal,
  start: () => Promise<T>,
  dispose?: (value: T) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return start();
    }).then((value) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) dispose?.(value);
      else resolve(value);
    }).catch((error) => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}
