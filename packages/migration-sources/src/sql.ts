/**
 * The read-only SQL client a database source is pulled through.
 *
 * Three things make it safe to point at a customer's production database:
 *
 *  - **It can only read.** The session asks for read-only intent, and the only
 *    statements it ever runs are the constants a puller declares. Nothing is
 *    concatenated: the keyset position, the since date and the excluded board
 *    ids are bound parameters (FR44).
 *  - **It is polite.** Rows are streamed as they arrive and read in keyset
 *    batches ordered by primary key, so every query is short and a pull of a
 *    280 MB table never holds a table lock or a feed in memory (FR45/NFR1/NFR4).
 *    `READ UNCOMMITTED` keeps a long export out of the source's own users' way.
 *  - **It goes where the product allows.** The host is resolved and classified
 *    by the same policy the HTTP client uses — private, loopback, link-local
 *    and metadata addresses refused unless the deployment permits them — and
 *    the connection is pinned to the validated address by handing the driver a
 *    socket we opened ourselves (FR32). With a proxy configured, that socket is
 *    a `CONNECT` tunnel and TLS is negotiated inside it (FR34e).
 *
 * TLS is not optional (FR35). `strict` is TDS 8.0, which cloud-hosted
 * ConnectWise requires; `mandatory` is negotiated encryption. Trusting an
 * unverified certificate is an explicit choice on the connection, recorded in
 * its summary and shown as a warning on the job — and honoured in both modes,
 * which for `strict` means `installStrictTrustOverride` makes the handshake the
 * driver would otherwise make with a verification it has no flag to turn off.
 */
import net from 'node:net';
import { UnsafeUrlError, type LookupFn } from '@alga-psa/core/net/safeFetch';
import { PullError, type PullOutboundPolicy } from './framework';
import { openProxyTunnel, resolvePullAddress } from './transport';

export type PullSqlEncryption = 'strict' | 'mandatory';

export interface PullSqlConnectionSettings {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  /** `strict` is TDS 8.0; `mandatory` negotiates encryption after the prelogin. */
  encryption: PullSqlEncryption;
  /** An explicit opt-in, recorded on the connection and warned about. */
  trustServerCertificate: boolean;
}

/** A bound parameter. The type is named here so statements stay driver-free. */
export interface PullSqlParameter {
  name: string;
  type: 'int' | 'bigint' | 'nvarchar' | 'datetime2';
  value: string | number | null;
}

export interface PullSqlStatement {
  /** A constant. Only its parameters vary (FR44). */
  sql: string;
  parameters?: readonly PullSqlParameter[];
}

export type PullSqlRow = Record<string, string | number | boolean | null>;

export interface PullSqlSession {
  /** Stream one statement's rows; resolves with how many there were. */
  stream(statement: PullSqlStatement, onRow: (row: PullSqlRow) => void | Promise<void>): Promise<number>;
  /** The first column of the first row, as a number; null when there is none. */
  count(statement: PullSqlStatement): Promise<number | null>;
  close(): Promise<void>;
  /** The address this session actually connected to (FR34c). */
  readonly address: string;
}

