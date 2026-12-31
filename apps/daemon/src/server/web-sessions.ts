import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { accessLinkPattern } from '../journal.ts';
import { isLocalBrowser } from '../local-browser-approval.ts';
import { formatClearPluginAssetCookie } from '../plugin-asset-auth.ts';
import { TOKEN_43_REGEX } from '../storage/journal-logic.ts';
import type { JournalStorage } from '../storage/types.ts';
import {
  summarizeDeviceLabel,
  type WebSessionAuthMethod,
  type WebSessionStore,
} from '../storage/web-session-logic.ts';
import {
  appendSetCookieHeader,
  formatClearWebSessionCookie,
  formatWebSessionRefreshCookie,
  hasRawWebSessionCookie,
  readWebSessionRefreshCookie,
  type WebSessionCookieOptions,
} from './web-session-cookie.ts';

export interface WebSessionTokenResponse {
  readonly token: string;
  readonly expiresAt: string;
  readonly sessionId: string;
  readonly migrated?: boolean;
}

function requireWebSessionStore(journal: JournalStorage): WebSessionStore {
  if (!journal.webSessions) {
    throw new PierError('internal_error', '当前存储未启用持久浏览器会话支持。', 500);
  }
  return journal.webSessions;
}

export async function issueWebSessionForReply(params: {
  readonly journal: JournalStorage;
  readonly req: FastifyRequest;
  readonly reply: FastifyReply;
  readonly authMethod: WebSessionAuthMethod;
  readonly cookieOptions: WebSessionCookieOptions;
  readonly migrated?: boolean;
}): Promise<WebSessionTokenResponse> {
  const store = requireWebSessionStore(params.journal);
  const deviceLabel = summarizeDeviceLabel(params.req.headers['user-agent']);
  const issued = await store.issue(params.authMethod, deviceLabel);
  appendSetCookieHeader(
    params.reply,
    formatWebSessionRefreshCookie(
      issued.refreshToken,
      params.req,
      params.cookieOptions,
      issued.refreshMaxAgeSeconds,
    ),
  );
  return {
    token: issued.accessToken,
    expiresAt: issued.accessExpiresAt,
    sessionId: issued.sessionId,
    ...(params.migrated ? { migrated: true } : {}),
  };
}

interface RefreshRequestBody {
  legacyPasswordSession?: string;
  legacyBrowserGrant?: string;
}

const refreshBodySchema = {
  anyOf: [
    { type: 'null' },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        legacyPasswordSession: { type: 'string', pattern: accessLinkPattern },
        legacyBrowserGrant: { type: 'string', pattern: accessLinkPattern },
      },
    },
  ],
};

const logoutBodySchema = {
  anyOf: [
    { type: 'null' },
    {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  ],
};

const sessionIdParamsSchema = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', format: 'uuid' },
  },
};

