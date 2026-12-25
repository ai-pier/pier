import type { FastifyInstance } from 'fastify';
import { PierError, type PluginStateRecord } from '@ai-pier/core';
import {
  PLUGIN_STATE_MAX_BYTES,
  normalizePluginStateId,
  normalizePluginStatePrincipal,
  validateAndSerializePluginState,
} from '../storage/plugin-state-store.ts';
import type { ServerContext } from '../server.ts';

const FORBIDDEN_RAW_KEY_PATTERN = /"(?:__proto__|constructor|prototype)"\s*:/;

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
        if (FORBIDDEN_RAW_KEY_PATTERN.test(text)) {
          done(
            new PierError(
              'invalid_request',
              '插件状态包含非法保留键名（__proto__ / constructor / prototype）。',
              400,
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

    scoped.put<{ Params: { id: string } }>(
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
        const { sanitized } = validateAndSerializePluginState(req.body);
        const principal = principals.get(req);
        const principalId = normalizePluginStatePrincipal(principal?.id);
        return journal.pluginState.set(principalId, pluginId, sanitized);
      },
    );
  });
}
