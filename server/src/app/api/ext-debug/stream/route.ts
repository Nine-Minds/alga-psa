import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from 'server/src/lib/auth/rbac';
import {
  createDebugStreamClient,
  getDebugStreamPrefix,
} from 'server/src/lib/extensions/debugStream/redis';

/**
 * EE Extension Debug Stream Gateway
 *
 * This route is implemented in the shared server/src/app App Router so that:
 * - We preserve a single Next.js app router root.
 * - We can route both CE/EE requests through the same API surface.
 * - EE-only behavior (debug stream access) is controlled via environment and RBAC.
 *
 * It proxies a filtered SSE stream from the Runner's `/internal/ext-debug/stream`.
 */

export const dynamic = 'force-dynamic';

function json(status: number, body: unknown): NextResponse {
  return new NextResponse(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
    },
  });
}

class HttpResponseError extends Error {
  response: NextResponse;

  constructor(response: NextResponse) {
    super('HTTP_RESPONSE');
    this.response = response;
  }
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function assertAccess(rawExtensionId: string | null) {
  const user = await getCurrentUser();
  if (!user?.tenant) {
    throw new HttpResponseError(json(401, { error: 'Unauthorized' }));
  }
  if (user.user_type !== 'internal' || !await hasPermission(user, 'extension', 'read')) {
    throw new HttpResponseError(json(403, { error: 'Forbidden' }));
  }
  if (!rawExtensionId || !UUID.test(rawExtensionId)) {
    throw new HttpResponseError(json(400, { error: 'Invalid extensionId' }));
  }

  const tenantId = user.tenant;
  const extensionId = rawExtensionId.toLowerCase();
  const { knex } = await createTenantKnex();
  const install = await tenantDb(knex, tenantId).table('tenant_extension_install')
    .where({ registry_id: extensionId }).first('id');
  if (!install) {
    throw new HttpResponseError(json(404, { error: 'Extension installation not found' }));
  }
  return { tenantId, extensionId };
}

export async function GET(req: NextRequest): Promise<Response> {
  try {
    const url = req.nextUrl;
    const searchParams = url.searchParams;

    const { tenantId, extensionId } = await assertAccess(searchParams.get('extensionId'));
    const installId = searchParams.get('installId');
    const requestId = searchParams.get('requestId');

    const normalizedInstall = installId?.trim().toLowerCase() || null;
    const normalizedRequest = requestId?.trim().toLowerCase() || null;
    const streamKeys = buildStreamKeys(extensionId, tenantId);

    const redisClient = await createDebugStreamClient();
    const stream = createSseStream({
      redisClient,
      streamKeys,
      extensionId,
      tenantId,
      installId: normalizedInstall,
      requestId: normalizedRequest,
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      },
    });
  } catch (err: unknown) {
    if (err instanceof HttpResponseError) {
      return err.response;
    }
    if (err instanceof NextResponse || err instanceof Response) {
      return err;
    }
    console.error('[ext-debug] unexpected error');
    return json(500, { error: 'Internal error' });
  }
}

type DebugEvent = {
  ts: string;
  level: string;
  stream: string;
  tenantId?: string;
  extensionId?: string;
  installId?: string;
  requestId?: string;
  versionId?: string;
  contentHash?: string;
  message: string;
  truncated: boolean;
};

type StreamOptions = {
  redisClient: Awaited<ReturnType<typeof createDebugStreamClient>>;
  streamKeys: string[];
  extensionId: string;
  tenantId: string;
  installId: string | null;
  requestId: string | null;
};

function buildStreamKeys(extensionId: string, tenantId: string): string[] {
  return [`${getDebugStreamPrefix()}${tenantId.toLowerCase()}:${extensionId}`];
}

function mapRedisEvent(
  fields: Record<string, string>,
  fallbackExtensionId: string,
  fallbackTenantId: string | null,
): DebugEvent {
  return {
    ts: fields.ts || new Date().toISOString(),
    level: fields.level || 'info',
    stream: fields.stream || 'log',
    tenantId: fields.tenant || fallbackTenantId || undefined,
    extensionId: fields.extension || fallbackExtensionId,
    installId: fields.install || undefined,
    requestId: fields.request || undefined,
    versionId: fields.version || undefined,
    contentHash: fields.content_hash || undefined,
    message: fields.message || '',
    truncated: fields.truncated === '1' || fields.truncated === 'true',
  };
}

function passthroughFilter(event: DebugEvent, opts: { installId: string | null; requestId: string | null }) {
  if (opts.installId && event.installId?.toLowerCase() !== opts.installId) {
    return false;
  }
  if (opts.requestId && event.requestId?.toLowerCase() !== opts.requestId) {
    return false;
  }
  return true;
}

