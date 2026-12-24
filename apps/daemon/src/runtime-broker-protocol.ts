import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  type BrokerBlockingRuntime,
  type BrokerBlockingSession,
  type LocalQuotaScope,
  PierError,
  type Adapter,
  type NativeChange,
  type NativeStreamUpdate,
  type PierMcpAccess,
  type ProviderProfile,
  type ProviderWireApi,
  type SessionMcpScope,
  type SourceIssueSeverity,
  type StdioMcpServer,
} from '@ai-pier/core';
import type { Binding } from '@ai-pier/core/service';
import type { EventSessionScope } from './storage/event-types.ts';
import type { OperationOutcome } from './storage/types.ts';

export const runtimeBrokerCommand = '__runtime-broker';
export const runtimeBrokerProtocolVersion = 1;
export const DEFAULT_STATUS_PROBE_TIMEOUT_MS = 5_000;
export const GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS = 5_000;

/**
 * Version of the daemon package running this code. The detached broker is a
 * separate long-lived process that outlives daemon upgrades; the attach
 * handshake compares this value so a stale broker built from older code is
 * drained and replaced instead of being pinned for the broker's lifetime.
 */
export function readRuntimeBrokerVersion(): string {
  for (const rel of ['../package.json', '../../../package.json', '../../../../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
        version?: unknown;
      };
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch {
      /* try next candidate */
    }
  }
  return '0.0.0-dev';
}

/**
 * A broker attachment is stale when its host build differs from the connecting
 * daemon, or when the server reports pending fingerprint/config upgrades.
 * A missing brokerVersion means a pre-U23 broker that never reported its build,
 * which must be replaced by the current daemon's broker.
 */
export function brokerAttachmentIsStale(
  snapshot: Pick<BrokerAttachment, 'pendingUpgrade' | 'reloadRecommended' | 'brokerVersion'>,
  hostVersion: string,
): boolean {
  if (snapshot.pendingUpgrade || snapshot.reloadRecommended) return true;
  return snapshot.brokerVersion !== hostVersion;
}

export const brokerRuntimeEnvKeys = [
  'HOME',
  'PIER_RUNTIME_CONFIG',
  'CODEX_HOME',
  'PIER_CODEX_ENDPOINT',
  'PIER_CLAUDE_HOME',
  'CLAUDE_CONFIG_DIR',
  'PIER_AGY_HOME',
  'PIER_ACP_PROFILE',
  'GEMINI_CLI_HOME',
  'OPENCODE_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
] as const;

const daemonOnlyPierEnv = new Set([
  'PIER_PORT',
  'PIER_HOST',
  'PIER_LOG_LEVEL',
  'PIER_STATE_DIR',
  'PIER_RUNTIME_BROKER_IDLE_MS',
  'PIER_PUBLIC_ORIGIN',
  'PIER_PUBLIC_CERT',
  'PIER_PROJECTS',
]);

/**
 * Canonicalize a PATH-like lookup list while preserving first-seen lookup
 * order so newly added CLI bin dirs (e.g. ~/.local/bin) change the broker env
 * digest deterministically without churn from trailing/empty delimiters.
 */
export function normalizeBrokerPathEnv(
  raw: string | undefined,
  pathDelimiter: string = delimiter,
): string | undefined {
  if (!raw) return undefined;
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const segment of raw.split(pathDelimiter)) {
    const trimmed = segment.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    parts.push(trimmed);
  }
  return parts.length > 0 ? parts.join(pathDelimiter) : undefined;
}

function findCaseInsensitiveEnv(env: NodeJS.ProcessEnv, canonicalKey: string): string | undefined {
  const direct = env[canonicalKey];
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const target = canonicalKey.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

const runtimeEnvExactKeys = new Set<string>([
  ...brokerRuntimeEnvKeys,
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);

const runtimeEnvPrefixes = [
  'ANTHROPIC_',
  'CLAUDE_',
  'OPENAI_',
  'CODEX_',
  'GEMINI_',
  'GOOGLE_',
  'OPENCODE_',
  'AGY_',
  'PIER_',
] as const;

export function brokerRuntimeEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const key of brokerRuntimeEnvKeys) {
    if (env[key] !== undefined) selected[key] = env[key]!;
  }
  return selected;
}

