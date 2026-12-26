import { createHmac } from 'node:crypto';
import { currentSessionMcpScope } from '@ai-pier/core/service';
import type { TrustedCallerSession } from '@ai-pier/core/plugin';
import type {
  LocalQuotaScope,
  PierMcpAccess,
  Receipt,
  SessionMcpProvider,
  SessionMcpScope,
} from '@ai-pier/core';
import { isReadOnlyPermissionMode, PierError } from '@ai-pier/core';
import type { BrokerBindingMutation } from '../runtime-broker-protocol.ts';
import { hashSecret, TOKEN_43_REGEX } from './journal-logic.ts';
import type { JournalDispatchScope, MaybePromise, RuntimeBindings } from './types.ts';

export type SessionCredentialRecord = TrustedCallerSession & {
  source?: string;
  nativeId?: string;
  access?: PierMcpAccess;
};

// Keep the native launch path synchronous on either journal backend. Persist only the
// binding, and derive the opaque environment value again when a session is resumed.
export class SessionMcpCredentials {
  private readonly requests = new Map<string, SessionCredentialRecord>();
  private readonly sessions = new Map<string, SessionCredentialRecord>();
  private readonly native = new Map<string, SessionCredentialRecord>();
  private readonly digests = new Map<string, SessionCredentialRecord>();
  private readonly key: string;
  private readonly write: (key: string, value: string) => MaybePromise<void>;

  constructor(
    key: string,
    entries: readonly { value: string }[],
    write: (key: string, value: string) => MaybePromise<void>,
  ) {
    this.key = key;
    this.write = write;
    for (const row of entries) this.index(JSON.parse(row.value));
  }

  private credential(requestId: string) {
    return createHmac('sha256', this.key)
      .update('pier/session-mcp/v1/' + requestId)
      .digest('base64url');
  }

  index(entry: SessionCredentialRecord) {
    const { requestId, sessionId, source, nativeId } = entry;
    this.requests.set(requestId, entry);
    this.digests.set(hashSecret(this.credential(requestId)), entry);
    if (sessionId) this.sessions.set(sessionId, entry);
    if (source && nativeId) this.native.set(source + '\0' + nativeId, entry);
  }

  resolve(credential: string): TrustedCallerSession | undefined {
    if (!TOKEN_43_REGEX.test(credential)) return;
    const entry = this.digests.get(hashSecret(credential));
    if (!entry) return;
    const { requestId, sessionId, restrictedPluginId, access } = entry;
    return { requestId, sessionId, restrictedPluginId, access: access ?? 'read-write' };
  }

  readCreatedSessionId(pluginId: string, requestId: string) {
    const entry = this.requests.get(requestId);
    return entry?.restrictedPluginId === pluginId ? entry.sessionId : undefined;
  }

  isRestrictedSession(sessionId: string) {
    return this.sessions.has(sessionId);
  }

  // Called only after claiming the operation. Forks inherit the restriction, never
  // the original credential. A native ID may arrive before the first turn settles.
  async create(requestId: string, scope: JournalDispatchScope, send: () => Promise<Receipt>) {
    const parent = scope.sourceSession ? this.sessions.get(scope.sourceSession) : undefined;
    const restrictedPluginId = scope.restrictedPluginId ?? parent?.restrictedPluginId;
    if (!restrictedPluginId) return send();
    const access: PierMcpAccess =
      scope.pierMcp === 'read' ||
      parent?.access === 'read' ||
      isReadOnlyPermissionMode(scope.settings?.permissionMode)
        ? 'read'
        : 'read-write';
    const key = 'mcp-session:' + requestId;
    const entry: SessionCredentialRecord = { requestId, restrictedPluginId, access };
    await this.write(key, JSON.stringify(entry));
    this.index(entry);
    const receipt = await send();
    if (receipt.sessionId && this.sessions.has(receipt.sessionId))
      throw new PierError('source_identity_mismatch', 'MCP 会话身份冲突。', 403);
    entry.sessionId = receipt.sessionId;
    await this.write(key, JSON.stringify(entry));
    this.index(entry);
    return receipt;
  }

  settlement(requestId: string, sessionId?: string) {
    const entry = this.requests.get(requestId);
    if (!entry) return;
    if (sessionId && this.sessions.has(sessionId) && this.sessions.get(sessionId) !== entry)
      throw new PierError('source_identity_mismatch', 'MCP 会话身份冲突。', 403);
    return { ...entry, sessionId };
  }

