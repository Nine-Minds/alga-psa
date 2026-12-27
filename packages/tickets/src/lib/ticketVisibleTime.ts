/**
 * How long a ticket has been open and visible in this tab today. It only suggests a duration when the
 * author opens "Log time": nothing here leaves the browser, starts a session or creates time.
 *
 * One ticket counts at a time, the one opened last, so a drawer over a ticket page neither counts the
 * ticket behind it nor counts the same ticket twice.
 */
const STORAGE_PREFIX = 'alga-ticket-visible-time';
const MINUTE_MS = 60_000;

interface TicketView { key: string }

const views: TicketView[] = [];
let counting: { key: string; since: number } | null = null;

export const ticketVisibleTimeKey = (userId: string, ticketId: string) => `${STORAGE_PREFIX}:${userId}:${ticketId}`;

const startOfToday = () => new Date().setHours(0, 0, 0, 0);

/** Time kept from earlier today; another day's is never suggested. */
function storedMs(key: string): number {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    return stored?.day === startOfToday() && Number.isFinite(stored.ms) ? stored.ms : 0;
  } catch {
    return 0;
  }
}

const countedMs = (key: string) =>
  counting?.key === key ? Math.max(0, Date.now() - Math.max(counting.since, startOfToday())) : 0;

/** Stop counting and keep what was counted, so a reload does not lose it. */
function pause() {
  if (!counting) return;
  const { key } = counting;
  const ms = storedMs(key) + countedMs(key);
  counting = null;
  try {
    sessionStorage.setItem(key, JSON.stringify({ day: startOfToday(), ms }));
  } catch {
    // Storage unavailable: the suggestion is just shorter.
  }
}

function resume() {
  const top = views.at(-1);
  counting = top && document.visibilityState === 'visible' ? { key: top.key, since: Date.now() } : null;
}

function recount() {
  pause();
  resume();
}

/** Count a ticket while its view is mounted. Returns the cleanup. */
export function openTicketView(key: string): () => void {
  const view = { key };
  if (views.length === 0) {
    document.addEventListener('visibilitychange', recount);
    window.addEventListener('pagehide', pause);
  }
  views.push(view);
  recount();
  return () => {
    views.splice(views.indexOf(view), 1);
    recount();
    if (views.length === 0) {
      document.removeEventListener('visibilitychange', recount);
      window.removeEventListener('pagehide', pause);
    }
  };
}

/** Whole minutes, at least 1. */
export function ticketVisibleMinutes(key: string): number {
  return Math.max(1, Math.round((storedMs(key) + countedMs(key)) / MINUTE_MS));
}

/** Time was logged: do not suggest the same minutes again. */
export function restartTicketVisibleTime(key: string): void {
  if (counting?.key === key) counting.since = Date.now();
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Storage unavailable: nothing was kept.
  }
}
