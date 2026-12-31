import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import { ControlError } from '@alga-psa/emulator-host';
import { YEASTAR_ROUTE_SEGMENTS, yeastarRouteUrl } from '@alga-psa/ee-yeastar/lib/routeConstants';
import { yeastarSignature } from '@alga-psa/ee-yeastar/lib/signature';

/** Where the emulated PBX pushes its events, and the secret it signs them with. */
export interface YeastarTarget {
  baseUrl: string;
  tenantSlug: string;
  signingSecret: string;
}

export interface YeastarExchange {
  action: string;
  request: { method: string; path: string; url: string; signature: string; body: unknown };
  response: { status: number; body: unknown };
}

export interface PbxApp {
  clientId: string;
  clientSecret: string;
}

export interface PbxExtension {
  number: string;
  email_addr: string;
  caller_id_name: string;
  status: string;
}

export interface PbxRecording {
  file: string;
  call_id: string;
  time_start: string;
}

export interface PbxToken {
  token: string;
  refreshToken: string;
  clientId: string;
  issuedAt: string;
  expiresAt: string;
  refreshExpiresAt: string;
}

export interface DialRecord {
  caller: string;
  callee: string;
  at: string;
}

export const ACCESS_TOKEN_TTL_SECONDS = 1800;
export const REFRESH_TOKEN_TTL_SECONDS = 86_400;
/** The PBX keeps at most eight valid access tokens per API application. */
export const MAX_VALID_TOKENS = 8;

const DEFAULT_RECORDING_BYTES = Buffer.from('RIFF....WAVEfmt ', 'latin1');
const DEFAULT_SN = '3633xxxxxxxx';

type FetchImpl = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string> }>;

function redactKey(value: string): string {
  if (!value) return '';
  return value.length <= 4 ? '••••' : `••••${value.slice(-4)}`;
}

export interface SendCallStateInput {
  callId?: string;
  extension: string;
  /** ALERT, RING, ANSWER, ANSWERED, BYE, HOLD … */
  memberStatus: string;
  callerNumber?: string;
  callerName?: string;
}

export interface SendCallEndInput {
  callId?: string;
  type?: 'inbound' | 'outbound' | 'internal';
  status?: string;
  callFrom: string;
  callTo: string;
  callDuration?: number;
  talkDuration?: number;
  timeStart?: string;
  recording?: string;
}

/**
 * Both halves of a P-Series PBX: the Open API that AlgaPSA calls (tokens,
 * extensions, recording downloads, dial) and the Webhook Event Push that dials
 * AlgaPSA back with signed 30011/30012 events, recording every exchange.
 */
export class YeastarEmulatorCore implements EmulatorCore {
  private target: YeastarTarget = { baseUrl: '', tenantSlug: '', signingSecret: '' };
  readonly exchanges: YeastarExchange[] = [];
  /** Injectable so unit tests can drive the push loop without a live server. */
  fetchImpl: FetchImpl = (url, init) => (globalThis.fetch as unknown as FetchImpl)(url, init);

  readonly apps = new Map<string, PbxApp>();
  readonly extensions = new Map<string, PbxExtension>();
  readonly recordings = new Map<string, PbxRecording>();
  private readonly recordingBytes = new Map<string, Buffer>();
  /** Insertion-ordered, so the oldest token is the one the cap evicts. */
  readonly tokens = new Map<string, PbxToken>();
  readonly dials: DialRecord[] = [];
  tokenInvalid = false;

  private nextCallId = 1;

  constructor(private readonly env: HostEnv) {}

  reset(): void {
    this.target = { baseUrl: '', tenantSlug: '', signingSecret: '' };
    this.exchanges.length = 0;
    for (const map of [this.apps, this.extensions, this.recordings, this.recordingBytes, this.tokens]) {
      map.clear();
    }
    this.dials.length = 0;
    this.tokenInvalid = false;
    this.nextCallId = 1;
  }

  snapshot(): unknown {
    return {
      target: this.target,
      apps: [...this.apps.values()],
      extensions: [...this.extensions.values()],
      recordings: [...this.recordings.values()].map((recording) => ({
        ...recording,
        bytesBase64: this.recordingBytes.get(recording.file)?.toString('base64'),
      })),
      nextCallId: this.nextCallId,
    };
  }