/** One-way digest of env vars (including normalized PATH) that affect native CLI lookup, endpoints, auth, proxies, or profiles. */
export function brokerRuntimeEnvDigest(env: NodeJS.ProcessEnv = process.env): string {
  const pairs: [string, string][] = [];
  const normalizedPath = normalizeBrokerPathEnv(findCaseInsensitiveEnv(env, 'PATH'));
  if (normalizedPath) pairs.push(['PATH', normalizedPath]);
  const normalizedPathExt = normalizeBrokerPathEnv(findCaseInsensitiveEnv(env, 'PATHEXT'));
  if (normalizedPathExt) pairs.push(['PATHEXT', normalizedPathExt]);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || daemonOnlyPierEnv.has(key)) continue;
    if (
      runtimeEnvExactKeys.has(key) ||
      runtimeEnvPrefixes.some((prefix) => key.startsWith(prefix))
    ) {
      pairs.push([key, value]);
    }
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
}

export function runtimeBrokerPaths(stateDir: string) {
  let socketPath = join(stateDir, 'runtime-broker.sock');
  if (Buffer.byteLength(socketPath) > 96) {
    const name =
      'pier-rb-' + createHash('sha256').update(stateDir).digest('hex').slice(0, 16) + '.sock';
    socketPath = join(tmpdir(), name);
    if (Buffer.byteLength(socketPath) > 96) socketPath = join('/tmp', name);
  }
  return {
    pidFile: join(stateDir, 'runtime-broker.pid'),
    metaFile: join(stateDir, 'runtime-broker.json'),
    logFile: join(stateDir, 'runtime-broker.log'),
    lockFile: join(stateDir, 'runtime-broker-control.sqlite'),
    socketPath,
  };
}

export interface BrokerDispatchContext {
  requestId: string;
  cwd: string;
  onSettled?: () => void;
}
export const brokerOperationScope = new AsyncLocalStorage<BrokerDispatchContext>();

const BROKER_DETACHED_TAG = Symbol.for('ai-pier.broker_detached');

export class BrokerDetachedError extends PierError {
  readonly [BROKER_DETACHED_TAG] = true;
  static override [Symbol.hasInstance](value: unknown) {
    return (
      value instanceof PierError &&
      Boolean((value as { [BROKER_DETACHED_TAG]?: boolean })[BROKER_DETACHED_TAG])
    );
  }
  constructor() {
    super('delivery_unknown', '服务正在重启，操作已交由托管运行时继续处理，请查询原回执。', 502);
    this.name = 'BrokerDetachedError';
  }
}

export function serializePierError(error: unknown) {
  return error instanceof PierError
    ? {
        code: error.code,
        message: error.message,
        status: error.status,
        ...(error.severity ? { severity: error.severity } : {}),
        ...(error.details !== undefined ? { details: error.details } : {}),
      }
    : { code: 'runtime_unavailable', message: '运行时调用失败。', status: 502 };
}
export type WireError = {
  code: string;
  message: string;
  status: number;
  severity?: SourceIssueSeverity;
  details?: unknown;
};
export function deserializePierError(error: WireError) {
  const severity: SourceIssueSeverity | undefined =
    error.severity === 'warning' || error.severity === 'error' ? error.severity : undefined;
  return new PierError(error.code, error.message, error.status, severity, error.details);
}

export const encodeBrokerImage = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
export const decodeBrokerImage = (encoded: string): Uint8Array => Buffer.from(encoded, 'base64');

export type BrokerEventEnvelope = { epoch: string; seq: number } & (
  | { type: 'native_change'; agent: string; sessionId: string; change: NativeChange }
  | {
      type: 'stream_update';
      session: EventSessionScope;
      request: string;
      update: NativeStreamUpdate;
    }
);
export type BrokerBindingMutation = { seq: number; source: string; nativeId: string } & (
  | { type: 'mcp.remember'; access: PierMcpAccess; scope?: SessionMcpScope }
  | { type: 'provider.remember'; providerId: string; scope?: LocalQuotaScope }
);
export type BrokerOperationRecord = { requestId: string } & (
  | { state: 'in_flight' }
  | OperationOutcome
);

export interface BrokerExpectedRuntime {
  id: string;
  module: string;
  mtimeMs: number;
  size: number;
  optionsJson: string;
}

export interface RuntimeFingerprint {
  module: string;
  mtimeMs: number;
  size: number;
  optionsJson: string;
  runtimeEnvJson: string;
  runtimeEnvDigest: string;
}

/**
 * A loaded runtime is drifted when any identity-relevant fingerprint field
 * changes. mtime/size count because an in-place module reinstall keeps the
 * same path while replacing the bytes; path/options alone would miss it.
 */
