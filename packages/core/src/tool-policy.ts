import { PierError } from './error.ts';
import type { Adapter } from './adapter.ts';
import { normalizeServiceTierId, type ReplySettings } from './replies.ts';

export const disallowedToolsLimits = {
  maxItems: 32,
  maxLength: 64,
} as const;

export const disallowedToolNamePattern = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * Validate and deduplicate per-call `disallowedTools` while preserving caller order.
 * Empty arrays normalize to `undefined` so callers omitting or passing `[]` keep
 * identical behavior to unrestricted turns.
 */
export function normalizeDisallowedTools(
  tools: readonly string[] | undefined,
): string[] | undefined {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) {
    throw new PierError('invalid_request', 'disallowedTools 必须是字符串数组。', 400);
  }
  if (tools.length > disallowedToolsLimits.maxItems) {
    throw new PierError(
      'invalid_request',
      `disallowedTools 最多允许 ${disallowedToolsLimits.maxItems} 项。`,
      400,
    );
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const item of tools) {
    if (typeof item !== 'string' || !disallowedToolNamePattern.test(item)) {
      throw new PierError('invalid_request', 'disallowedTools 包含非法工具名称。', 400);
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  return deduped.length > 0 ? deduped : undefined;
}

/**
 * Normalize `ReplySettings`, validating `serviceTier` syntax and deduplicating
 * `disallowedTools` (collapsing an empty `disallowedTools` array to absent).
 */
export function normalizeReplySettings(
  settings: ReplySettings | undefined,
): ReplySettings | undefined {
  if (!settings) return undefined;
  let next: ReplySettings = settings;
  if (settings.serviceTier !== undefined) {
    const normalizedTier = normalizeServiceTierId(settings.serviceTier);
    if (!normalizedTier) {
      throw new PierError('invalid_request', 'serviceTier 包含非法档位标识。', 400);
    }
    if (normalizedTier !== settings.serviceTier) {
      next = { ...next, serviceTier: normalizedTier };
    }
  } else if (Object.prototype.hasOwnProperty.call(settings, 'serviceTier')) {
    const { serviceTier: _omitted, ...rest } = next;
    next = rest;
  }
  if (next.disallowedTools === undefined) {
    return Object.keys(next).length > 0 ? next : undefined;
  }
  const normalizedTools = normalizeDisallowedTools(next.disallowedTools);
  const { disallowedTools: _raw, ...rest } = next;
  if (normalizedTools) return { ...rest, disallowedTools: normalizedTools };
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/**
 * Fail-closed check: when a caller explicitly requests non-empty `disallowedTools`,
 * the target runtime adapter must advertise `supportsDisallowedTools: true`.
 */
export function assertAdapterSupportsDisallowedTools(
  adapter: Pick<Adapter, 'supportsDisallowedTools'>,
  settings: ReplySettings | undefined,
): void {
  const tools = normalizeDisallowedTools(settings?.disallowedTools);
  if (!tools?.length) return;
  if (adapter.supportsDisallowedTools !== true) {
    throw new PierError(
      'tool_policy_unsupported',
      '当前运行时不支持按次工具限制（disallowedTools）。',
      409,
    );
  }
}
