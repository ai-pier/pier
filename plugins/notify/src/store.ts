import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PierError } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import {
  DEFAULT_ACTION_TTL_MS,
  DEFAULT_PAIR_CODE_TTL_MS,
  maskSecretIdentifier,
  normalizeBackgroundSubject,
  notifyPrincipalKey,
  type FeishuBindingPublic,
  type FeishuDispatchTarget,
  type WebPushSubscriptionPublic,
} from './model.ts';
import { NotifyDatabase } from './notify-database.ts';

export { notifyDatabase, type DedupeMarkInput } from './notify-database.ts';

export interface StoredWebPushSubscription {
  id: string;
  principalId: string;
  endpoint: string;
  endpointHash: string;
  endpointHost: string;
  p256dh: string;
  auth: string;
  userAgent?: string;
  active: boolean;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredFeishuBinding {
  principalId: string;
  appId: string;
  tenantKey: string;
  openId: string;
  subject: PluginSubject;
  defaultTarget?: FeishuDispatchTarget;
  createdAt: string;
  updatedAt: string;
}

export interface StoredFeishuThread {
  messageId: string;
  rootId?: string;
  threadId?: string;
  principalId: string;
  sessionId: string;
  category: string;
  createdAt: string;
}

export interface FeishuSessionAnchorKey {
  principalId: string;
  appId: string;
  tenantKey: string;
  openId: string;
  sessionId: string;
}

export interface StoredFeishuSessionAnchor extends FeishuSessionAnchorKey {
  rootMessageId: string;
  threadId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredFeishuSessionSnapshotItem {
  index: number;
  sessionId: string;
  title: string;
  deviceName?: string;
  directoryName?: string;
  role?: 'coordinator' | 'member' | 'standalone';
  activityState?: string;
}

export interface StoredFeishuAction {
  actionId: string;
  principalId: string;
  appId: string;
  tenantKey: string;
  openId: string;
  kind: 'approval' | 'question' | 'escalation' | 'session_picker' | 'session_disambiguate';
  sessionId: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'claimed' | 'succeeded' | 'failed' | 'expired';
  selectedIndex?: number;
  selectedValue?: string;
  requestId?: string;
  resultSummary?: string;
  expiresAt: number;
  createdAt: string;
  updatedAt: string;
}

function previewEndpoint(endpoint: string, host: string): string {
  const suffix = endpoint.length > 8 ? endpoint.slice(-6) : '';
  return suffix ? `https://${host}/...${suffix}` : `https://${host}`;
}

export function hashEndpoint(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex');
}

function generatePairCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(8);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  return `PIER-${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}`;
}

export class NotifyStore extends NotifyDatabase {
  constructor(stateDir: string, options: { now?: () => number } = {}) {
    super(stateDir, options);
    this.purgeExpiredDisambiguateMessages();
  }

  nowMs(): number {
    return this.now();
  }

  purgeExpiredDisambiguateMessages(): void {
    const nowMs = this.now();
    this.purgePendingDisambiguateMessages(
      'expires_at <= ?',
      [nowMs],
      new Date(nowMs).toISOString(),
    );
  }