export function runtimeFingerprintDrifted(
  loaded: RuntimeFingerprint,
  current: RuntimeFingerprint,
): boolean {
  return (
    loaded.module !== current.module ||
    loaded.mtimeMs !== current.mtimeMs ||
    loaded.size !== current.size ||
    loaded.optionsJson !== current.optionsJson ||
    loaded.runtimeEnvJson !== current.runtimeEnvJson ||
    loaded.runtimeEnvDigest !== current.runtimeEnvDigest
  );
}

export interface BrokerHost {
  mcpAccess: [string, PierMcpAccess][];
  sessionProviders: [string, string][];
  sessionProviderScopes?: [string, LocalQuotaScope][];
  providerProfiles: ProviderProfile[];
  compatibleProviders: Record<ProviderWireApi, string[]>;
  runtimeEnv?: Record<string, string>;
  runtimeEnvDigest?: string;
  expectedRuntimes?: BrokerExpectedRuntime[];
}

export const adapterMethods = [
  'list',
  'lookup',
  'locate',
  'resolveNativeSession',
  'nativeSessionRef',
  'externalSessionOwnership',
  'quotaScope',
  'readQuota',
  'readQuotaAttribution',
  'read',
  'readObserved',
  'readHistory',
  'readToolBody',
  'readHtml',
  'readImage',
  'replyModels',
  'permissionModes',
  'setPermissionMode',
  'createModels',
  'inspectApprovals',
  'create',
  'fork',
  'send',
  'interrupt',
  'decideApproval',
  'answerQuestion',
] as const satisfies readonly (keyof Adapter)[];
export type BrokerMethod = (typeof adapterMethods)[number];
export const writeMethods = new Set<BrokerMethod>([
  'create',
  'fork',
  'send',
  'interrupt',
  'decideApproval',
  'answerQuestion',
  'setPermissionMode',
]);

export interface BrokerBinding extends Omit<Binding, 'adapter'> {
  adapter: Pick<
    Adapter,
    | 'agent'
    | 'quotaCapabilities'
    | 'supportsTurnDelivery'
    | 'supportsPierMcp'
    | 'supportsDisallowedTools'
    | 'supportedWireApis'
    | 'forkRequiresPrompt'
    | 'supportsImageInput'
  > & { boundCwd?: string };
  methods: BrokerMethod[];
  mcpSources: string[];
}
export interface BrokerCall {
  agent: string;
  method: BrokerMethod;
  args: unknown[];
  operationId?: string;
  cwd?: string;
  scope?: SessionMcpScope;
  mcpCeiling?: PierMcpAccess;
  mcpServers?: Record<string, Record<PierMcpAccess, Record<string, StdioMcpServer>>>;
  scopedMcpServers?: Record<
    string,
    Record<string, Record<PierMcpAccess, Record<string, StdioMcpServer>>>
  >;
  reportIssues?: boolean;
}
export interface BrokerCallResult {
  value: unknown;
  issues?: WireError[];
  bindings?: { nativeId: string; access?: PierMcpAccess; provider?: string }[];
  capabilities?: Pick<BrokerBinding, 'adapter' | 'methods'>;
}

export interface BrokerStatus {
  running: true;
  pid: number;
  epoch: string;
  startedAt: string;
  socketPath: string;
  /** Daemon package version the detached broker process was started from. */
  brokerVersion: string;
  /** On-disk module fingerprints the broker last loaded per runtime. */
  runtimeFingerprints: BrokerExpectedRuntime[];
  agents: string[];
  activeOperations: number;
  unsettledReceipts: number;
  activeSessions: number;
  unknownRuntimes: number;
  unackedDurableEvents: number;
  pendingBindings?: number;
  pendingApprovals: number;
  pendingQuestions: number;
  pendingUpgrade: boolean;
  reloadRecommended: boolean;
  blockingRuntimes: BrokerBlockingRuntime[];
  blockingSessions: BrokerBlockingSession[];
  suggestion?: string;
}
export interface BrokerAttachment {
  epoch: string;
  /** Daemon package version the broker process is running. */
  brokerVersion: string;
  bindings: BrokerBinding[];
  bindingMutations: BrokerBindingMutation[];
  activeOperations: BrokerOperationRecord[];
  settledOperations: BrokerOperationRecord[];
  replayEvents: BrokerEventEnvelope[];
  reloadRecommended: boolean;
  pendingUpgrade: boolean;
}
export type BrokerRequest =
  | {
      method: 'broker.attach';
      version: number;
      host: BrokerHost;
      /** Connecting daemon package version, for broker-side diagnostics. */
      hostVersion?: string;
    }
  | { method: 'broker.syncHost'; host: BrokerHost }
  | { method: 'broker.call'; call: BrokerCall }
  | {
      method: 'broker.ack';
      epoch: string;
      seq?: number;
      bindingSeq?: number;
      operations?: string[];
    }
  | { method: 'broker.status' }
  | { method: 'broker.detach' }
  | { method: 'broker.shutdown'; force?: boolean; timeoutMs?: number };
