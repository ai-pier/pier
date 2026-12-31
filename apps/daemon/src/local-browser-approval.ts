import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import { accessLinkPattern } from './journal.ts';
import { issueWebSessionForReply } from './server/web-sessions.ts';
import type { WebSessionCookieOptions } from './server/web-session-cookie.ts';
import { asJournalStorage } from './storage/sqlite.ts';
import type { JournalStoreInput } from './storage/types.ts';

export interface LocalBrowserApproval {
  available(): boolean;
  confirm(code: string, signal: AbortSignal): Promise<boolean>;
}

const run = promisify(execFile);
const macDialog = `
on run argv
  try
    set requestCode to item 1 of argv
    set decision to display dialog ("只在你刚刚从 Pier 页面发起请求，且页面中的确认码是 " & requestCode & " 时允许。本次授权可查看和续聊此工作区的会话。") with title "Pier · 打开本机会话" buttons {"拒绝", "允许"} default button "拒绝" cancel button "拒绝" with icon caution giving up after 45
    if gave up of decision then return "declined"
    if button returned of decision is "允许" then return "approved"
    return "declined"
  on error number -128
    return "declined"
  end try
end run`;

export function platformBrowserApproval(): LocalBrowserApproval | undefined {
  if (process.platform !== 'darwin') return;
  return {
    available() {
      const uid = process.getuid?.();
      return !!uid && statSync('/dev/console', { throwIfNoEntry: false })?.uid === uid;
    },
    async confirm(code, signal) {
      const { stdout } = await run('/usr/bin/osascript', ['-e', macDialog, code], {
        encoding: 'utf8',
        signal,
        timeout: 50_000,
      });
      return stdout.trim() === 'approved';
    },
  };
}

function localOrigin(req: FastifyRequest) {
  const { localAddress, localPort, remoteAddress } = req.raw.socket;
  if (localAddress !== '127.0.0.1' || remoteAddress !== '127.0.0.1' || !localPort) return;
  const host = `127.0.0.1:${localPort}`;
  if (req.headers.host === host && req.protocol === 'http') return `http://${host}`;
}

export function isLocalBrowser(req: FastifyRequest) {
  const origin = localOrigin(req);
  return (
    !!origin && req.headers.origin === origin && req.headers['sec-fetch-site'] === 'same-origin'
  );
}

function requireLocalBrowser(req: FastifyRequest) {
  if (!isLocalBrowser(req))
    throw new PierError('origin_denied', '请从 Mac 本机的 Pier 页面发起确认。', 403);
}

export function localBrowserApprovalRoutes(
  app: FastifyInstance,
  journalInput: JournalStoreInput,
  approval: LocalBrowserApproval,
  cookieOptions: WebSessionCookieOptions = { publicBasePath: '', trustForwardedPrefix: false },
) {
  const journal = asJournalStorage(journalInput);
  // A logged-in desktop can only present one workspace authorization prompt at a time.
  let prompting = false;
  app.get('/api/access/local', async (req) => ({
    available: !!localOrigin(req) && approval.available(),
  }));
  app.post<{ Body: { grant: string } }>(
    '/api/access/local/restore',
    {
      bodyLimit: 128,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['grant'],
          properties: { grant: { type: 'string', pattern: accessLinkPattern } },
        },
      },
    },
    async (req, reply) => {
      requireLocalBrowser(req);
      const valid = journal.consumeBrowserGrant
        ? await journal.consumeBrowserGrant(req.body.grant)
        : await journal.hasBrowserGrant(req.body.grant);
      if (!valid)
        throw new PierError('local_grant_expired', '浏览器的本机授权已过期，请重新确认。', 401);
      return issueWebSessionForReply({
        journal,
        req,
        reply,
        authMethod: 'migrated',
        cookieOptions,
        migrated: true,
      });
    },
  );
  app.post<{ Body: { code: string } }>(
    '/api/access/local',
    {
      bodyLimit: 128,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['code'],
          properties: { code: { type: 'string', pattern: '^\\d{6}$' } },
        },
      },
    },
    async (req, reply) => {
      requireLocalBrowser(req);
      if (!approval.available())
        throw new PierError('local_approval_unavailable', 'Mac 当前没有可用的桌面会话。', 503);
      if (prompting)
        throw new PierError('local_approval_pending', '已有一条本机确认正在等待处理。', 409);

      prompting = true;
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      reply.raw.once('close', disconnect);
      let approved: boolean;
      try {
        approved = await approval.confirm(req.body.code, controller.signal);
      } catch {
        if (controller.signal.aborted) return;
        throw new PierError(
          'local_approval_unavailable',
          'Mac 无法显示确认窗口。请确认桌面已解锁。',
          503,
        );
      } finally {
        prompting = false;
        reply.raw.off('close', disconnect);
      }
      if (controller.signal.aborted) return;
      if (!approved) throw new PierError('local_approval_declined', '本次确认已取消或超时。', 403);
      return issueWebSessionForReply({
        journal,
        req,
        reply,
        authMethod: 'local_approval',
        cookieOptions,
      });
    },
  );
}
