import pino, { type LoggerOptions } from 'pino';
import type { FastifyServerOptions } from 'fastify';
import { bridgeConsoleToStream, RotatingLogStream } from './rotating-log.ts';

type FastifyLoggerOption = NonNullable<FastifyServerOptions['logger']>;

export interface ServerLoggerConfig {
  logger?: FastifyLoggerOption;
  loggerInstance?: FastifyServerOptions['loggerInstance'];
}

/**
 * Build the Fastify/pino logger wiring. Managed background daemons pass an
 * explicit `logFile` so structured logs and `console` output write through a
 * size-rotating sink; the pre-built pino instance must be supplied via
 * Fastify's `loggerInstance` (the `logger` option only accepts a config object).
 * Direct foreground `pier serve` runs (TTY, containers, systemd, or tests with
 * piped stdout) omit `logFile` and keep pino on stdout via a plain config.
 * Without a level logging stays disabled exactly as before.
 */
export function createServerLogger(
  logLevel: string | undefined,
  logFile: string | undefined,
): ServerLoggerConfig {
  if (!logLevel) return { logger: false };
  const options: LoggerOptions = {
    level: logLevel,
    redact: ['req.headers.authorization', 'req.headers["x-pier-mcp-session-credential"]'],
    serializers: {
      // The search string can contain a user's topic. Keep routing and timing in access logs.
      req: (req: { method?: string; url?: string; host?: string; ip?: string }) => ({
        method: req.method,
        url: req.url?.split('?', 1)[0],
        host: req.host,
        remoteAddress: req.ip,
      }),
      res: (res: { statusCode?: number }) => ({ statusCode: res?.statusCode }),
    },
  };
  const rotatingLog = logFile ? new RotatingLogStream({ filePath: logFile }) : undefined;
  if (rotatingLog) {
    bridgeConsoleToStream(rotatingLog);
    return { loggerInstance: pino(options, rotatingLog) };
  }
  return { logger: options };
}