export interface PullSqlSessionOptions {
  settings: PullSqlConnectionSettings;
  policy?: PullOutboundPolicy;
  lookup?: LookupFn;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export type PullSqlOpener = (options: PullSqlSessionOptions) => Promise<PullSqlSession>;

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
/** One query's own limit; a pull has none (FR25), but a batch must not hang. */
const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Open a session with the real driver.
 *
 * `tedious` is imported here rather than at module load so that nothing which
 * merely reads a puller's descriptors — the CLI, the web server rendering the
 * Connect tab — pulls a SQL Server driver into its graph.
 */
export const openPullSqlSession: PullSqlOpener = async (options) => {
  const { settings } = options;
  const connectTimeout = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const requestTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  // The product's own check, before anything is dialled and before a proxy is
  // asked for a tunnel: the proxy refusing a private destination is a second
  // line of defence, not the first.
  const resolved = await resolvePullAddress(settings.host, options.policy, options.lookup)
    .catch((error: unknown) => { throw translateSqlFailure(error, settings, null); });

  const tedious = await import('tedious').catch((error: unknown) => {
    throw new PullError('source_pull_failed',
      `This installation has no SQL Server driver available: ${error instanceof Error ? error.message : String(error)}`);
  });

  const config = pullSqlDriverConfig(settings, {
    connectTimeout,
    requestTimeout,
    readUncommitted: tedious.ISOLATION_LEVEL.READ_UNCOMMITTED,
  });
  const connection = new tedious.Connection({
    ...config,
    options: {
      ...config.options,
      // The connection is pinned to the address the policy validated, or opened
      // through the deployment's proxy. Either way the driver never resolves
      // the host itself, so a name cannot resolve to one address for the check
      // and another for the connection.
      connector: async () => (options.policy?.proxy
        ? openProxyTunnel(options.policy.proxy, settings.host, settings.port, connectTimeout)
        : openPinnedSocket(resolved.address, settings.port, connectTimeout)),
    },
  });

  // On a strict connection the driver ignores the certificate opt-in, so this
  // session makes that handshake itself — or refuses, rather than connect while
  // the job claims verification was waived.
  if (settings.encryption === 'strict' && settings.trustServerCertificate
    && !installStrictTrustOverride(connection as unknown as TlsWrappingConnection, settings)) {
    throw new PullError('source_tls_failed',
      'This installation\'s SQL Server driver cannot be asked to accept an unverified certificate on a '
      + 'strict (TDS 8.0) connection. Choose negotiated encryption on the connection instead.');
  }

  await new Promise<void>((resolve, reject) => {
    connection.once('connect', (error?: Error) => (error
      ? reject(translateSqlFailure(error, settings, resolved.address))
      : resolve()));
    connection.connect();
  }).catch(async (error: unknown) => {
    connection.close();
    throw error;
  });

  const session: PullSqlSession = {
    address: resolved.address,
    async stream(statement, onRow) {
      let rows = 0;
      await new Promise<void>((resolve, reject) => {
        const request = new tedious.Request(statement.sql, (error?: Error | null) => (error
          ? reject(translateSqlFailure(error, settings, resolved.address))
          : resolve()));
        for (const parameter of statement.parameters ?? []) {
          request.addParameter(parameter.name, sqlType(tedious, parameter.type), parameter.value);
        }
        // One row at a time, as the server sends it: a batch is bounded by the
        // statement, and nothing accumulates here.
        request.on('row', (columns: Record<string, { value: unknown }>) => {
          rows += 1;
          const row: PullSqlRow = {};
          for (const [name, column] of Object.entries(columns)) row[name] = normalize(column?.value);
          const result = onRow(row);
          if (result instanceof Promise) {
            // A sink that needs to flush pauses the stream rather than queueing.
            request.pause();
            result.then(() => request.resume(), reject);
          }
        });
        connection.execSql(request);
      });
      return rows;
    },
    async count(statement) {
      let value: number | null = null;
      await session.stream(statement, (row) => {
        const first = Object.values(row)[0];
        value = typeof first === 'number' ? first : Number(first ?? NaN);
        if (!Number.isFinite(value)) value = null;
      });
      return value;
    },
    async close() {
      await closePullSqlConnection(connection);
    },
  };
  return session;
};

/**
 * The driver configuration a connection's settings imply — separate from the
 * connecting, so the choices it encodes (TDS 8.0 for `strict`, negotiated TLS
 * for `mandatory`, an unverified certificate only when the operator opted in,
 * read-only intent, `READ UNCOMMITTED`) can be asserted without a server.
 */
export function pullSqlDriverConfig(
  settings: PullSqlConnectionSettings,
  runtime: { connectTimeout: number; requestTimeout: number; readUncommitted: number },
): {
  server: string;
  authentication: { type: 'default'; options: { userName: string; password: string } };
  options: Record<string, unknown>;
} {
  return {
    // The host name, not the address: TLS server-name verification and SNI must
    // see what the operator typed. The pinned socket is what fixes the address.
    server: settings.host,
    authentication: {
      type: 'default',
      options: { userName: settings.username, password: settings.password },
    },
    options: {
      port: settings.port,
      database: settings.database,
      // 'strict' is TDS 8.0: TLS is established before the prelogin, which is
      // what Azure-hosted SQL Server requires. 'mandatory' is the negotiated
      // encryption older servers offer — never no encryption at all (FR35).
      encrypt: settings.encryption === 'strict' ? 'strict' : true,
      // Read by the driver on the negotiated path only; a strict connection's
      // handshake is `installStrictTrustOverride`'s to make.
      trustServerCertificate: settings.trustServerCertificate,
      // FR47: this session reads, and says so to the server.
      readOnlyIntent: true,
      isolationLevel: runtime.readUncommitted,
      connectionIsolationLevel: runtime.readUncommitted,
      connectTimeout: runtime.connectTimeout,
      requestTimeout: runtime.requestTimeout,
      useColumnNames: true,
      rowCollectionOnDone: false,
      rowCollectionOnRequestCompletion: false,
    },
  };
}

/** Only what the certificate opt-in needs of a driver connection. */
export interface TlsWrappingConnection {
  /** `tedious`' own strict handshake, the method this replaces. */
  wrapWithTls?: unknown;
}

/** Enough of a TLS socket to await its handshake; the driver's type is dynamic. */
interface TlsSocketLike {
  once(event: string, listener: (error?: Error) => void): unknown;
  removeListener(event: string, listener: (error?: Error) => void): unknown;
  destroy(): void;
}

export type TlsConnectFn = (options: Record<string, unknown>) => TlsSocketLike;

/**
 * Make the certificate opt-in mean something on a strict connection.
 *
 * `tedious` honours `trustServerCertificate` only where it negotiates
 * encryption after the prelogin: there it builds `rejectUnauthorized` from the
 * flag. A `strict` connection is TLS *before* the prelogin, established by the
 * driver's own `wrapWithTls`, and that `tls.connect` call passes no
 * `rejectUnauthorized` at all — so Node verifies, and the opt-in is silently
 * ignored (the same in the installed 19.2.2 and in 20.4.4, so there is no
 * version to upgrade to). An on-prem SQL Server's auto-generated certificate is
 * self-signed, which made the mode the form offers first the one mode in which
 * "accept a certificate this server cannot prove" could not be accepted — and
 * the job then said it had been.
 *
 * So this connection makes that handshake: the driver's own options, down to
 * the empty-fragment workaround older servers need, plus the verification the
 * operator asked to do without. Assigned to the instance, which is what
 * `connectOnPort` calls it on; a driver that no longer has the method to
 * replace returns false here and is refused rather than connected, so `strict`
 * plus the opt-in either waives verification or says it could not.
 */
export function installStrictTrustOverride(
  connection: TlsWrappingConnection,
  settings: Pick<PullSqlConnectionSettings, 'host'>,
  deps: { tlsConnect?: TlsConnectFn } = {},
): boolean {
  if (typeof connection.wrapWithTls !== 'function') return false;
  connection.wrapWithTls = async (socket: net.Socket, signal?: AbortSignal): Promise<TlsSocketLike> => {
    const connect = deps.tlsConnect
      ?? ((await import('node:tls')).connect as unknown as TlsConnectFn);
    const { constants } = await import('node:crypto');
    return new Promise<TlsSocketLike>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(signal.reason instanceof Error ? signal.reason : new Error('The connection was cancelled'));
        return;
      }
      const encrypted = connect({
        host: settings.host,
        socket,
        ALPNProtocols: ['tds/8.0'],
        // What the driver sends: the name as typed, and nothing when the
        // operator typed an address, which no certificate has a name for.
        servername: net.isIP(settings.host) ? '' : settings.host,
        // The opt-in, finally doing what it says.
        rejectUnauthorized: false,
        // The driver's own secure context sets this: older SQL Server instances
        // on older Windows trip over OpenSSL's BEAST workaround, and a browser
        // exploit is not this connection's problem.
        secureOptions: constants.SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS,
      });
      const done = (error?: Error): void => {
        encrypted.removeListener('error', onError);
        encrypted.removeListener('secureConnect', onConnect);
        signal?.removeEventListener('abort', onAbort);
        if (!error) {
          resolve(encrypted);
          return;
        }
        encrypted.destroy();
        reject(error);
      };
      const onError = (error?: Error): void => done(error ?? new Error('The encrypted connection failed'));
      const onConnect = (): void => done();
      const onAbort = (): void => done(
        signal?.reason instanceof Error ? signal.reason : new Error('The connection was cancelled'),
      );
      encrypted.once('error', onError);
      encrypted.once('secureConnect', onConnect);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
  return true;
}

/** How long a teardown may take before the pull stops waiting for it. */
const CLOSE_TIMEOUT_MS = 10_000;

/** Only what closing needs; the driver's own type is behind a dynamic import. */
interface ClosablePullSqlConnection {
  close(): void;
  once(event: string, listener: () => void): unknown;
  /** `tedious` sets this when the connection has ended, however it ended. */
  closed?: boolean;
}

/**
 * Close a session, and never wait for ever to do it.
 *
 * `close()` is called from a `finally`, which means it runs on the failure path
 * too — and that is exactly where the driver has already ended the connection:
 * a socket that was reset emits `end` before anything asks it to close, and
 * `close()` on a connection that is already in its final state does nothing at
 * all. Waiting for a second `end` that cannot come turned a failed pull into a
 * pull that hung until the activity timed out, with the real cause — a refused
 * login, a dropped connection — never recorded. A connection that has already
 * ended resolves at once; one that will not end is given a bounded wait and
 * then let go, so the error the `finally` is unwinding is the one the operator
 * is told about.
 */
export function closePullSqlConnection(
  connection: ClosablePullSqlConnection,
  timeoutMs: number = CLOSE_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve) => {
    if (connection.closed === true) {
      resolve();
      return;
    }
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    // A pending teardown timer must not be a reason for the process to live on.
    (timer as unknown as { unref?: () => void }).unref?.();
    connection.once('end', finish);
    // The other way a driver connection ends. Listening for it also keeps a
    // teardown-time socket error from reaching the process as unhandled.
    connection.once('error', finish);
    try {
      connection.close();
    } catch {
      finish();
    }
  });
}

