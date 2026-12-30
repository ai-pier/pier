import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';

export async function isSessionGroupProtected(
  host: PierPluginServerHost,
  sessionId: string,
): Promise<boolean> {
  if (!sessionId || typeof host.readSessionProtection !== 'function') return false;
  const protection = await host.readSessionProtection(sessionId);
  return protection.preventGrouping === true;
}

export async function assertSessionGroupable(
  host: PierPluginServerHost,
  sessionId: string,
): Promise<void> {
  if (await isSessionGroupProtected(host, sessionId)) {
    throw new PierError('session_protected', '该会话受自动化保护，禁止绑定至事项。', 403);
  }
}