  private toPublicSub(row: Record<string, unknown>): WebPushSubscriptionPublic {
    const endpoint = String(row.endpoint);
    const host = String(row.endpoint_host);
    return {
      id: String(row.id),
      endpointHost: host,
      endpointPreview: previewEndpoint(endpoint, host),
      endpointFingerprint: String(row.endpoint_hash),
      ...(typeof row.user_agent === 'string' && row.user_agent && { userAgent: row.user_agent }),
      active: Number(row.active) === 1,
      ...(typeof row.last_error === 'string' && row.last_error && { lastError: row.last_error }),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertWebPushSubscription(
    principalId: string,
    input: {
      endpoint: string;
      endpointHost: string;
      p256dh: string;
      auth: string;
      userAgent?: string;
    },
  ): WebPushSubscriptionPublic {
    const endpointHash = hashEndpoint(input.endpoint);
    const now = this.nowIso();
    return this.transaction(() => {
      // Atomically deactivate any other principal's binding sharing this browser endpoint
      // so switching accounts in the same browser never leaks cross-tenant push notifications.
      this.db
        .prepare(
          `UPDATE web_push_subscriptions
           SET active=0, last_error=?, updated_at=?
           WHERE endpoint_hash=? AND principal_id<>? AND active=1`,
        )
        .run('该浏览器推送端点已切换到其他账号', now, endpointHash, principalId);

      const existing = this.db
        .prepare('SELECT id FROM web_push_subscriptions WHERE principal_id=? AND endpoint_hash=?')
        .get(principalId, endpointHash) as { id?: string } | undefined;
      const id = existing?.id ?? randomUUID();
      if (existing?.id) {
        this.db
          .prepare(
            `UPDATE web_push_subscriptions
             SET endpoint=?, endpoint_host=?, p256dh=?, auth=?, user_agent=?, active=1, last_error=NULL, updated_at=?
             WHERE id=?`,
          )
          .run(
            input.endpoint,
            input.endpointHost,
            input.p256dh,
            input.auth,
            input.userAgent ?? null,
            now,
            id,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO web_push_subscriptions(
               id, principal_id, endpoint, endpoint_hash, endpoint_host, p256dh, auth, user_agent, active, last_error, created_at, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
          )
          .run(
            id,
            principalId,
            input.endpoint,
            endpointHash,
            input.endpointHost,
            input.p256dh,
            input.auth,
            input.userAgent ?? null,
            now,
            now,
          );
      }
      const row = this.db
        .prepare('SELECT * FROM web_push_subscriptions WHERE id=?')
        .get(id) as Record<string, unknown>;
      return this.toPublicSub(row);
    });
  }

  listWebPushSubscriptionsPublic(principalId: string): WebPushSubscriptionPublic[] {
    const rows = this.db
      .prepare('SELECT * FROM web_push_subscriptions WHERE principal_id=? ORDER BY updated_at DESC')
      .all(principalId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toPublicSub(row));
  }

  listActiveWebPushSubscriptionsInternal(principalId: string): StoredWebPushSubscription[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM web_push_subscriptions WHERE principal_id=? AND active=1 ORDER BY updated_at DESC',
      )
      .all(principalId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      principalId: String(row.principal_id),
      endpoint: String(row.endpoint),
      endpointHash: String(row.endpoint_hash),
      endpointHost: String(row.endpoint_host),
      p256dh: String(row.p256dh),
      auth: String(row.auth),
      ...(typeof row.user_agent === 'string' && row.user_agent && { userAgent: row.user_agent }),
      active: Number(row.active) === 1,
      ...(typeof row.last_error === 'string' && row.last_error && { lastError: row.last_error }),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  deleteWebPushSubscription(principalId: string, idOrFingerprint: string): boolean {
    const res = this.db
      .prepare(
        'DELETE FROM web_push_subscriptions WHERE principal_id=? AND (id=? OR endpoint_hash=?)',
      )
      .run(principalId, idOrFingerprint, idOrFingerprint);
    return Number(res.changes) > 0;
  }

  deactivateWebPushSubscription(id: string, lastError: string): void {
    this.db
      .prepare('UPDATE web_push_subscriptions SET active=0, last_error=?, updated_at=? WHERE id=?')
      .run(lastError.slice(0, 500), this.nowIso(), id);
  }

  recordWebPushError(id: string, lastError: string | null): void {
    this.db
      .prepare('UPDATE web_push_subscriptions SET last_error=?, updated_at=? WHERE id=?')
      .run(lastError ? lastError.slice(0, 500) : null, this.nowIso(), id);
  }

  countWebPushSubscriptions(principalId: string): { active: number; total: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN active=1 THEN 1 ELSE 0 END) AS active
         FROM web_push_subscriptions WHERE principal_id=?`,
      )
      .get(principalId) as { total?: number; active?: number | null } | undefined;
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
    };
  }

  createFeishuPairCode(
    _principalId: string,
    subject: PluginSubject,
    ttlMs = DEFAULT_PAIR_CODE_TTL_MS,
  ): { code: string; expiresAt: string } {
    const normalized = normalizeBackgroundSubject(subject);
    const ownerKey = notifyPrincipalKey(normalized);
    const code = generatePairCode();
    const nowMs = this.now();
    const expiresAtMs = nowMs + ttlMs;
    const nowIso = new Date(nowMs).toISOString();
    this.transaction(() => {
      // Expire old unused codes for this principal to avoid clutter.
      this.db
        .prepare('DELETE FROM feishu_pair_codes WHERE principal_id=? AND used_at IS NULL')
        .run(ownerKey);
      this.db
        .prepare(
          `INSERT INTO feishu_pair_codes(code, principal_id, subject_json, expires_at, used_at, created_at)
           VALUES(?, ?, ?, ?, NULL, ?)`,
        )
        .run(code, ownerKey, JSON.stringify(normalized), expiresAtMs, nowIso);
    });
    return { code, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  redeemFeishuPairCode(
    rawCode: string,
    identity: { appId: string; tenantKey: string; openId: string },
  ):
    | { ok: true; principalId: string; subject: PluginSubject }
    | { ok: false; reason: 'invalid' | 'expired' | 'used' } {
    const code = rawCode.trim().toUpperCase();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM feishu_pair_codes WHERE code=?').get(code) as
        | {
            code: string;
            principal_id: string;
            subject_json: string;
            expires_at: number;
            used_at: string | null;
          }
        | undefined;
      if (!row) return { ok: false, reason: 'invalid' };
      if (row.used_at) return { ok: false, reason: 'used' };
      if (Number(row.expires_at) <= nowMs) return { ok: false, reason: 'expired' };
      const subject = normalizeBackgroundSubject(JSON.parse(row.subject_json) as PluginSubject);
      const ownerKey = notifyPrincipalKey(subject);
      const subjectJson = JSON.stringify(subject);
      const marked = this.db
        .prepare('UPDATE feishu_pair_codes SET used_at=? WHERE code=? AND used_at IS NULL')
        .run(nowIso, code);
      if (Number(marked.changes) !== 1) return { ok: false, reason: 'used' };
      // If this Feishu user was previously bound to another principal, remove that stale mapping
      // along with its thread anchors and session number snapshots.
      const displaced = this.db
        .prepare(
          'SELECT principal_id FROM feishu_bindings WHERE app_id=? AND tenant_key=? AND open_id=? AND principal_id<>?',
        )
        .all(identity.appId, identity.tenantKey, identity.openId, ownerKey) as Array<{
        principal_id: string;
      }>;
      this.db
        .prepare(
          'DELETE FROM feishu_bindings WHERE app_id=? AND tenant_key=? AND open_id=? AND principal_id<>?',
        )
        .run(identity.appId, identity.tenantKey, identity.openId, ownerKey);
      for (const item of displaced) {
        this.db
          .prepare('DELETE FROM feishu_session_anchors WHERE principal_id=?')
          .run(item.principal_id);
        this.db
          .prepare('DELETE FROM feishu_session_snapshots WHERE principal_id=?')
          .run(item.principal_id);
        this.purgePendingDisambiguateMessages('principal_id=?', [item.principal_id], nowIso);
      }
      const existing = this.db
        .prepare(
          'SELECT app_id, tenant_key, open_id, default_target_json FROM feishu_bindings WHERE principal_id=?',
        )
        .get(ownerKey) as
        | {
            app_id?: string;
            tenant_key?: string;
            open_id?: string;
            default_target_json?: string | null;
          }
        | undefined;
      const identityChanged =
        !existing ||
        existing.app_id !== identity.appId ||
        existing.tenant_key !== identity.tenantKey ||
        existing.open_id !== identity.openId;
      this.db
        .prepare(
          `INSERT INTO feishu_bindings(
             principal_id, app_id, tenant_key, open_id, subject_json, default_target_json, created_at, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(principal_id) DO UPDATE SET
             app_id=excluded.app_id,
             tenant_key=excluded.tenant_key,
             open_id=excluded.open_id,
             subject_json=excluded.subject_json,
             updated_at=excluded.updated_at`,
        )
        .run(
          ownerKey,
          identity.appId,
          identity.tenantKey,
          identity.openId,
          subjectJson,
          existing?.default_target_json ?? null,
          nowIso,
          nowIso,
        );
      // Drop anchors from any previous Feishu identity (including same-app rebind to another open_id).
      this.db
        .prepare(
          `DELETE FROM feishu_session_anchors
           WHERE principal_id=? AND NOT (app_id=? AND tenant_key=? AND open_id=?)`,
        )
        .run(ownerKey, identity.appId, identity.tenantKey, identity.openId);
      if (identityChanged) {
        this.db.prepare('DELETE FROM feishu_session_snapshots WHERE principal_id=?').run(ownerKey);
        this.purgePendingDisambiguateMessages(
          'principal_id=? AND NOT (app_id=? AND tenant_key=? AND open_id=?)',
          [ownerKey, identity.appId, identity.tenantKey, identity.openId],
          nowIso,
        );
      }
      this.touchSubject(subject);
      return { ok: true, principalId: ownerKey, subject };
    });
  }

  private parseBindingRow(row: Record<string, unknown>): StoredFeishuBinding {
    return {
      principalId: String(row.principal_id),
      appId: String(row.app_id),
      tenantKey: String(row.tenant_key),
      openId: String(row.open_id),
      subject: normalizeBackgroundSubject(JSON.parse(String(row.subject_json)) as PluginSubject),
      ...(typeof row.default_target_json === 'string' && row.default_target_json
        ? { defaultTarget: JSON.parse(row.default_target_json) as FeishuDispatchTarget }
        : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getFeishuBinding(principalId: string): StoredFeishuBinding | undefined {
    const row = this.db
      .prepare('SELECT * FROM feishu_bindings WHERE principal_id=?')
      .get(principalId) as Record<string, unknown> | undefined;
    return row ? this.parseBindingRow(row) : undefined;
  }

  getFeishuBindingByIdentity(
    appId: string,
    tenantKey: string,
    openId: string,
  ): StoredFeishuBinding | undefined {
    const row = this.db
      .prepare('SELECT * FROM feishu_bindings WHERE app_id=? AND tenant_key=? AND open_id=?')
      .get(appId, tenantKey, openId) as Record<string, unknown> | undefined;
    return row ? this.parseBindingRow(row) : undefined;
  }

  getFeishuBindingPublic(principalId: string, activeAppId?: string): FeishuBindingPublic {
    const binding = this.getFeishuBinding(principalId);
    if (!binding) return { bound: false };
    if (activeAppId && binding.appId !== activeAppId) {
      return {
        bound: false,
        rebindRequired: true,
        appId: binding.appId,
        ...(binding.defaultTarget && { defaultTarget: binding.defaultTarget }),
        updatedAt: binding.updatedAt,
      };
    }
    return {
      bound: true,
      appId: binding.appId,
      tenantKey: binding.tenantKey,
      openIdMasked: maskSecretIdentifier(binding.openId),
      ...(binding.defaultTarget && { defaultTarget: binding.defaultTarget }),
      updatedAt: binding.updatedAt,
    };
  }

  updateFeishuDefaultTarget(
    principalId: string,
    target: FeishuDispatchTarget | null,
  ): FeishuBindingPublic {
    const binding = this.getFeishuBinding(principalId);
    if (!binding) {
      throw new PierError('feishu_not_bound', '请先通过飞书配对码完成账号绑定。', 404);
    }
    this.db
      .prepare(
        'UPDATE feishu_bindings SET default_target_json=?, updated_at=? WHERE principal_id=?',
      )
      .run(target ? JSON.stringify(target) : null, this.nowIso(), principalId);
    return this.getFeishuBindingPublic(principalId);
  }

  deleteFeishuBinding(principalId: string): boolean {
    const nowIso = this.nowIso();
    return this.transaction(() => {
      const res = this.db
        .prepare('DELETE FROM feishu_bindings WHERE principal_id=?')
        .run(principalId);
      this.db.prepare('DELETE FROM feishu_session_anchors WHERE principal_id=?').run(principalId);
      this.db.prepare('DELETE FROM feishu_session_snapshots WHERE principal_id=?').run(principalId);
      this.purgePendingDisambiguateMessages('principal_id=?', [principalId], nowIso);
      return Number(res.changes) > 0;
    });
  }

  recordFeishuThread(input: {
    messageId: string;
    rootId?: string;
    threadId?: string;
    principalId: string;
    sessionId: string;
    category: string;
  }): void {
    this.purgeExpiredDisambiguateMessages();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO feishu_threads(message_id, root_id, thread_id, principal_id, session_id, category, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.messageId,
        input.rootId ?? input.messageId,
        input.threadId ?? null,
        input.principalId,
        input.sessionId,
        input.category,
        this.nowIso(),
      );
  }

  resolveFeishuThread(ids: {
    rootId?: string;
    parentId?: string;
    threadId?: string;
  }): StoredFeishuThread | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM feishu_threads
         WHERE thread_id=:thread OR message_id IN (:root, :parent) OR root_id IN (:root, :parent)
         ORDER BY COALESCE(thread_id=:thread, 0) DESC, message_id=:root DESC,
                  message_id=:parent DESC, root_id=:root DESC
         LIMIT 1`,
      )
      .get({
        thread: ids.threadId?.trim() || null,
        root: ids.rootId?.trim() || null,
        parent: ids.parentId?.trim() || null,
      });
    if (!row) return undefined;
    return {
      messageId: String(row.message_id),
      ...(typeof row.root_id === 'string' && row.root_id && { rootId: row.root_id }),
      ...(typeof row.thread_id === 'string' && row.thread_id && { threadId: row.thread_id }),
      principalId: String(row.principal_id),
      sessionId: String(row.session_id),
      category: String(row.category),
      createdAt: String(row.created_at),
    };
  }

  getFeishuSessionAnchor(key: FeishuSessionAnchorKey): StoredFeishuSessionAnchor | undefined {
    const { principalId, appId, tenantKey, openId, sessionId } = key;
    const row = this.db
      .prepare(
        `SELECT * FROM feishu_session_anchors
         WHERE principal_id=? AND app_id=? AND tenant_key=? AND open_id=? AND session_id=?`,
      )
      .get(principalId, appId, tenantKey, openId, sessionId);
    if (!row) return undefined;
    return {
      principalId,
      appId,
      tenantKey,
      openId,
      sessionId,
      rootMessageId: String(row.root_message_id),
      ...(typeof row.thread_id === 'string' && row.thread_id && { threadId: row.thread_id }),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertFeishuSessionAnchor(
    input: FeishuSessionAnchorKey & {
      rootMessageId: string;
      threadId?: string;
    },
  ): StoredFeishuSessionAnchor {
    const { principalId, appId, tenantKey, openId, sessionId, rootMessageId, threadId } = input;
    const now = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO feishu_session_anchors(
           principal_id, app_id, tenant_key, open_id, session_id, root_message_id, thread_id, created_at, updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(principal_id, app_id, session_id) DO UPDATE SET
           tenant_key=excluded.tenant_key,
           open_id=excluded.open_id,
           root_message_id=excluded.root_message_id,
           thread_id=CASE
             WHEN root_message_id=excluded.root_message_id
              AND tenant_key=excluded.tenant_key
              AND open_id=excluded.open_id
             THEN COALESCE(excluded.thread_id, thread_id)
             ELSE excluded.thread_id
           END,
           updated_at=excluded.updated_at`,
      )
      .run(
        principalId,
        appId,
        tenantKey,
        openId,
        sessionId,
        rootMessageId,
        threadId || null,
        now,
        now,
      );
    return this.getFeishuSessionAnchor({ principalId, appId, tenantKey, openId, sessionId })!;
  }

  deleteFeishuSessionAnchor(key: FeishuSessionAnchorKey): boolean {
    const { principalId, appId, tenantKey, openId, sessionId } = key;
    const res = this.db
      .prepare(
        `DELETE FROM feishu_session_anchors
         WHERE principal_id=? AND app_id=? AND tenant_key=? AND open_id=? AND session_id=?`,
      )
      .run(principalId, appId, tenantKey, openId, sessionId);
    return Number(res.changes) > 0;
  }

  saveFeishuSessionSnapshot(
    principalId: string,
    items: readonly StoredFeishuSessionSnapshotItem[],
    ttlMs = 30 * 60 * 1000,
  ): void {
    const now = this.now();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO feishu_session_snapshots(principal_id, items_json, expires_at, updated_at)
         VALUES(?, ?, ?, ?)`,
      )
      .run(principalId, JSON.stringify(items), now + ttlMs, new Date(now).toISOString());
  }

  getFeishuSessionSnapshot(principalId: string): StoredFeishuSessionSnapshotItem[] | undefined {
    const row = this.db
      .prepare(
        'SELECT items_json FROM feishu_session_snapshots WHERE principal_id=? AND expires_at>?',
      )
      .get(principalId, this.now());
    return row
      ? (JSON.parse(String(row.items_json)) as StoredFeishuSessionSnapshotItem[])
      : undefined;
  }

  tryClaimInboundMessage(messageId: string): boolean {
    this.purgeExpiredDisambiguateMessages();
    const res = this.db
      .prepare('INSERT OR IGNORE INTO feishu_inbound_messages(message_id, created_at) VALUES(?, ?)')
      .run(messageId, this.nowIso());
    return Number(res.changes) > 0;
  }

  private purgePendingDisambiguateMessages(
    whereClause: string,
    params: Array<string | number>,
    nowIso: string,
  ): void {
    const rows = this.db
      .prepare(
        `SELECT action_id, payload_json FROM feishu_actions
         WHERE kind='session_disambiguate' AND status='pending' AND (${whereClause})`,
      )
      .all(...params) as Array<{ action_id: string; payload_json: string }>;
    for (const row of rows) {
      const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
      const { message: _dropped, ...rest } = payload;
      this.db
        .prepare(
          `UPDATE feishu_actions SET status='expired', payload_json=?, updated_at=? WHERE action_id=?`,
        )
        .run(JSON.stringify(rest), nowIso, row.action_id);
    }
  }

  createFeishuAction(input: {
    principalId: string;
    appId: string;
    tenantKey: string;
    openId: string;
    kind: StoredFeishuAction['kind'];
    sessionId: string;
    payload: Record<string, unknown>;
    ttlMs?: number;
  }): StoredFeishuAction {
    const actionId = randomBytes(16).toString('base64url');
    const nowMs = this.now();
    const expiresAt = nowMs + (input.ttlMs ?? DEFAULT_ACTION_TTL_MS);
    const nowIso = new Date(nowMs).toISOString();
    this.purgeExpiredDisambiguateMessages();
    this.db
      .prepare(
        `INSERT INTO feishu_actions(
           action_id, principal_id, app_id, tenant_key, open_id, kind, session_id,
           payload_json, status, expires_at, created_at, updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        actionId,
        input.principalId,
        input.appId,
        input.tenantKey,
        input.openId,
        input.kind,
        input.sessionId,
        JSON.stringify(input.payload),
        expiresAt,
        nowIso,
        nowIso,
      );
    return this.getFeishuAction(actionId)!;
  }

  private parseActionRow(row: Record<string, unknown>): StoredFeishuAction {
    return {
      actionId: String(row.action_id),
      principalId: String(row.principal_id),
      appId: String(row.app_id),
      tenantKey: String(row.tenant_key),
      openId: String(row.open_id),
      kind: String(row.kind) as StoredFeishuAction['kind'],
      sessionId: String(row.session_id),
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      status: String(row.status) as StoredFeishuAction['status'],
      ...(row.selected_index !== null && row.selected_index !== undefined
        ? { selectedIndex: Number(row.selected_index) }
        : {}),
      ...(typeof row.selected_value === 'string' ? { selectedValue: row.selected_value } : {}),
      ...(typeof row.request_id === 'string' ? { requestId: row.request_id } : {}),
      ...(typeof row.result_summary === 'string' ? { resultSummary: row.result_summary } : {}),
      expiresAt: Number(row.expires_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getFeishuAction(actionId: string): StoredFeishuAction | undefined {
    const row = this.db.prepare('SELECT * FROM feishu_actions WHERE action_id=?').get(actionId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.parseActionRow(row) : undefined;
  }

  claimFeishuAction(
    actionId: string,
    claim: {
      requestId: string;
      sessionId?: string;
      selectedIndex?: number;
      selectedValue?: string;
    },
  ):
    | { claimed: true; action: StoredFeishuAction }
    | {
        claimed: false;
        reason: 'not_found' | 'expired' | 'already_claimed';
        action?: StoredFeishuAction;
      } {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    return this.transaction(() => {
      const existing = this.getFeishuAction(actionId);
      if (!existing) return { claimed: false, reason: 'not_found' };
      if (existing.status !== 'pending') {
        return { claimed: false, reason: 'already_claimed', action: existing };
      }
      if (existing.expiresAt <= nowMs) {
        if (existing.kind === 'session_disambiguate' && 'message' in existing.payload) {
          const { message: _dropped, ...rest } = existing.payload;
          this.db
            .prepare(
              `UPDATE feishu_actions SET status='expired', payload_json=?, updated_at=? WHERE action_id=?`,
            )
            .run(JSON.stringify(rest), nowIso, actionId);
        } else {
          this.db
            .prepare(`UPDATE feishu_actions SET status='expired', updated_at=? WHERE action_id=?`)
            .run(nowIso, actionId);
        }
        return { claimed: false, reason: 'expired', action: this.getFeishuAction(actionId) };
      }
      const nextPayloadJson =
        existing.kind === 'session_disambiguate' && 'message' in existing.payload
          ? (() => {
              const { message: _dropped, ...rest } = existing.payload;
              return JSON.stringify(rest);
            })()
          : undefined;
      const nextSessionId = claim.sessionId ?? existing.sessionId;
      const res =
        nextPayloadJson !== undefined
          ? this.db
              .prepare(
                `UPDATE feishu_actions
                 SET status='claimed', session_id=?, payload_json=?, selected_index=?, selected_value=?, request_id=?, updated_at=?
                 WHERE action_id=? AND status='pending' AND expires_at > ?`,
              )
              .run(
                nextSessionId,
                nextPayloadJson,
                claim.selectedIndex ?? null,
                claim.selectedValue ?? null,
                claim.requestId,
                nowIso,
                actionId,
                nowMs,
              )
          : this.db
              .prepare(
                `UPDATE feishu_actions
                 SET status='claimed', session_id=?, selected_index=?, selected_value=?, request_id=?, updated_at=?
                 WHERE action_id=? AND status='pending' AND expires_at > ?`,
              )
              .run(
                nextSessionId,
                claim.selectedIndex ?? null,
                claim.selectedValue ?? null,
                claim.requestId,
                nowIso,
                actionId,
                nowMs,
              );
      if (Number(res.changes) !== 1) {
        return {
          claimed: false,
          reason: 'already_claimed',
          action: this.getFeishuAction(actionId),
        };
      }
      return { claimed: true, action: this.getFeishuAction(actionId)! };
    });
  }

  discardFeishuAction(actionId: string): boolean {
    const res = this.db.prepare('DELETE FROM feishu_actions WHERE action_id=?').run(actionId);
    return Number(res.changes) > 0;
  }

  settleFeishuAction(
    actionId: string,
    status: 'succeeded' | 'failed',
    resultSummary: string,
  ): void {
    this.db
      .prepare(
        'UPDATE feishu_actions SET status=?, result_summary=?, updated_at=? WHERE action_id=?',
      )
      .run(status, resultSummary.slice(0, 1000), this.nowIso(), actionId);
  }
}
