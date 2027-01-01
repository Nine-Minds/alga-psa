const entry = '../../../ee/packages/email-conversations/src/registration.js';

type ConversationInboundModule = { registerEmailConversationInboundRuntime: () => unknown };

/** True only when the EE entry module itself is absent, not one of its imports. */
function isMissingEntry(error: unknown): boolean {
  const { code, url } = (error ?? {}) as { code?: string; url?: string };
  return code === 'ERR_MODULE_NOT_FOUND' && url === new URL(entry, import.meta.url).href;
}

/** The EE build emits this optional entry into the same dist tree as admission.
 * The CE image contains neither the entry nor a static import of EE sources. */
export async function registerConversationInboundAtBoot(
  load: () => Promise<ConversationInboundModule> = () => import(entry),
): Promise<void> {
  if (!['ee', 'enterprise'].includes(process.env.EDITION?.toLowerCase() ?? '')) return;
  let runtime: ConversationInboundModule;
  try {
    runtime = await load();
  } catch (error) {
    if (!isMissingEntry(error)) throw error;
    // Still fatal: running without the matcher would misfile vendor replies.
    throw new Error(
      `EDITION=${process.env.EDITION} but this is the Community email-service image, which has no `
        + 'Enterprise runtime. Use the email-service-ee image (built from ee/email-service/Dockerfile).',
      { cause: error },
    );
  }
  runtime.registerEmailConversationInboundRuntime();
  const { default: logger } = await import('@alga-psa/core/logger');
  logger.info('[IMAP] Enterprise email-conversation inbound matcher registered');
}
