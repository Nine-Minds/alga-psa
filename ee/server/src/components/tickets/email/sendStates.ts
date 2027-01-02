/** The send state of one conversation's messages, read once however many messages show it, and
 * re-read while an email is still on its way, or until a failed read succeeds. */
import type { EmailConversationSendState } from '@alga-psa/ee-email-conversations';
import { getEmailSendStates } from '../../../lib/emailConversations/actions';

const FIRST_DELAY_MS = 1_500;
const MAX_DELAY_MS = 15_000;

export type SendStates = ReadonlyMap<string, EmailConversationSendState> | null;

class SendStateStore {
  private states: SendStates = null;
  private subscribers = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private delay = FIRST_DELAY_MS;
  private reading = false;
  private readAgain = false;
  private failed = false;
  /** The last subscriber has gone. A store nothing has subscribed to yet still reads on refresh. */
  private dropped = false;
  /** Messages already asked about: one with no state (a reply from outside) is not asked twice. */
  private asked = new Set<string>();

  constructor(private readonly ticketId: string, private readonly conversationId: string,
    private readonly drop: () => void) {}

  readonly get = () => this.states;

  readonly subscribe = (listener: () => void) => {
    this.subscribers.add(listener);
    this.dropped = false;
    if (this.subscribers.size === 1 && !this.states) void this.read();
    return () => {
      this.subscribers.delete(listener);
      // Deferred: React may resubscribe in the same commit.
      queueMicrotask(() => {
        if (this.subscribers.size > 0) return;
        this.dropped = true;
        this.stop();
        this.drop();
      });
    };
  };

  /** Something changed: read now and start the delays over. */
  readonly refresh = () => {
    this.delay = FIRST_DELAY_MS;
    void this.read();
  };

  /** A message that appeared after the last read may be a new send. */
  watch(commentId: string) {
    if (!this.states || this.states.has(commentId) || this.asked.has(commentId)) return;
    this.asked.add(commentId);
    this.refresh();
  }

  private stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async read() {
    if (this.dropped) return;
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.reading = true;
    this.stop();
    let failed = true;
    try {
      const response = await getEmailSendStates(this.ticketId, this.conversationId);
      if (response.ok) {
        // Delays built up while reads were failing do not carry over to polling.
        if (this.failed) this.delay = FIRST_DELAY_MS;
        this.states = new Map(response.result.map((state) => [state.commentId, state]));
        failed = false;
      }
      this.subscribers.forEach((notify) => notify());
    } catch {
      // Keep what was last confirmed; the read is tried again below.
    } finally {
      this.failed = failed;
      this.reading = false;
    }
    if (this.readAgain) {
      this.readAgain = false;
      return this.read();
    }
    const moving = [...this.states?.values() ?? []]
      .some(({ status, held }) => status === 'sending' || (status === 'queued' && !held));
    if ((failed || moving) && this.subscribers.size > 0) {
      this.timer = setTimeout(() => void this.read(), this.delay);
      this.delay = Math.min(this.delay * 2, MAX_DELAY_MS);
    }
  }
}

const stores = new Map<string, SendStateStore>();

export function sendStateStore(ticketId: string, conversationId: string): SendStateStore {
  const key = `${ticketId}:${conversationId}`;
  let store = stores.get(key);
  if (!store) {
    store = new SendStateStore(ticketId, conversationId, () => stores.delete(key));
    stores.set(key, store);
  }
  return store;
}