function createSseStream(options: StreamOptions): ReadableStream {
  const encoder = new TextEncoder();
  const lastIds = new Map(options.streamKeys.map((key) => [key, '$']));

  let cleanup: (() => Promise<void>) | null = null;

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;

      cleanup = async () => {
        if (closed) return;
        closed = true;
        await options.redisClient.quit().catch(() => options.redisClient.disconnect());
      };

      const resolveTailCount = (): number => {
        const raw = process.env.EXT_DEBUG_SSE_TAIL_COUNT;
        const parsed = raw ? Number(raw) : 200;
        if (!Number.isFinite(parsed) || parsed <= 0) return 0;
        // Streams are capped server-side by RUNNER_DEBUG_REDIS_MAXLEN (default 2000),
        // so a hard clamp keeps worst-case initial payload bounded.
        return Math.min(2000, Math.floor(parsed));
      };

      const seedTail = async () => {
        const tailCount = resolveTailCount();
        if (tailCount <= 0) return;

        for (const key of options.streamKeys) {
          if (closed) return;
          try {
            const tail = await options.redisClient.xRevRange(key, '+', '-', {
              COUNT: tailCount,
            });

            if (!tail || tail.length === 0) {
              continue;
            }

            // xRevRange returns newest→oldest; emit oldest→newest for readability.
            const chronological = [...tail].reverse();
            const newestId = tail[0]?.id;
            if (newestId) {
              lastIds.set(key, newestId);
            }

            for (const message of chronological) {
              const event = mapRedisEvent(
                message.message,
                options.extensionId,
                options.tenantId,
              );
              if (!passthroughFilter(event, { installId: options.installId, requestId: options.requestId })) {
                continue;
              }
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
            }
          } catch (err) {
            // If the tail read fails (e.g. key missing or transient redis error),
            // fall back to streaming-only mode.
            console.error('[ext-debug] redis tail read error');
          }
        }
      };

      const pump = async () => {
        await seedTail();
        while (!closed) {
          try {
            const descriptors = options.streamKeys.map((key) => ({
              key,
              id: lastIds.get(key) ?? '$',
            }));
            const entries = await options.redisClient.xRead(descriptors, {
              BLOCK: 5000,
              COUNT: 100,
            });

            if (!entries) {
              continue;
            }

            for (const entry of entries) {
              const streamName = entry.name;
              for (const message of entry.messages) {
                lastIds.set(streamName, message.id);
                const event = mapRedisEvent(
                  message.message,
                  options.extensionId,
                  options.tenantId,
                );
                if (!passthroughFilter(event, { installId: options.installId, requestId: options.requestId })) {
                  continue;
                }
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
              }
            }
          } catch (err) {
            if (closed) {
              break;
            }
            console.error('[ext-debug] redis stream error');
            controller.error(err);
            if (cleanup) {
              await cleanup();
            }
            return;
          }
        }
      };

      void pump();
    },
    async cancel() {
      if (cleanup) {
        await cleanup();
      }
    },
  });

  return stream;
}

/**
 * Polling fallback for environments where SSE/EventSource doesn't work.
 * Returns JSON array of events since the given `lastId` cursor.
 */
type PollOptions = Omit<StreamOptions, 'redisClient'> & {
  lastId: string | null;
  count?: number;
};

async function pollEvents(options: PollOptions): Promise<{ events: DebugEvent[]; lastId: string }> {
  const redisClient = await createDebugStreamClient();
  const startId = options.lastId || '0';
  const events: DebugEvent[] = [];
  let newestId = startId;

  try {
    const descriptors = options.streamKeys.map((key) => ({
      key,
      id: startId,
    }));

    // Non-blocking read for polling
    const entries = await redisClient.xRead(descriptors, {
      COUNT: options.count || 100,
    });

    if (entries) {
      for (const entry of entries) {
        for (const message of entry.messages) {
          // Track the newest ID we've seen
          if (message.id > newestId) {
            newestId = message.id;
          }

          const event = mapRedisEvent(
            message.message,
            options.extensionId,
            options.tenantId,
          );

          if (!passthroughFilter(event, { installId: options.installId, requestId: options.requestId })) {
            continue;
          }

          events.push(event);
        }
      }
    }
  } finally {
    await redisClient.quit().catch(() => redisClient.disconnect());
  }

  return { events, lastId: newestId };
}

/**
 * POST handler for polling mode.
 * Body: { lastId?: string }
 * Returns: { events: DebugEvent[], lastId: string }
 */
export async function POST(req: NextRequest): Promise<Response> {
  try {
    const url = req.nextUrl;
    const searchParams = url.searchParams;

    const { tenantId, extensionId } = await assertAccess(searchParams.get('extensionId'));
    const installId = searchParams.get('installId');
    const requestId = searchParams.get('requestId');

    const normalizedInstall = installId?.trim().toLowerCase() || null;
    const normalizedRequest = requestId?.trim().toLowerCase() || null;
    const streamKeys = buildStreamKeys(extensionId, tenantId);



    let body: { lastId?: string } = {};
    try {
      body = await req.json();
    } catch {
      // Empty body is fine, will use default lastId
    }


    const result = await pollEvents({
      streamKeys,
      extensionId,
      tenantId,
      installId: normalizedInstall,
      requestId: normalizedRequest,
      lastId: typeof body?.lastId === 'string' ? body.lastId : null,
    });


    return json(200, result);
  } catch (err: unknown) {
    if (err instanceof HttpResponseError) {
      return err.response;
    }
    if (err instanceof NextResponse || err instanceof Response) {
      return err;
    }
    console.error('[ext-debug] poll error');
    return json(500, { error: 'Internal error' });
  }
}
