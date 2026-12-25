import { PierError, type PluginStateConflictDetails, type PluginStateRecord } from '@ai-pier/core';
import { pluginIdPattern } from '@ai-pier/core/plugin';
import { normalizeReadCursorPrincipal } from './read-cursors.ts';

/** Hard UTF-8 serialized JSON byte limit per (principal, plugin) state document (64 KiB). */
export const PLUGIN_STATE_MAX_BYTES = 65_536;
const MAX_NESTING_DEPTH = 32;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface PluginStateSetOptions {
  expectedRevision?: number;
}

export interface PluginStateStore {
  get(principalId: string, pluginId: string): Promise<PluginStateRecord>;
  set(
    principalId: string,
    pluginId: string,
    state: Record<string, unknown>,
    options?: PluginStateSetOptions,
  ): Promise<PluginStateRecord>;
}

export function normalizeExpectedRevision(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PierError('invalid_request', 'expectedRevision 必须为非负整数。', 400);
  }
  return value;
}

export function createPluginStateConflictError(current: PluginStateRecord): PierError {
  const currentRevision = current.revision ?? 0;
  const details: PluginStateConflictDetails = {
    currentRevision,
    currentState: current.state,
    currentUpdatedAt: current.updatedAt,
  };
  return new PierError(
    'plugin_state_conflict',
    `插件状态版本冲突，当前版本为 ${currentRevision}，请合并最新状态后重试。`,
    409,
    undefined,
    details,
  );
}

export function normalizePluginStatePrincipal(principalId?: string): string {
  return normalizeReadCursorPrincipal(principalId);
}

export function normalizePluginStateId(pluginId: string): string {
  const trimmed = typeof pluginId === 'string' ? pluginId.trim() : '';
  if (!trimmed || !pluginIdPattern.test(trimmed)) {
    throw new PierError('invalid_request', '插件 ID 格式无效。', 400);
  }
  return trimmed;
}

function assertSafeJsonValue(value: unknown, depth: number): void {
  if (depth > MAX_NESTING_DEPTH) {
    throw new PierError('invalid_request', '插件状态嵌套层级超过上限。', 400);
  }
  if (value === null) return;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return;
  if (kind === 'number') {
    if (!Number.isFinite(value)) {
      throw new PierError('invalid_request', '插件状态包含非法数值。', 400);
    }
    return;
  }
  if (kind !== 'object') {
    throw new PierError('invalid_request', '插件状态必须为合法 JSON 对象。', 400);
  }
  if (Array.isArray(value)) {
    if (depth === 0) {
      throw new PierError('invalid_request', '插件状态顶层必须为 JSON 对象。', 400);
    }
    for (const item of value) {
      assertSafeJsonValue(item, depth + 1);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new PierError('invalid_request', `插件状态包含非法保留键名 "${key}"。`, 400);
    }
    assertSafeJsonValue(obj[key], depth + 1);
  }
}

/**
 * Validate a plugin state object, guard against prototype pollution keys,
 * and return its canonical UTF-8 serialized JSON string (enforcing <= 64 KiB).
 */
export function validateAndSerializePluginState(raw: unknown): {
  json: string;
  sanitized: Record<string, unknown>;
} {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PierError('invalid_request', '插件状态必须为非空 JSON 对象。', 400);
  }
  assertSafeJsonValue(raw, 0);
  let json: string;
  try {
    json = JSON.stringify(raw);
  } catch {
    throw new PierError('invalid_request', '插件状态无法序列化为合法 JSON。', 400);
  }
  if (typeof json !== 'string') {
    throw new PierError('invalid_request', '插件状态必须为合法 JSON 对象。', 400);
  }
  const byteLength = Buffer.byteLength(json, 'utf8');
  if (byteLength > PLUGIN_STATE_MAX_BYTES) {
    throw new PierError(
      'plugin_state_too_large',
      `插件状态大小超过 ${PLUGIN_STATE_MAX_BYTES} 字节（64 KB）上限。`,
      413,
    );
  }
  return { json, sanitized: parseStoredPluginState(json) };
}

/**
 * Parse a persisted JSON string into a clean plain object (defending against forbidden keys).
 */
export function parseStoredPluginState(json: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(json, (key, value) => {
    if (FORBIDDEN_JSON_KEYS.has(key)) return undefined;
    return value;
  });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}