export type BrokerNotification =
  | { method: 'broker.event'; event: BrokerEventEnvelope }
  | { method: 'broker.binding'; mutation: BrokerBindingMutation }
  | { method: 'broker.operation'; operation: BrokerOperationRecord }
  | {
      method: 'broker.capabilities';
      agent: string;
      capabilities: Pick<BrokerBinding, 'adapter' | 'methods'>;
    };
export type BrokerHostRequest =
  | { method: 'host.providers.resolve'; providerId?: string; wireApis?: readonly ProviderWireApi[] }
  | {
      method: 'host.providers.models';
      providerId: string;
      options?: { refresh?: boolean; currentModel?: string; currentEffort?: string };
    }
  | { method: 'host.providers.release'; releaseId: string };

// Requests in either direction have local IDs. Notifications never wait for a reply.
export type BrokerMessage = BrokerRequest | BrokerNotification | BrokerHostRequest;
type Frame =
  | (BrokerMessage & { id?: number })
  | { id: number; result?: unknown; error?: WireError };
export class BrokerPeer {
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  private closed?: Error;
  readonly socket: Socket;

  get isClosed(): boolean {
    return this.closed !== undefined;
  }

  constructor(socket: Socket, receive: (message: BrokerMessage) => Promise<unknown>) {
    this.socket = socket;
    const decoder = new StringDecoder('utf8');
    let parts: string[] = [];
    const handleLine = (line: string) => {
      if (!line) return;
      let frame: Frame;
      try {
        frame = JSON.parse(line);
        if (!frame || typeof frame !== 'object') throw new Error('Invalid frame');
      } catch {
        socket.destroy();
        return;
      }
      if ('method' in frame) {
        const { id } = frame;
        void receive(frame).then(
          (result) => {
            if (id !== undefined) this.send({ id, result });
          },
          (error) => {
            if (id === undefined) socket.destroy();
            else this.send({ id, error: serializePierError(error) });
          },
        );
      } else {
        const waiter = this.pending.get(frame.id);
        this.pending.delete(frame.id);
        if (frame.error) waiter?.reject(deserializePierError(frame.error));
        else waiter?.resolve(frame.result);
      }
    };
    const emitLine = (raw: string) => {
      handleLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    };
    // Scan only each newly decoded chunk in O(N) so multi-megabyte JSON lines never flatten O(N^2).
    const pushText = (text: string) => {
      if (!text) return;
      let start = 0;
      for (;;) {
        const nl = text.indexOf('\n', start);
        if (nl < 0) {
          if (start < text.length) parts.push(start === 0 ? text : text.slice(start));
          return;
        }
        const tail = text.slice(start, nl);
        if (parts.length > 0) {
          parts.push(tail);
          const raw = parts.join('');
          parts = [];
          emitLine(raw);
        } else {
          emitLine(tail);
        }
        start = nl + 1;
      }
    };
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.disconnect());
    // Frame strictly on LF (ignoring optional CR) so legal Unicode U+2028/U+2029 never split frames.
    socket.on('data', (chunk: Buffer) => {
      pushText(decoder.write(chunk));
    });
    socket.on('end', () => {
      pushText(decoder.end());
      if (parts.length > 0) {
        const raw = parts.join('');
        parts = [];
        emitLine(raw);
      }
    });
  }

  send(frame: Frame) {
    if (!this.closed && this.socket.writable) {
      const encoded = JSON.stringify(frame)
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
      this.socket.write(encoded + '\n');
    }
  }

  request<T>(request: BrokerRequest | BrokerHostRequest): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      this.send({ ...request, id });
    });
  }

  disconnect(
    error: Error = new PierError('delivery_unknown', '运行时托管连接已中断，请核对原会话。', 502),
  ) {
    if (this.closed) return;
    this.closed = error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    this.socket.destroySoon();
  }
}
