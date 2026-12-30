import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { localPierConfig, sourcePath } from '@ai-pier/core/local';
import { hubOrigin } from './hub-origin.ts';
import {
  parsePostgresSslEnv,
  validatePostgresConnectionString,
} from './storage/postgres-config.ts';
import { validatePostgresSchema } from './storage/postgres-schema.ts';

export { sourcePath };

/**
 * Validate and normalize a public reverse-proxy base path prefix (e.g. `'/pier-hub'`).
 * Returns `''` for `undefined`, `''`, or `'/'`.
 * Throws a descriptive error for unsafe or malformed values (control chars, whitespace,
 * Cookie/URL delimiters, backslashes, double slashes, or `.`/`..` path segments).
 */
export function normalizePublicBasePath(value: string | undefined): string {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string') {
    throw new Error('Invalid publicBasePath: must be a string');
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Invalid publicBasePath: must not contain control characters');
  }
  if (/\s/.test(value)) {
    throw new Error('Invalid publicBasePath: must not contain whitespace');
  }
  if (/[;?#\\]/.test(value)) {
    throw new Error('Invalid publicBasePath: must not contain ";", "?", "#", or "\\\\"');
  }
  if (/[^\x21-\x7e]/.test(value)) {
    throw new Error('Invalid publicBasePath: must contain only printable ASCII characters');
  }
  if (!value.startsWith('/')) {
    throw new Error('Invalid publicBasePath: must start with "/"');
  }
  if (value.includes('//')) {
    throw new Error('Invalid publicBasePath: must not contain "//"');
  }
  if (value === '/') return '';
  const normalized = value.endsWith('/') ? value.slice(0, -1) : value;
  const segments = normalized.slice(1).split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error('Invalid publicBasePath: must not contain "." or ".." path segments');
    }
    if (segment.includes('%')) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        throw new Error('Invalid publicBasePath: invalid percent-encoding');
      }
      if (decoded === '.' || decoded === '..' || /[\x00-\x1f\x7f/\\;]/.test(decoded)) {
        throw new Error('Invalid publicBasePath: contains forbidden encoded path segment');
      }
    }
  }
  return normalized;
}

function parseBooleanEnv(raw?: string): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

export function configuration(env: NodeJS.ProcessEnv = process.env) {
  let roots: string[] | null = null;
  if (env.PIER_PROJECTS !== undefined) {
    let raw: unknown;
    try {
      raw = JSON.parse(env.PIER_PROJECTS);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`PIER_PROJECTS 应为已有项目目录的 JSON 数组（JSON 解析失败: ${detail}）`, {
        cause: error,
      });
    }
    if (
      !Array.isArray(raw) ||
      !raw.every(
        (x) => typeof x === 'string' && isAbsolute(x) && existsSync(x) && statSync(x).isDirectory(),
      )
    ) {
      throw new Error('PIER_PROJECTS 应为已有项目目录的 JSON 数组');
    }
    roots = raw.map((path: string) => realpathSync.native(path));
  }
  let publicBasePath: string;
  try {
    publicBasePath = normalizePublicBasePath(env.PIER_PUBLIC_BASE_PATH);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Invalid PIER_PUBLIC_BASE_PATH: ${detail.replace(/^Invalid publicBasePath:\s*/, '')}`,
    );
  }
  const trustForwardedPrefix = parseBooleanEnv(env.PIER_TRUST_FORWARDED_PREFIX);
  let publicOrigin: string | undefined;
  const rawPublicOrigin = env.PIER_PUBLIC_ORIGIN?.trim();
  if (rawPublicOrigin) {
    const validated = hubOrigin(rawPublicOrigin);
    if (publicBasePath) {
      const parsed = new URL(validated);
      publicOrigin =
        parsed.pathname === '/' || parsed.pathname === ''
          ? hubOrigin(`${validated}${publicBasePath}`)
          : validated;
    } else {
      publicOrigin = validated;
    }
  }
  const splitCsv = (raw?: string) =>
    (raw ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
  const allowedOrigins = splitCsv(env.PIER_ALLOWED_ORIGINS);
  const serviceTokens = splitCsv(env.PIER_SERVICE_TOKENS);
  const plugins = splitCsv(env.PIER_PLUGINS);
  const webhookForwardHeaders = splitCsv(env.PIER_WEBHOOK_FORWARD_HEADERS);
  const databaseUrl = env.PIER_DATABASE_URL?.trim() || undefined;
  if (databaseUrl) {
    validatePostgresConnectionString(databaseUrl);
  }
  const databaseSchema = env.PIER_DATABASE_SCHEMA?.trim() || undefined;
  if (databaseSchema) {
    validatePostgresSchema(databaseSchema);
  }
  const databaseSsl = parsePostgresSslEnv(env.PIER_DATABASE_SSL);
  return {
    ...localPierConfig(env),
    host: env.PIER_HOST?.trim() || '127.0.0.1',
    publicCert: env.PIER_PUBLIC_CERT ? sourcePath(env.PIER_PUBLIC_CERT) : undefined,
    publicOrigin,
    publicBasePath,
    trustForwardedPrefix,
    roots,
    allowedOrigins,
    serviceTokens,
    plugins,
    database: {
      url: databaseUrl,
      schema: databaseSchema,
      ssl: databaseSsl,
    },
    webhooks: {
      authResolveUrl: env.PIER_AUTH_RESOLVE_URL?.trim() || undefined,
      enrollAuthUrl: env.PIER_ENROLL_AUTH_URL?.trim() || undefined,
      sessionAclUrl: env.PIER_SESSION_ACL_URL?.trim() || undefined,
      resourceAclUrl: env.PIER_RESOURCE_ACL_URL?.trim() || undefined,
      eventWebhookUrl: env.PIER_EVENT_WEBHOOK_URL?.trim() || undefined,
      webhookSecret: env.PIER_WEBHOOK_SECRET?.trim() || undefined,
      webhookForwardHeaders,
    },
    logLevel: env.PIER_LOG_LEVEL ?? 'info',
  };
}
export function projectPolicy(roots: string[] | null) {
  return ({ cwd }: { cwd: string }) => {
    if (roots === null) return true;
    if (!isAbsolute(cwd) || !existsSync(cwd)) return false;
    const path = realpathSync(cwd);
    return roots.some((root) => {
      const rel = relative(root, path);
      return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
    });
  };
}
