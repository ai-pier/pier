import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import pino from 'pino';
import { installAccessLogging } from '../src/access-log.ts';
import { RotatingLogStream } from '../src/rotating-log.ts';

test('access logging emits one compact line per request and strips the query string', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-access-'));
  const file = join(dir, 'daemon.log');
  const sink = new RotatingLogStream({ filePath: file, maxBytes: 1024 * 1024, maxFiles: 2 });
  const logger: FastifyBaseLogger = pino({ level: 'info' }, sink);
  const app = Fastify({ loggerInstance: logger, disableRequestLogging: true });
  installAccessLogging(app);
  app.get('/ping', async () => ({ ok: true }));
  await app.ready();

  await app.inject({ method: 'GET', url: '/ping?topic=secret-topic-value' });
  await app.inject({ method: 'GET', url: '/ping' });

  await app.close();
  await new Promise<void>((resolve) => sink.end(() => resolve()));

  const text = readFileSync(file, 'utf8');
  const lines = text
    .trim()
    .split('\n')
    .filter((line) => line.length > 0);
  assert.equal(lines.length, 2, `expected exactly one access line per request, got:\n${text}`);
  for (const line of lines) {
    const record = JSON.parse(line) as {
      msg?: string;
      req?: { url?: string };
      res?: { statusCode?: number };
    };
    assert.equal(record.msg, 'request completed');
    assert.equal(record.res?.statusCode, 200);
  }
  assert.match(text, /"url":"\/ping"/);
  assert.doesNotMatch(text, /secret-topic-value/);
});
