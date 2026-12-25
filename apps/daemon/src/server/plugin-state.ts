import type { FastifyInstance } from 'fastify';
import { PierError, type PluginStateRecord } from '@ai-pier/core';
import {
  PLUGIN_STATE_MAX_BYTES,
  normalizePluginStateId,
  normalizePluginStatePrincipal,
  validateAndSerializePluginState,
} from '../storage/plugin-state-store.ts';
import type { ServerContext } from '../server.ts';

const NON_NEGATIVE_INT_RE = /^(?:0|[1-9]\d*)$/;

function parseNonNegativeRevisionString(raw: string, sourceLabel: string): number {
  const trimmed = raw.trim();
  if (!NON_NEGATIVE_INT_RE.test(trimmed)) {
    throw new PierError('invalid_request', `${sourceLabel} 必须为非负整数。`, 400);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new PierError('invalid_request', `${sourceLabel} 必须为安全非负整数。`, 400);
  }
  return value;
}

function parseIfMatchRevision(headerValue: string | string[] | undefined): number | undefined {
  if (headerValue === undefined) return undefined;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PierError('invalid_request', 'If-Match 请求头不能为空。', 400);
  }
  const withoutWeak = trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
  const unwrapped =
    withoutWeak.length >= 2 && withoutWeak.startsWith('"') && withoutWeak.endsWith('"')
      ? withoutWeak.slice(1, -1).trim()
      : withoutWeak;
  return parseNonNegativeRevisionString(unwrapped, 'If-Match');
}

function resolveExpectedRevision(
  queryValue: unknown,
  ifMatchHeader: string | string[] | undefined,
): number | undefined {
  let fromQuery: number | undefined;
  if (queryValue !== undefined) {
    if (typeof queryValue !== 'string') {
      throw new PierError('invalid_request', 'expectedRevision 必须为非负整数。', 400);
    }
    fromQuery = parseNonNegativeRevisionString(queryValue, 'expectedRevision');
  }
  const fromHeader = parseIfMatchRevision(ifMatchHeader);
  if (fromQuery !== undefined && fromHeader !== undefined && fromQuery !== fromHeader) {
    throw new PierError('invalid_request', 'expectedRevision 与 If-Match 版本号不一致。', 400);
  }
  return fromQuery ?? fromHeader;
}

export function registerPluginStateRoutes(
  api: FastifyInstance,
  { journal, shareGrants, principals, registry }: ServerContext,
) {
  function assertEnabledPluginId(rawId: string): string {
    const pluginId = normalizePluginStateId(rawId);
    const loaded = registry.loadedIds();
    if (!loaded.includes(pluginId)) {
      throw new PierError('plugin_not_found', `插件 "${pluginId}" 未安装或未启用。`, 404);
    }
    return pluginId;
  }

  api.get<{ Params: { id: string } }>(
    '/plugins/:id/state',
    async (req): Promise<PluginStateRecord> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '外部分享凭证无权访问插件状态。', 403);
      }
      const pluginId = assertEnabledPluginId(req.params.id);
      if (!journal.pluginState) {
        return { state: null, updatedAt: null };
      }
      const principal = principals.get(req);
      const principalId = normalizePluginStatePrincipal(principal?.id);
      return journal.pluginState.get(principalId, pluginId);
    },
  );

  // Register a scoped sub-plugin so we can inspect raw JSON text for __proto__ keys
  // before Fastify's default JSON parser strips or mutates prototype-polluting keys.
  api.register(async (scoped) => {
    scoped.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: PLUGIN_STATE_MAX_BYTES * 2 },
      (_req, body, done) => {
        const text = typeof body === 'string' ? body : body.toString('utf8');
        if (Buffer.byteLength(text, 'utf8') > PLUGIN_STATE_MAX_BYTES) {
          done(
            new PierError(
              'plugin_state_too_large',
              `插件状态大小超过 ${PLUGIN_STATE_MAX_BYTES} 字节（64 KB）上限。`,
              413,
            ),
          );
          return;
        }
        try {
          const parsed: unknown = JSON.parse(text);
          done(null, parsed);
        } catch {
          done(new PierError('invalid_request', '插件状态请求体不是合法 JSON。', 400));
        }
      },
    );

    scoped.put<{ Params: { id: string }; Querystring: { expectedRevision?: string } }>(
      '/plugins/:id/state',
      {
        bodyLimit: PLUGIN_STATE_MAX_BYTES * 2,
      },
      async (req): Promise<PluginStateRecord> => {
        if (shareGrants.has(req)) {
          throw new PierError('share_scope_denied', '外部分享凭证无权写入插件状态。', 403);
        }
        const pluginId = assertEnabledPluginId(req.params.id);
        if (!journal.pluginState) {
          throw new PierError(
            'plugin_state_unavailable',
            '当前存储后端不支持插件状态持久化。',
            503,
          );
        }
        const expectedRevision = resolveExpectedRevision(
          req.query?.expectedRevision,
          req.headers['if-match'],
        );
        const { sanitized } = validateAndSerializePluginState(req.body);
        const principal = principals.get(req);
        const principalId = normalizePluginStatePrincipal(principal?.id);
        return journal.pluginState.set(
          principalId,
          pluginId,
          sanitized,
          expectedRevision !== undefined ? { expectedRevision } : undefined,
        );
      },
    );
  });
}