  restore(state: unknown): void {
    const s = (state ?? {}) as Partial<{
      target: YeastarTarget;
      apps: PbxApp[];
      extensions: PbxExtension[];
      recordings: Array<PbxRecording & { bytesBase64?: string }>;
      nextCallId: number;
    }>;
    if (s.target) this.target = { ...this.target, ...s.target };
    for (const app of s.apps ?? []) this.apps.set(app.clientId, app);
    for (const extension of s.extensions ?? []) this.extensions.set(extension.number, extension);
    for (const { bytesBase64, ...recording } of s.recordings ?? []) {
      this.recordings.set(recording.file, recording);
      if (bytesBase64) this.recordingBytes.set(recording.file, Buffer.from(bytesBase64, 'base64'));
    }
    if (typeof s.nextCallId === 'number') this.nextCallId = s.nextCallId;
  }

  // ---- Webhook Event Push: dials AlgaPSA ----

  configure(input: Partial<YeastarTarget>): YeastarTarget {
    this.target = {
      baseUrl: input.baseUrl ?? this.target.baseUrl,
      tenantSlug: input.tenantSlug ?? this.target.tenantSlug,
      signingSecret: input.signingSecret ?? this.target.signingSecret,
    };
    return this.redactedTarget();
  }

  redactedTarget(): YeastarTarget {
    return {
      baseUrl: this.target.baseUrl,
      tenantSlug: this.target.tenantSlug,
      signingSecret: redactKey(this.target.signingSecret),
    };
  }

  private eventsUrl(): string {
    if (!this.target.baseUrl || !this.target.tenantSlug) {
      throw new ControlError(400, 'Run the configure action before sending events.');
    }
    return yeastarRouteUrl(this.target.baseUrl, this.target.tenantSlug, YEASTAR_ROUTE_SEGMENTS.events);
  }

