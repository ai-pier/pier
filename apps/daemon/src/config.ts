import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { localPierConfig, sourcePath } from '@ai-pier/core/local';

export { sourcePath };
export function configuration(env: NodeJS.ProcessEnv = process.env) {
  let roots: string[] | null = null;
  if (env.PIER_PROJECTS !== undefined) {
    const raw: unknown = JSON.parse(env.PIER_PROJECTS);
    if (
      !Array.isArray(raw) ||
      !raw.every((x) => typeof x === 'string' && isAbsolute(x) && statSync(x).isDirectory())
    ) {
      throw new Error('PIER_PROJECTS 应为已有项目目录的 JSON 数组');
    }
    roots = raw.map((path: string) => realpathSync.native(path));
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
  return {
    ...localPierConfig(env),
    host: env.PIER_HOST?.trim() || '127.0.0.1',
    publicCert: env.PIER_PUBLIC_CERT ? sourcePath(env.PIER_PUBLIC_CERT) : undefined,
    roots,
    allowedOrigins,
    serviceTokens,
    plugins,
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