/** A socket to the validated address, and to nothing else. */
function openPinnedSocket(address: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    socket.setTimeout(timeoutMs);
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.once('timeout', () => fail(new Error(`ETIMEDOUT connecting to ${address}:${port}`)));
    socket.once('connect', () => {
      socket.setTimeout(0);
      socket.removeListener('error', fail);
      resolve(socket);
    });
  });
}

type TediousTypes = typeof import('tedious')['TYPES'];

function sqlType(tedious: { TYPES: TediousTypes }, type: PullSqlParameter['type']): TediousTypes[keyof TediousTypes] {
  switch (type) {
    case 'int': return tedious.TYPES.Int;
    case 'bigint': return tedious.TYPES.BigInt;
    case 'datetime2': return tedious.TYPES.DateTime2;
    default: return tedious.TYPES.NVarChar;
  }
}

/** A value the sink can serialize: dates as ISO, buffers dropped. */
function normalize(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'object') return String(value);
  return value as string | number | boolean;
}

/**
 * The operator's vocabulary, not the driver's. A refused login, a missing
 * permission, a table that is not there and an address the firewall never let
 * through have four different fixes, and none of them is "try again".
 */
export function translateSqlFailure(
  error: unknown,
  settings: Pick<PullSqlConnectionSettings, 'host' | 'port' | 'database'>,
  address: string | null,
): PullError {
  if (error instanceof PullError) return error;
  if (error instanceof UnsafeUrlError) {
    return new PullError('source_address_refused',
      `${settings.host} is not an address a migration may connect to: ${error.message}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code ?? '';
  const where = address ? ` (the attempt came from ${address})` : '';

  if (code === 'ELOGIN' || /login failed/i.test(message)) {
    return new PullError('source_auth_failed',
      `The database refused the login for ${settings.database}: ${message}`, { address });
  }
  if (/permission was denied|is not allowed|not have permission/i.test(message)) {
    return new PullError('source_permission_missing',
      `The login connected but may not read what the import needs: ${message}`, { address });
  }
  if (/invalid object name|invalid column name/i.test(message)) {
    return new PullError('source_feed_missing',
      `The database does not have something this import reads: ${message}`, { address });
  }
  if (/certificate|self[- ]signed|ssl|tls/i.test(message) || code === 'ESOCKET' && /certificate/i.test(message)) {
    return new PullError('source_tls_failed',
      `The encrypted connection to ${settings.host} could not be established: ${message}`, { address });
  }
  if (code === 'ETIMEOUT' || code === 'ESOCKET' || /ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|ECONNRESET|socket hang up/i.test(message)) {
    return new PullError('source_unreachable',
      `${settings.host}:${settings.port} did not accept a connection${where}: ${message}`,
      { address, retryable: true });
  }
  if (code === 'ERESCON' || code === 'EREQUEST') {
    return new PullError('source_pull_failed', `The database refused a query: ${message}`, { address });
  }
  return new PullError('source_pull_failed', `The database connection failed: ${message}`, { address, retryable: true });
}

// ---------------------------------------------------------------------------
// Keyset batching
// ---------------------------------------------------------------------------

export interface KeysetReadOptions {
  session: PullSqlSession;
  /** Builds the statement for one batch; only its parameters change. */
  statement: (position: { lastKey: number; batchSize: number }) => PullSqlStatement;
  /** The column the statement orders by, whose last value is the position. */
  keyColumn: string;
  batchSize: number;
  /** Where to continue from; 0 starts at the beginning. */
  lastKey?: number;
  signal?: AbortSignal;
  /** Called once per batch, with the rows in key order. */
  onBatch: (rows: PullSqlRow[], lastKey: number) => Promise<void> | void;
}

/**
 * Read a table in keyset batches, which is what makes a SQL pull resumable:
 * every batch ends at a primary key, and that key is the whole of the position
 * a later attempt continues from (FR45/FR24).
 *
 * Keyset, not `OFFSET`: an offset scan re-reads everything it skips, so the
 * last batch of a 540,000-row table would cost as much as the whole table.
 */
export async function readKeysetBatches(options: KeysetReadOptions): Promise<{ rows: number; lastKey: number }> {
  let lastKey = options.lastKey ?? 0;
  let total = 0;
  for (;;) {
    if (options.signal?.aborted) throw new PullError('source_pull_failed', 'The pull was cancelled');
    const batch: PullSqlRow[] = [];
    await options.session.stream(
      options.statement({ lastKey, batchSize: options.batchSize }),
      (row) => { batch.push(row); },
    );
    if (batch.length === 0) return { rows: total, lastKey };
    const last = batch[batch.length - 1][options.keyColumn];
    const next = typeof last === 'number' ? last : Number(last);
    if (!Number.isFinite(next) || next <= lastKey) {
      // Without a strictly increasing key the loop would not terminate; stop
      // rather than read the same batch for ever.
      throw new PullError('source_pull_failed',
        `The source returned a batch whose ${options.keyColumn} did not advance; the pull stopped rather than repeat it`);
    }
    lastKey = next;
    total += batch.length;
    await options.onBatch(batch, lastKey);
    if (batch.length < options.batchSize) return { rows: total, lastKey };
  }
}
