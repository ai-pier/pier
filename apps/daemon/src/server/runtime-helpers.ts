import { channel } from 'node:diagnostics_channel';
import { readFileSync } from 'node:fs';
import type { FastifyBaseLogger } from 'fastify';

export function readDefaultServerVersion(fromUrl: string): string {
  for (const rel of ['../../../package.json', '../../../../package.json', '../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, fromUrl), 'utf8')) as {
        version?: unknown;
      };
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch {
      /* try next candidate */
    }
  }
  return '0.0.0-dev';
}

export function subscribeNativeDiagnostics(log: FastifyBaseLogger): Array<() => void> {
  const disposers = [
    'ai-pier.device.sync',
    'ai-pier.codex.transport',
    'ai-pier.codex.observation',
    'ai-pier.claude.native',
    'ai-pier.claude.stream',
  ].map((name) => {
    const source = channel(name);
    const listener = (event: unknown) =>
      log.warn({ source: name, event }, 'pier.native.diagnostic');
    source.subscribe(listener);
    return () => source.unsubscribe(listener);
  });
  for (const [ch, level, msg] of [
    ['ai-pier.claude.history', 'debug', 'pier.claude.history'],
    ['ai-pier.operation', 'warn', 'pier.operation.unconfirmed'],
    ['ai-pier.device.link', 'warn', 'pier.device.handshake_failed'],
  ] as const) {
    const src = channel(ch);
    const fn = (event: unknown) => log[level]({ event }, msg);
    src.subscribe(fn);
    disposers.push(() => src.unsubscribe(fn));
  }
  return disposers;
}
