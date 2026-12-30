import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  accessTokenKey,
  pierDatabase,
  localPierConfig,
  requirePrivateStateDirectory,
} from '@ai-pier/core/local';
import { PierClient } from './client.ts';
import { PierClientError } from './transport.ts';
export { PierClient, PierClientError };

/** Authorize a CLI against the daemon on this device using the current user's private state. */
export function openLocalPier(env: NodeJS.ProcessEnv = process.env): PierClient {
  const { port, state } = localPierConfig(env);
  const database = join(state, pierDatabase);
  const unavailable = () =>
    new PierClientError('local_daemon_unavailable', '请先启动本机 Pier 服务。', 503);
  if (!existsSync(database)) throw unavailable();
  requirePrivateStateDirectory(state);
  const db = new DatabaseSync(database, { readOnly: true, timeout: 1000 });
  try {
    const token = db.prepare('SELECT value FROM settings WHERE key=?').get(accessTokenKey)?.value;
    if (typeof token !== 'string' || !token) throw unavailable();
    return new PierClient({ baseUrl: `http://127.0.0.1:${port}`, token });
  } finally {
    db.close();
  }
}