  canReleasePending(requestId: string): boolean {
    const entry = this.requests.get(requestId);
    return Boolean(entry && !entry.sessionId && !entry.nativeId);
  }

  releasePending(requestId: string): boolean {
    const entry = this.requests.get(requestId);
    if (!entry || entry.sessionId || entry.nativeId) return false;
    this.requests.delete(requestId);
    this.digests.delete(hashSecret(this.credential(requestId)));
    return true;
  }

  restrictedNativeIds(source: string): string[] {
    const prefix = source + '\0';
    const ids: string[] = [];
    for (const key of this.native.keys()) {
      if (key.startsWith(prefix)) ids.push(key.slice(prefix.length));
    }
    return ids;
  }

  runtimeBindings(
    mcp: Map<string, PierMcpAccess>,
    providers: Map<string, string>,
    providerScopes?: Map<string, LocalQuotaScope>,
  ): RuntimeBindings {
    const access = new Map(mcp);
    for (const [key, entry] of this.native) access.set(key, entry.access!);
    return {
      mcpAccess: [...access],
      sessionProviders: [...providers],
      ...(providerScopes && {
        sessionProviderScopes: [...providerScopes.entries()].map(([k, v]) => [k, { ...v }]),
      }),
    };
  }

  private remember(
    source: string,
    nativeId: string,
    access: PierMcpAccess,
    scope?: SessionMcpScope,
  ) {
    const entry = scope?.requestId ? this.requests.get(scope.requestId) : undefined;
    const existing = this.native.get(source + '\0' + nativeId);
    if ((existing && existing !== entry) || (entry?.source && existing !== entry))
      throw new PierError('source_identity_mismatch', 'MCP 会话来源不一致。', 403);
    if (!entry) return;
    // Never retain a generic workspace grant or widen a restricted session's read-only ceiling.
    const effectiveAccess = entry.access === 'read' || access === 'read' ? 'read' : 'read-write';
    Object.assign(entry, { source, nativeId, access: effectiveAccess });
    this.index(entry);
    return entry;
  }

  async rememberBroker(mutation: Extract<BrokerBindingMutation, { type: 'mcp.remember' }>) {
    const { source, nativeId, access, scope } = mutation;
    const entry = this.remember(source, nativeId, access, scope);
    if (!entry) return false;
    await this.write('mcp-session:' + entry.requestId, JSON.stringify(entry));
    return true;
  }

  wrap(source: string, provider: SessionMcpProvider): SessionMcpProvider {
    const native = (id: string) => this.native.get(source + '\0' + id);
    return {
      access: (id) => native(id)?.access ?? provider.access(id),
      servers: (access, provided) => {
        const scope = currentSessionMcpScope() ?? provided;
        const sessionId = scope?.sessionId;
        const entry = scope?.requestId
          ? this.requests.get(scope.requestId)
          : ((scope?.nativeId ? native(scope.nativeId) : undefined) ??
            (sessionId ? this.sessions.get(sessionId) : undefined));
        if (!entry) return provider.servers(access, scope);
        if (
          (entry.source && entry.source !== source) ||
          (sessionId && entry.sessionId && entry.sessionId !== sessionId)
        )
          throw new PierError('source_identity_mismatch', 'MCP 会话来源不一致。', 403);
        const credential = this.credential(entry.requestId);
        const effectiveAccess: PierMcpAccess =
          entry.access === 'read' || access === 'read' ? 'read' : 'read-write';
        const servers = provider.servers(effectiveAccess, {
          ...scope,
          restrictedPluginId: entry.restrictedPluginId,
        });
        const server = servers.pier_sessions;
        if (!server) throw new PierError('pier_mcp_unavailable', '无法启动受限工具。', 409);
        // A runtime that drops env must never start a workspace-authorized subprocess.
        return {
          pier_sessions: {
            ...server,
            args: [...server.args, '--restricted'],
            env: { ...server.env, PIER_MCP_SESSION_CREDENTIAL: credential },
          },
        };
      },
      remember: (nativeId, access, provided) => {
        const scope = currentSessionMcpScope() ?? provided;
        if (!this.remember(source, nativeId, access, scope))
          provider.remember(nativeId, access, scope);
      },
    };
  }
}