export function registerPublicWebSessionRoutes(params: {
  readonly app: FastifyInstance;
  readonly journal: JournalStorage;
  readonly expected: Buffer;
  readonly cookieOptions: WebSessionCookieOptions;
  readonly assertBrowserAuthOrigin: (req: FastifyRequest, message: string) => void;
  readonly onSessionRevoked?: (sessionId: string) => void;
}): void {
  const { app, journal, expected, cookieOptions, assertBrowserAuthOrigin, onSessionRevoked } =
    params;

  app.post<{ Body: RefreshRequestBody | null }>(
    '/api/access/session/refresh',
    {
      bodyLimit: 1024,
      onRequest: async (req) => {
        assertBrowserAuthOrigin(req, '请在工作区页面刷新登录态。');
      },
      schema: { body: refreshBodySchema },
    },
    async (req, reply) => {
      const store = requireWebSessionStore(journal);
      const refreshCookie = readWebSessionRefreshCookie(req);
      const deviceLabel = summarizeDeviceLabel(req.headers['user-agent']);

      if (refreshCookie) {
        const refreshed = await store.refresh(refreshCookie, deviceLabel);
        if (refreshed) {
          if (refreshed.rotated && refreshed.refreshToken) {
            appendSetCookieHeader(
              reply,
              formatWebSessionRefreshCookie(
                refreshed.refreshToken,
                req,
                cookieOptions,
                refreshed.refreshMaxAgeSeconds,
              ),
            );
          }
          return {
            token: refreshed.accessToken,
            expiresAt: refreshed.accessExpiresAt,
            sessionId: refreshed.sessionId,
          };
        }
      }

      // One-time seamless migration from legacy localStorage credentials or `#token=` master token.
      const body = req.body ?? {};
      if (body.legacyPasswordSession) {
        const consumed = journal.consumePasswordSession
          ? await journal.consumePasswordSession(body.legacyPasswordSession)
          : await journal.hasPasswordSession(body.legacyPasswordSession);
        if (consumed) {
          return issueWebSessionForReply({
            journal,
            req,
            reply,
            authMethod: 'migrated',
            cookieOptions,
            migrated: true,
          });
        }
      }

      if (body.legacyBrowserGrant && isLocalBrowser(req)) {
        const consumed = journal.consumeBrowserGrant
          ? await journal.consumeBrowserGrant(body.legacyBrowserGrant)
          : await journal.hasBrowserGrant(body.legacyBrowserGrant);
        if (consumed) {
          return issueWebSessionForReply({
            journal,
            req,
            reply,
            authMethod: 'migrated',
            cookieOptions,
            migrated: true,
          });
        }
      }

      // Allow same-origin `#token=` admin master credential or legacy sessionStorage password_session
      // token to exchange into a revocable web_session.
      const header = req.headers.authorization ?? '';
      const authBuf = Buffer.from(header);
      if (authBuf.length === expected.length && timingSafeEqual(authBuf, expected)) {
        return issueWebSessionForReply({
          journal,
          req,
          reply,
          authMethod: 'migrated',
          cookieOptions,
          migrated: true,
        });
      }
      const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (bearer && TOKEN_43_REGEX.test(bearer)) {
        const consumed = journal.consumePasswordSession
          ? await journal.consumePasswordSession(bearer)
          : await journal.hasPasswordSession(bearer);
        if (consumed) {
          return issueWebSessionForReply({
            journal,
            req,
            reply,
            authMethod: 'migrated',
            cookieOptions,
            migrated: true,
          });
        }
      }

      if (refreshCookie) {
        const failureKind = await store.inspectRefreshFailure?.(refreshCookie);
        if (failureKind !== 'stale_rotation') {
          appendSetCookieHeader(reply, formatClearWebSessionCookie(req, cookieOptions));
        }
        throw new PierError('session_expired', '登录状态已失效，请重新登录。', 401);
      }
      if (hasRawWebSessionCookie(req)) {
        appendSetCookieHeader(reply, formatClearWebSessionCookie(req, cookieOptions));
        throw new PierError('session_expired', '登录状态已失效，请重新登录。', 401);
      }
      throw new PierError('session_missing', '当前未登录或会话已过期，请重新登录。', 401);
    },
  );

  app.post<{ Body: Record<string, never> | null }>(
    '/api/access/session/logout',
    {
      bodyLimit: 512,
      onRequest: async (req) => {
        assertBrowserAuthOrigin(req, '请在工作区页面退出登录。');
      },
      schema: { body: logoutBodySchema },
    },
    async (req, reply) => {
      const store = requireWebSessionStore(journal);
      const revokedIds = new Set<string>();
      let revoked = false;
      const refreshCookie = readWebSessionRefreshCookie(req);
      if (refreshCookie) {
        const revokedByRefresh = await store.revokeByRefresh(refreshCookie);
        if (revokedByRefresh) {
          revokedIds.add(revokedByRefresh);
          revoked = true;
        }
      }
      const header = req.headers.authorization ?? '';
      const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (bearer) {
        const revokedByAccess = await store.revokeByAccess(bearer);
        if (revokedByAccess) {
          revokedIds.add(revokedByAccess);
          revoked = true;
        } else if (journal.consumePasswordSession && TOKEN_43_REGEX.test(bearer)) {
          const consumedLegacy = await journal.consumePasswordSession(bearer);
          if (consumedLegacy) {
            revoked = true;
          }
        }
      }
      for (const sessionId of revokedIds) {
        onSessionRevoked?.(sessionId);
      }
      appendSetCookieHeader(reply, formatClearWebSessionCookie(req, cookieOptions));
      appendSetCookieHeader(
        reply,
        formatClearPluginAssetCookie(
          req,
          cookieOptions.publicBasePath,
          cookieOptions.trustForwardedPrefix,
        ),
      );
      return { ok: true, revoked };
    },
  );
}

export function registerAuthenticatedWebSessionRoutes(params: {
  readonly api: FastifyInstance;
  readonly journal: JournalStorage;
  readonly requireAdmin: (req: object) => void;
  readonly webSessionIds: WeakMap<object, string>;
  readonly cookieOptions: WebSessionCookieOptions;
  readonly onSessionRevoked?: (sessionId: string) => void;
}): void {
  const { api, journal, requireAdmin, webSessionIds, cookieOptions, onSessionRevoked } = params;

  api.get('/access/sessions', async (req, reply) => {
    requireAdmin(req);
    reply.header('Cache-Control', 'no-store');
    const store = requireWebSessionStore(journal);
    const currentId = webSessionIds.get(req);
    const sessions = await store.list(currentId);
    return { sessions };
  });

  api.delete<{ Params: { id: string } }>(
    '/access/sessions/:id',
    { schema: { params: sessionIdParamsSchema } },
    async (req, reply) => {
      requireAdmin(req);
      const store = requireWebSessionStore(journal);
      const revokedId = await store.revokeById(req.params.id);
      if (!revokedId) {
        throw new PierError('session_not_found', '登录会话不存在或已失效。', 404);
      }
      onSessionRevoked?.(revokedId);
      if (webSessionIds.get(req) === req.params.id) {
        appendSetCookieHeader(reply, formatClearWebSessionCookie(req, cookieOptions));
        appendSetCookieHeader(
          reply,
          formatClearPluginAssetCookie(
            req,
            cookieOptions.publicBasePath,
            cookieOptions.trustForwardedPrefix,
          ),
        );
      }
      return { ok: true, id: req.params.id };
    },
  );
}
