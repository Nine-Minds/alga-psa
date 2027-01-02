# Plan: one shared Redis client per process

Card 774b6610 · ticket alga-2026-0003756 · code read at `0e32eb5133`. Design only; no product code changes in this commit.

## 1. Summary

- **Most likely main leak: the Outlook week-start recovery timer. It is already fixed on `main`.** From 2026-12-05
  (`7c17b91cc1`) until 2026-12-21 (`8f5fdd27b6`, PR #4937, issue #4934), `recoverNextBatch()` opened a Redis client every
  minute on every EE server process and never closed it. **Not yet confirmed as the production cause:** that depends on
  which commit the live blue image was built from (section 2.4).
- **"Opened and never used" is a misreading.** node-redis reconnects an abandoned client when its idle connection is
  closed. The new connection sends only the handshake, so a client that did real work once looks unused an hour later.
- **3.5 connections per second does not imply a per-request leak.** About 8,300 abandoned clients reconnecting hourly
  produce about 2.3 per second with no traffic at all.
- **The design flaw remains.** `getRedisClient()` connects on every call, and other callers still leak. The fix is one
  shared client per process, with separate connections only for blocking reads and subscriptions.

## 2. Findings

### 2.1 Abandoned clients live until the process exits

`@redis/client` 1.6.1 (`dist/lib/client/socket.js`): when an open socket closes, `onSocketError` calls the reconnect
strategy and connects again. The live socket keeps the client in memory after the caller drops its reference. After a
successful reconnect the retry count starts from zero, so the 20-retry limit in `redisConfig.ts` never ends the cycle.

Tested against local Redis with 3 clients that each ran one `GET` and were then dropped:

| Moment | Open | Last command |
|---|---:|---|
| After use | 3 | `get` |
| After Redis closed them | 3, new ids | `client\|setinfo` |
| After Redis closed them again | 3, new ids | `client\|setinfo` |

Effect on the production evidence:

- An idle timeout does not limit the leak. Connection age shows the last reconnect, not when the leak happened.
- `client|setinfo` does not separate "never used" from "used once, then abandoned". Suspects must include both.
- 8,320 clients / 3,600 s = 2.3 connections per second. The measured 3.5 is higher. A cycle shorter than an hour, bunched
  reconnects in a short sample, or a second source could explain the gap. **This is unresolved.**

### 2.2 Main suspect: `server/src/lib/jobs/outlookWeekStartRecovery.ts`

- `initializeEventBus()` starts it in EE. It runs every 60 s and takes a short cluster lock. Pods tick at different
  moments, so each normally gets the lock.
- Before the fix, each run did a `GET`, then a `SET` or `DEL`, and dropped the client: up to 1,440 per pod per day.
- Issue #4934 reports the same failure on an appliance, with clients accumulating at 60-second intervals until
  `max number of clients reached`.
- At that rate, 4,979 connections is about 83 hours of uptime and 3,361 is about 56 hours. Pod start times can test this.
- Merge `23c64f88a0` (release 2.1.0) contains the fix; merge `112e87bd0a` (2026-12-08) does not.

**Evidence against it:** the timer does not depend on web traffic, so idle green pods on the same image should leak too,
yet they held 4 to 16. This suspect holds only if green ran an image without the leak or had started recently.

### 2.3 Local traffic test at `0e32eb5133`

90 signed-in page requests: 5 rounds over 18 routes, covering MSP pages, both sign-in pages, `healthz` and `readyz`.

| | Open from `server` | Redis `total_connections_received` |
|---|---:|---:|
| Before | 8 | 43 |
| After each of 5 rounds | 8 | 43 |

No request opened a connection, so SSR, middleware, session auth and layout code are not leaking on these routes. The test
did **not** cover server actions, API-key requests, webhooks, notifications, extension settings, or Redis outages.

### 2.4 Checks that settle the production cause (read-only)

This workspace has no cluster access, so an operator must run these.

1. Get the image and start time of the blue and green pods, and map each image to its commit.
2. `git merge-base --is-ancestor 8f5fdd27b6 <commit>`.
3. Compare connections per pod with minutes of uptime.

| Result | Conclusion |
|---|---|
| Blue lacks the fix, and count is close to minutes of uptime | Confirmed. Deploying current `main` stops the main leak. |
| Blue has the fix | Rejected. Capture stacks (below) before claiming a root cause. |
| Blue lacks the fix, but count is far above minutes of uptime | A second leak exists. Capture stacks as well. |

**Stack capture, local or staging only:** preload a script with `NODE_OPTIONS=--require` that wraps `redis.createClient`,
records `new Error().stack` per client, and every minute logs open clients grouped by stack. `redis` is in
`serverExternalPackages`, so one wrap covers every bundle. Drive the paths 2.3 did not cover. Record no options or URLs.

## 3. Callers

"Shared" and "Dedicated" refer to the API in section 4.

### Leaks

| Caller | Problem | Change |
|---|---|---|
| `ee/server/.../extensions/storage/storageService.ts` `RedisCacheAdapter` | Connects in the constructor, never closes. Used by three actions in `extensionActions.ts`, `registry.ts` and `getNamespace()`. The first `get` usually runs before the client is assigned, so it fails. Reached only from extension settings without an install config, so probably low volume. | Shared, fetched per operation. Fix the cache bugs in section 5. |
| `packages/notifications/.../internalNotificationBroadcaster.ts` (5 functions) | `disconnect()` is skipped if publishing fails. One connection per notification even on success. | Shared; remove `disconnect()`. |
| `packages/event-bus/src/eventBus.ts` `getClient()` | After a 5 s reconnect wait it sets `client = null` without disconnecting. Several waiters can each do so. Those clients return when Redis recovers. | Shared, plus a dedicated reader. |
| `shared/workflow/streams/redisStreamClient.ts` `initialize()` | While disconnected, or during concurrent first calls, it replaces `this.client` without closing the old one. | Shared; dedicated for `readGroupMessages`, which blocks. |
| `packages/core/src/lib/events/redisStreamClient.ts` | Concurrent first calls can each connect. | Shared. |
| `server/src/services/email/queue/EmailQueueService.ts` | One client per instance; blocks with `brPop`. | Confirm it is unused and delete it; otherwise dedicated for `brPop`, shared for the rest. |

### Closed correctly, but one connection per call

`portalDomainSeen.ts` (3 functions) and `outlookWeekStartRecovery.ts`: shared, and remove `quit()`.

### One long-lived client each

| Caller | Change |
|---|---|
| `NotificationAccumulator`, `TokenBucketRateLimiter`, `EventEmailRetryQueue`, `WebhookDeliveryQueue` | Shared, passed in by `initializeApp.ts` |
| `DelayedEmailQueue` | Shared; delete `resetRedisClient` and `closeRedisClientIfPossible`, which would close everyone's client |
| `maintenanceJobLock.ts`, `event-bus/ticketLiveUpdates.ts`, `tickets/lib/liveUpdates.ts` | Shared; remove cached promises and reset-by-disconnect |
| OAuth state stores: calendar (`server`, `packages/integrations`, `ee/packages/calendar`), accounting, Xero, Microsoft email, Microsoft setup | Shared; keep the in-memory fallback. Most now cache a failed connect as `null` until restart; this removes that. |
| 3CX and Yeastar `token.ts`, `threecxCallControlSession.ts` | Shared; keep the memory fallback |
| `unifiedInboundEmailQueue.ts`, `unifiedInboundEmailQueueV2.ts` | Shared; a failed first connect is currently cached forever |

### Stay dedicated

- `server/src/app/api/ext-debug/stream/route.ts`: the SSE `GET` blocks on `xRead`, so one connection per open stream,
  closed on cancel or error. The `POST` poll can share **only if** `DEBUG_STREAM_REDIS_URL` is unset; that setting can
  point to another Redis. Keep `POST` dedicated with `finally`.
- `hocuspocus/`: a separate process with its own subscribers. Out of scope.

## 4. Design

New module `packages/core/src/lib/redis/`, exported as `@alga-psa/core/redis`. Core already depends on `redis`, owns
`getSecret`, and is used by `event-bus`, `shared`, `server` and the EE packages, so this adds no dependency cycle.

```ts
/** The process-wide client for ordinary commands. Never close it. */
export function getSharedRedisClient(): Promise<SharedRedisClient>;

/** A private connection for blocking reads or subscriptions. Always closed when fn settles. */
export function withDedicatedRedisClient<T>(purpose: string, fn: (c: RedisClient) => Promise<T>): Promise<T>;

/** A private connection that outlives one call. The owner must call close(), which is idempotent. */
export function openDedicatedRedisClient(purpose: string): Promise<{ client: RedisClient; close(): Promise<void> }>;

/** Shutdown and test teardown only. */
export function closeAllRedisClients(): Promise<void>;

/** Counts only: { shared: 0 | 1, dedicated: Record<purpose, number> }. */
export function getRedisClientStats(): RedisClientStats;
```

**Shared client**

- State lives in `globalSlot('alga.core.redis', …)`, so separately bundled module copies and HMR reloads use one client.
- **Single flight:** the slot stores the connect promise before the first `await`. Concurrent callers get the same promise.
- **Failed first connect:** disconnect the client, clear the promise, and fail callers immediately for 2 s before trying
  again. This keeps the current `CONNECT_COOLDOWN_MS` behaviour.
- **Reconnect:** exponential backoff with jitter, capped at 5 s, with no retry limit. A limit would leave long-lived holders
  with a permanently closed client.
- **During an outage:** set `disableOfflineQueue: true`, so commands fail instead of queueing without limit. The getter waits
  up to 5 s for readiness and then throws. Existing fallbacks handle that.
- **Cannot be closed by callers:** `SharedRedisClient` omits `quit`, `disconnect`, `subscribe`, `pSubscribe` and similar
  methods, and at runtime they throw an error naming the dedicated API. Override them on the instance; a `Proxy` breaks
  node-redis private fields.
- `MULTI` is safe on a shared client because node-redis sends it as one unit. `WATCH` and blocking commands are not.

**Dedicated clients**

- Registered by purpose and removed on close, so shutdown can close them all and stats can show a leak by name.
- `close()` disconnects without waiting for a pending blocking read.

**Config and old API**

- Move the URL, password and client options into core. `getRedisConfig()` stays where it is for prefix and stream settings.
- **Delete `getRedisClient()` from both config files.** Reusing the name would let an old `quit()` compile against a shared
  client. Removing it makes the compiler find every caller.
- Add an ESLint `no-restricted-imports` rule for `redis` outside `packages/core/src/lib/redis`, allowing type imports and
  tests. Existing blocks override each other for matching files, so merge the rule into each block.

**Event bus**

- Commands and publishing use the shared client. The consumer loop owns one dedicated `event-bus-consumer` client instead of
  `executeIsolated`.
- On a hard timeout, replace only that reader. Today the reset closes the publishing client as well.
- Remove the module-level `client`, `clientPromise`, `isConnected` and `isReconnecting`. Report `isConnected()` from core.
- Keep the NOGROUP recovery, the authentication-failure disable and strict publishing unchanged.

**Expected result:** 2 connections per web process (shared and event-bus reader), plus one per open extension debug stream.

## 5. Extension cache bugs to fix in the same change

The broken startup order currently hides these. A working shared client would expose them.

- `set(key, value, 'EX', ttl)` is not node-redis v4 syntax. It sends plain `SET key value`, so **entries never expire**. Use
  `{ EX: ttl }`.
- `del(...keys)` deletes only the first key. Use `del(keys)`.
- `clear()` uses `KEYS`, which would block the client everyone shares. Use `scanIterator`.
- `getStats()` calls `dbsize()`; the method is `dbSize()`.
- Writes are cached inside the database transaction. After a rollback the cache would keep the uncommitted value. Update the
  cache after commit, or skip it when given a transaction.
- Entries already stored without expiry would become readable. Change the key prefix (add `v2`) so they are ignored.
- `getNamespace()` passes the namespace in the `knexInstance` position. Pass both arguments.

## 6. Implementation order

1. Run the checks in 2.4. If blue lacks the fix, **deploying current `main` is the fastest relief** and need not wait for this.
2. Add `packages/core/src/lib/redis/`, its package export and build entry, and its tests.
3. Migrate the leaking callers, including the section 5 fixes.
4. Migrate the event bus as its own commit; it carries the most risk.
5. Migrate the remaining callers and update tests that mock `getRedisClient`.
6. Delete both `getRedisClient()` functions and add the lint rule.
7. Shutdown: in `initializeApp.ts`, stop the queues, job runner and event bus, then call `closeAllRedisClients()` before
   `process.exit`. Do the same in the worker entry points.
8. Rebuild `server`, `workflow-worker`, `temporal-worker` and `email-service`, which all include this code. Repeat the 2.3
   traffic test.

## 7. Not doing

- No production restarts, `CLIENT KILL`, or Redis configuration changes (`maxclients`, `timeout`) as part of this work.
- Never print the Redis password, or log client options or authenticated URLs.
- No node-redis v5 upgrade, connection pool, Hocuspocus change, or Istio change.
- No merging of the duplicate OAuth state stores. Only their connection code changes.

## 8. Risks

| Risk | Handling |
|---|---|
| A caller closes the shared client | Omitted from the type, throws at runtime, tested |
| A blocking command stalls all Redis work in the process | Dedicated API, review of `BLOCK`, `brPop` and `subscribe`, and a test that shared commands respond during a blocking read |
| One slow command delays every caller | No `KEYS` or large scans on the shared client |
| Commands fail during a short reconnect that used to queue | The getter waits 5 s. A command already sent can still fail; callers must not blindly retry non-idempotent ones. |
| Non-strict event publishing swallows errors, so an event can be lost in that window | Same as today for longer outages. Test a reconnect during publish. |
| Duplicate module copies or HMR create extra clients | `globalSlot`; tested by importing the module twice |
| Edited connection settings ignored under HMR | Restart the dev server; documented in the module |
| Shutdown closes Redis before queues finish | Close last. `initializeEventBus()` registers its own SIGTERM handler too; keep one owner. |
| Tests share a client | Call `closeAllRedisClients()` in teardown. The default Vitest config stubs `redis`; use `server/vitest.redis.config.ts` for real Redis. |

## 9. Test plan

**Unit (mocked `redis`)**

- 100 concurrent `getSharedRedisClient()` calls create one client and connect once.
- A failed connect is closed, not cached, and retried after the cooldown.
- Two module instances (`vi.resetModules()`) return the same client.
- `quit` and `disconnect` throw on the shared client.
- `withDedicatedRedisClient` closes on success, on error, and when the connection drops.

**Real Redis (`server/vitest.redis.config.ts`)**

Tag connections with `clientInfoTag` and count only those in `CLIENT LIST`, so other tests do not affect the result.

- 200 calls each through extension storage, the broadcaster and portal-domain tracking: the count stays at 1.
- The same with publishing forced to fail: still 1.
- `CLIENT KILL` the test's own connections 3 times: the count returns to the same number and commands work again.
- Event bus running, with a forced hard timeout and a reconnect longer than 5 s: the count returns to 2.
- `closeAllRedisClients()`: the count is 0.
- Extension cache: TTL is set, `clear()` removes every key, and a rolled-back write is not cached.

Run the count tests against the old code first and confirm they fail.

**Local stack**

Repeat 2.3 and add extension settings, ticket edits that notify, and API-key requests. Pass: no growth in the server's open
connections or in `total_connections_received` after warm-up.

## 10. After deployment (read-only)

Count connections per pod IP without printing full client rows. Supply authentication from the pod's own secret and never
echo it:

```sh
redis-cli --no-auth-warning CLIENT LIST | sed -nE 's/.* addr=([0-9.]+):.*/\1/p' | sort | uniq -c | sort -rn
redis-cli --no-auth-warning INFO stats | grep -E 'total_connections_received|rejected_connections'
```

Check at 15 minutes, 2 hours and 24 hours. The 2-hour check must pass the 1-hour idle timeout.

- Each live web pod holds at most 5 connections, excluding open debug streams, with no upward trend.
- `total_connections_received` grows by far less than 1 per second.
- `rejected_connections` does not increase.
- Old pods keep their connections until they exit, so judge only pods on the new image, **including the idle colour**.

If a new pod grows, `getRedisClientStats()` shows whether a dedicated purpose is responsible. If its counts are flat, look for
a client created outside the module.