  /**
   * One signed delivery. The signature covers the exact bytes sent, so the
   * body is serialized once and both hashed and posted from that string.
   */
  private async push(action: string, body: Record<string, unknown>): Promise<YeastarExchange> {
    const url = this.eventsUrl();
    const raw = JSON.stringify(body);
    const signature = yeastarSignature(raw, this.target.signingSecret);
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': signature },
      body: raw,
    });

    let responseBody: unknown = null;
    try {
      responseBody = await response.json();
    } catch {
      responseBody = null;
    }

    const exchange: YeastarExchange = {
      action,
      request: { method: 'POST', path: new URL(url).pathname, url, signature, body },
      response: { status: response.status, body: responseBody },
    };
    this.exchanges.push(exchange);
    return exchange;
  }

  /** The PBX's own Test button: `{"event":"test"}`, any 2xx counts as success. */
  async sendTestEvent(): Promise<YeastarExchange> {
    return this.push('send-test-event', { event: 'test', sn: DEFAULT_SN });
  }

  /** 30011 Call Status Changed, with the trunk-side member beside the extension. */
  async sendCallState(input: SendCallStateInput): Promise<YeastarExchange> {
    const callId = input.callId ?? `call-${this.nextCallId++}`;
    const members: Array<Record<string, unknown>> = [];
    if (input.callerNumber) {
      members.push({
        inbound: {
          from: input.callerNumber,
          from_name: input.callerName ?? '',
          to: input.extension,
          member_status: 'ANSWER',
        },
      });
    }
    members.push({ extension: { number: input.extension, member_status: input.memberStatus } });
    // The PBX serializes msg as a JSON string.
    return this.push('send-call-state', {
      type: 30011,
      sn: DEFAULT_SN,
      msg: JSON.stringify({ call_id: callId, members }),
    });
  }

  /** 30012 Call End Details. */
  async sendCallEnd(input: SendCallEndInput): Promise<YeastarExchange> {
    const callId = input.callId ?? `call-${this.nextCallId++}`;
    const timeStart = input.timeStart ?? this.env.clock.now().toISOString().replace('T', ' ').slice(0, 19);
    const msg: Record<string, unknown> = {
      call_id: callId,
      uid: callId,
      time_start: timeStart,
      call_from: input.callFrom,
      call_to: input.callTo,
      call_duration: input.callDuration ?? 0,
      talk_duration: input.talkDuration ?? 0,
      status: input.status ?? 'ANSWERED',
      type: input.type ?? 'inbound',
    };
    if (input.recording) msg.recording = input.recording;
    return this.push('send-call-end', { type: 30012, sn: DEFAULT_SN, msg: JSON.stringify(msg) });
  }

  // ---- PBX: seeds ----

  seedApp(input: { clientId: string; clientSecret: string }): PbxApp {
    const app: PbxApp = { clientId: input.clientId, clientSecret: input.clientSecret };
    this.apps.set(app.clientId, app);
    return { ...app, clientSecret: redactKey(app.clientSecret) };
  }

  seedExtension(input: { number: string; email?: string; callerIdName?: string; status?: string }): PbxExtension {
    const extension: PbxExtension = {
      number: input.number,
      email_addr: input.email ?? '',
      caller_id_name: input.callerIdName ?? '',
      status: input.status ?? 'Idle',
    };
    this.extensions.set(extension.number, extension);
    return extension;
  }

  seedRecording(input: { file: string; callId?: string; timeStart?: string; bytesBase64?: string }): PbxRecording {
    const recording: PbxRecording = {
      file: input.file,
      call_id: input.callId ?? '',
      time_start: input.timeStart ?? this.env.clock.now().toISOString(),
    };
    this.recordings.set(recording.file, recording);
    this.recordingBytes.set(
      recording.file,
      input.bytesBase64 ? Buffer.from(input.bytesBase64, 'base64') : DEFAULT_RECORDING_BYTES,
    );
    return recording;
  }

  recordingBytesFor(file: string): Buffer | null {
    if (!this.recordings.has(file)) return null;
    return this.recordingBytes.get(file) ?? DEFAULT_RECORDING_BYTES;
  }

  // ---- PBX: tokens ----

  private randomHex(bytes: number): string {
    let out = '';
    for (let i = 0; i < bytes; i++) out += Math.floor(this.env.rng() * 256).toString(16).padStart(2, '0');
    return out;
  }

  private pruneExpiredTokens(): void {
    const now = this.env.clock.now().getTime();
    for (const [key, token] of this.tokens) {
      if (new Date(token.refreshExpiresAt).getTime() <= now) this.tokens.delete(key);
    }
  }

  /** Valid access tokens right now; the cap is enforced against this count. */
  validTokenCount(): number {
    const now = this.env.clock.now().getTime();
    let count = 0;
    for (const token of this.tokens.values()) {
      if (new Date(token.expiresAt).getTime() > now) count += 1;
    }
    return count;
  }

  private issue(clientId: string): PbxToken {
    this.pruneExpiredTokens();
    // A ninth token does not fail: the real PBX silently invalidates the
    // oldest one, which is exactly what makes an un-shared token cache break
    // the worker rather than the request that created it.
    while (this.validTokenCount() >= MAX_VALID_TOKENS) {
      const oldest = this.tokens.keys().next();
      if (oldest.done) break;
      this.tokens.delete(oldest.value);
    }
    const issued = this.env.clock.now();
    const token: PbxToken = {
      token: `ys_${this.randomHex(16)}`,
      refreshToken: `ysr_${this.randomHex(16)}`,
      clientId,
      issuedAt: issued.toISOString(),
      expiresAt: new Date(issued.getTime() + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
      refreshExpiresAt: new Date(issued.getTime() + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
    };
    this.tokens.set(token.token, token);
    return token;
  }

  /** `POST get_token`: null when the credentials miss or the fault is armed. */
  issueToken(clientId: string, clientSecret: string): PbxToken | null {
    if (this.tokenInvalid) return null;
    const app = this.apps.get(clientId);
    if (!app || app.clientSecret !== clientSecret) return null;
    return this.issue(clientId);
  }

  /** `POST refresh_token`: the old pair is retired and a new one issued. */
  refreshToken(refreshToken: string): PbxToken | null {
    if (this.tokenInvalid) return null;
    this.pruneExpiredTokens();
    const now = this.env.clock.now().getTime();
    for (const [key, token] of this.tokens) {
      if (token.refreshToken !== refreshToken) continue;
      if (new Date(token.refreshExpiresAt).getTime() <= now) return null;
      this.tokens.delete(key);
      return this.issue(token.clientId);
    }
    return null;
  }

  /** The app behind an access token, or null when unknown or expired. */
  appForToken(accessToken: string | null | undefined): PbxApp | null {
    if (!accessToken) return null;
    const token = this.tokens.get(accessToken);
    if (!token) return null;
    if (new Date(token.expiresAt).getTime() <= this.env.clock.now().getTime()) return null;
    return this.apps.get(token.clientId) ?? null;
  }

  redactedTokens(): { count: number; valid: number; tokens: Array<Omit<PbxToken, 'token' | 'refreshToken'> & { token: string; refreshToken: string }> } {
    return {
      count: this.tokens.size,
      valid: this.validTokenCount(),
      tokens: [...this.tokens.values()].map((token) => ({
        ...token,
        token: redactKey(token.token),
        refreshToken: redactKey(token.refreshToken),
      })),
    };
  }

  // ---- PBX: dial ----

  dial(caller: string, callee: string): DialRecord {
    if (!this.extensions.has(caller)) {
      throw new ControlError(404, `Unknown extension ${caller}`);
    }
    const record: DialRecord = { caller, callee, at: this.env.clock.now().toISOString() };
    this.dials.push(record);
    return record;
  }
}
