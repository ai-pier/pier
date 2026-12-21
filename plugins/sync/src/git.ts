import { execFile } from 'node:child_process';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PierError } from '@ai-pier/core';
import {
  sha256,
  type GitBackupConfig,
  type MemoryPayload,
  type RulePayload,
  type SkillPayload,
  type SyncAsset,
} from './model.ts';
import {
  assertNoSecrets,
  assertSafeRelativePath,
  detectKnownSecretPattern,
  isHighEntropySecret,
  redactSecretsFromText,
} from './security.ts';
import { syncPluginDir, type HubSyncStore } from './store.ts';

const execFileAsync = promisify(execFile);

export interface GitBackupRunResult {
  status: 'ok' | 'noop' | 'failed';
  commit?: string;
  error?: string;
  exportedAssets: number;
}

async function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: '0',
    },
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

function repoDirForOwner(stateDir: string, ownerId: string): string {
  return join(syncPluginDir(stateDir), 'git-backup', sha256(ownerId).slice(0, 16));
}

async function writeCanonicalExportTree(
  repoDir: string,
  ownerId: string,
  assets: readonly SyncAsset[],
): Promise<number> {
  const activeAssets = assets.filter((a) => !a.deleted);
  // Validate zero secrets before touching export directory
  for (const asset of activeAssets) {
    assertNoSecrets(asset.kind, asset.payload);
  }

  const assetsRoot = join(repoDir, 'assets');
  await rm(assetsRoot, { recursive: true, force: true });
  await mkdir(assetsRoot, { recursive: true, mode: 0o700 });

  const manifestEntries = [];
  for (const asset of activeAssets) {
    manifestEntries.push({
      kind: asset.kind,
      key: asset.key,
      title: asset.title,
      revision: asset.revision,
      contentHash: asset.contentHash,
      scope: asset.scope,
      updatedAt: asset.updatedAt,
    });

    if (asset.kind === 'memory' || asset.kind === 'rule') {
      const dir = join(assetsRoot, asset.kind);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const payload = asset.payload as MemoryPayload | RulePayload;
      await writeFile(
        join(dir, `${asset.key}.json`),
        JSON.stringify(
          {
            kind: asset.kind,
            key: asset.key,
            title: asset.title,
            revision: asset.revision,
            scope: asset.scope,
            contentHash: asset.contentHash,
            updatedAt: asset.updatedAt,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      await writeFile(join(dir, `${asset.key}.md`), payload.content + '\n', 'utf8');
    } else if (asset.kind === 'mcp') {
      const dir = join(assetsRoot, 'mcp');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(
        join(dir, `${asset.key}.json`),
        JSON.stringify(
          {
            kind: asset.kind,
            key: asset.key,
            title: asset.title,
            revision: asset.revision,
            scope: asset.scope,
            contentHash: asset.contentHash,
            payload: asset.payload,
            updatedAt: asset.updatedAt,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
    } else if (asset.kind === 'skill') {
      const skillDir = join(assetsRoot, 'skill', asset.key);
      const filesDir = join(skillDir, 'files');
      await mkdir(filesDir, { recursive: true, mode: 0o700 });
      const payload = asset.payload as SkillPayload;
      await writeFile(
        join(skillDir, 'meta.json'),
        JSON.stringify(
          {
            kind: asset.kind,
            key: asset.key,
            title: asset.title,
            description: payload.description,
            revision: asset.revision,
            scope: asset.scope,
            contentHash: asset.contentHash,
            files: payload.files.map((f) => f.path),
            updatedAt: asset.updatedAt,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
      for (const file of payload.files) {
        const safeRel = assertSafeRelativePath(file.path);
        const target = join(filesDir, safeRel);
        await mkdir(join(target, '..'), { recursive: true, mode: 0o700 });
        await writeFile(target, file.content, 'utf8');
      }
    }
  }

  await writeFile(
    join(repoDir, 'manifest.json'),
    JSON.stringify(
      {
        version: 1,
        ownerId,
        assets: manifestEntries,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  return activeAssets.length;
}

const SENSITIVE_REMOTE_QUERY_PARAM =
  /^(?:token|access[_-]?token|private[_-]?token|auth|auth[_-]?token|api[_-]?key|apikey|key|secret|password|passwd|pwd|client[_-]?secret|sig|signature)$/i;

export function validateGitRemoteUrl(remoteUrl: string): void {
  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    throw new PierError('invalid_request', 'Git 远端地址不能为空。', 400);
  }
  if (trimmed.startsWith('-') || /[\r\n\0]/.test(trimmed)) {
    throw new PierError('invalid_request', '非法的 Git 远端地址。', 400);
  }
  if (detectKnownSecretPattern(trimmed)) {
    throw new PierError(
      'secret_rejected',
      'Git 远端地址包含疑似明文密钥或 Token，请使用本机 SSH Agent 或 Git Credential Helper。',
      400,
    );
  }
  // Reject SCP-style embedded password `user:pass@host:repo`
  if (/^[^/\s:@]+:[^/\s@]+@[^/\s]+:/i.test(trimmed)) {
    throw new PierError(
      'secret_rejected',
      'Git 远端地址禁止内嵌明文凭据，请使用本机 SSH Agent 或 Git Credential Helper。',
      400,
    );
  }
  // Parse standard URL remotes (http/https/ssh/git/...)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new PierError('invalid_request', 'Git 远端 URL 格式无效。', 400);
    }
    if (parsed.password) {
      throw new PierError(
        'secret_rejected',
        'Git 远端地址禁止内嵌明文密码或 Token，请使用本机 SSH Agent 或 Git Credential Helper。',
        400,
      );
    }
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'ssh:') {
      if (parsed.username) {
        throw new PierError(
          'secret_rejected',
          'Git 远端地址禁止内嵌用户名/Token 凭据，请使用本机 SSH Agent 或 Git Credential Helper。',
          400,
        );
      }
    } else if (
      parsed.username &&
      (detectKnownSecretPattern(parsed.username) ||
        isHighEntropySecret(parsed.username) ||
        parsed.username.length > 32)
    ) {
      throw new PierError(
        'secret_rejected',
        'SSH 远端地址用户名疑似包含凭据 Token，请改用标准 SSH 用户名与 SSH Agent。',
        400,
      );
    }
    for (const [param, value] of parsed.searchParams.entries()) {
      if (
        SENSITIVE_REMOTE_QUERY_PARAM.test(param) ||
        detectKnownSecretPattern(value) ||
        isHighEntropySecret(value)
      ) {
        throw new PierError(
          'secret_rejected',
          `Git 远端地址禁止在查询参数 (?${param}) 中携带明文凭据或 Token。`,
          400,
        );
      }
    }
    if (
      parsed.hash &&
      (/(?:token|secret|password|key)=/i.test(parsed.hash) ||
        Boolean(detectKnownSecretPattern(parsed.hash)))
    ) {
      throw new PierError('secret_rejected', 'Git 远端地址片段中禁止携带明文凭据或 Token。', 400);
    }
  }
}

export function sanitizeGitRemoteUrl(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const protocol = parsed.protocol.toLowerCase();
      if (parsed.password) parsed.password = '';
      if (protocol !== 'ssh:') {
        parsed.username = '';
      } else if (
        parsed.username &&
        (detectKnownSecretPattern(parsed.username) || isHighEntropySecret(parsed.username))
      ) {
        parsed.username = '';
      }
      for (const [param, value] of [...parsed.searchParams.entries()]) {
        if (
          SENSITIVE_REMOTE_QUERY_PARAM.test(param) ||
          detectKnownSecretPattern(value) ||
          isHighEntropySecret(value)
        ) {
          parsed.searchParams.set(param, '[REDACTED]');
        }
      }
      if (parsed.hash && /(?:token|secret|password|key)=/i.test(parsed.hash)) {
        parsed.hash = '';
      }
      return redactSecretsFromText(parsed.toString());
    } catch {
      return redactSecretsFromText(trimmed);
    }
  }
  return redactSecretsFromText(trimmed.replace(/^([^/\s:@]+):[^/\s@]+@/, '$1@'));
}

function sanitizeEmbeddedUrlForError(rawUrl: string): string {
  const trailingPunctMatch = /[.,;:)>"'\]]+$/.exec(rawUrl);
  const trailing = trailingPunctMatch ? trailingPunctMatch[0] : '';
  const core = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
  try {
    const parsed = new URL(core);
    const protocol = parsed.protocol.toLowerCase();
    let hadCreds = false;
    if (parsed.password) {
      hadCreds = true;
      parsed.password = '';
    }
    if (protocol !== 'ssh:') {
      if (parsed.username) {
        hadCreds = true;
        parsed.username = '';
      }
    } else if (
      parsed.username &&
      (detectKnownSecretPattern(parsed.username) || isHighEntropySecret(parsed.username))
    ) {
      hadCreds = true;
      parsed.username = '';
    }
    for (const [param, value] of [...parsed.searchParams.entries()]) {
      if (
        SENSITIVE_REMOTE_QUERY_PARAM.test(param) ||
        detectKnownSecretPattern(value) ||
        isHighEntropySecret(value)
      ) {
        parsed.searchParams.set(param, '[REDACTED]');
      }
    }
    if (parsed.hash && /(?:token|secret|password|key)=/i.test(parsed.hash)) {
      parsed.hash = '';
    }
    let formatted = parsed.toString();
    if (hadCreds) {
      formatted = formatted.replace(/^([a-z][a-z0-9+.-]*:\/\/)/i, '$1***@');
    }
    return redactSecretsFromText(formatted) + trailing;
  } catch {
    return redactSecretsFromText(core.replace(/:\/\/[^/\s@]+@/, '://***@')) + trailing;
  }
}

export function sanitizeGitErrorText(rawText: string): string {
  if (!rawText) return '';
  // Handle single-quoted URLs (e.g. git's `'https://example.org/it's.git?access-token=...'`)
  // before bare URLs so apostrophes inside paths never truncate query-param redaction.
  const withSanitizedQuotedUrls = rawText.replace(
    /'([a-z][a-z0-9+.-]*:\/\/[^\s"<>]+)'/gi,
    (_whole, inner: string) => `'${sanitizeEmbeddedUrlForError(inner)}'`,
  );
  const withSanitizedUrls = withSanitizedQuotedUrls.replace(
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s"<>]+/gi,
    (match) => sanitizeEmbeddedUrlForError(match),
  );
  const withSanitizedScp = withSanitizedUrls.replace(
    /\b([^/\s:@]+):[^/\s@]+@([^/\s:]+:[^\s"'<>]+)/g,
    '$1:***@$2',
  );
  const withSanitizedQueryParams = withSanitizedScp.replace(
    /([?&](?:access[_-]?token|api[_-]?key|private[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|token|secret)=)[^\s&"'<>]+/gi,
    '$1[REDACTED]',
  );
  return redactSecretsFromText(withSanitizedQueryParams);
}

export function sanitizeGitBackupConfig(config: GitBackupConfig): GitBackupConfig {
  return {
    ...config,
    remoteUrl: sanitizeGitRemoteUrl(config.remoteUrl),
    ...(config.lastError ? { lastError: sanitizeGitErrorText(config.lastError) } : {}),
  };
}

export async function runGitOneWayBackup(input: {
  stateDir: string;
  store: HubSyncStore;
  ownerId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<GitBackupRunResult> {
  const { stateDir, store, ownerId } = input;
  const env = input.env ?? process.env;
  const config = store.getGitBackupConfig(ownerId);

  if (!config.enabled || !config.remoteUrl) {
    return { status: 'noop', exportedAssets: 0 };
  }

  try {
    validateGitRemoteUrl(config.remoteUrl);
    const branch = config.branch || 'main';
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-')) {
      throw new PierError('invalid_request', `非法 Git 分支名：${branch}`, 400);
    }

    const repoDir = repoDirForOwner(stateDir, ownerId);
    await mkdir(repoDir, { recursive: true, mode: 0o700 });

    const entries = await readdir(repoDir).catch((): string[] => []);
    if (!entries.includes('.git')) {
      await runGit(repoDir, ['init'], env);
      await runGit(repoDir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], env);
      await runGit(repoDir, ['config', 'user.name', 'AI Pier Sync'], env);
      await runGit(repoDir, ['config', 'user.email', 'pier-sync@local.invalid'], env);
      await runGit(repoDir, ['remote', 'add', 'origin', config.remoteUrl], env);
    } else {
      await runGit(repoDir, ['remote', 'set-url', 'origin', config.remoteUrl], env).catch(
        async () => {
          await runGit(repoDir, ['remote', 'add', 'origin', config.remoteUrl], env);
        },
      );
      await runGit(repoDir, ['checkout', '-B', branch], env);
    }

    const assets = store.listAssets(ownerId, { includeDeleted: false });
    const exportedAssets = await writeCanonicalExportTree(repoDir, ownerId, assets);

    await runGit(repoDir, ['add', '-A'], env);
    const statusOut = await runGit(repoDir, ['status', '--porcelain'], env);
    let commit: string | undefined;

    if (statusOut.length > 0) {
      const maxRev = assets.reduce((acc, a) => Math.max(acc, a.revision), 0);
      await runGit(
        repoDir,
        ['commit', '-m', `pier-sync: backup ${exportedAssets} assets (max rev ${maxRev})`],
        env,
      );
      commit = await runGit(repoDir, ['rev-parse', 'HEAD'], env);
    } else {
      commit = await runGit(repoDir, ['rev-parse', 'HEAD'], env).catch(() => undefined);
    }

    if (commit) {
      // Strictly NO --force / -f push!
      await runGit(repoDir, ['push', 'origin', `HEAD:refs/heads/${branch}`], env);
      store.recordGitBackupRun(ownerId, { status: statusOut ? 'ok' : 'noop', commit });
      return { status: statusOut ? 'ok' : 'noop', commit, exportedAssets };
    }

    store.recordGitBackupRun(ownerId, { status: 'noop' });
    return { status: 'noop', exportedAssets };
  } catch (err) {
    const rawMsg =
      err instanceof Error
        ? [err.message, (err as { stderr?: string }).stderr ?? ''].filter(Boolean).join(' ')
        : String(err);
    const safeError = sanitizeGitErrorText(rawMsg).slice(0, 500);
    store.recordGitBackupRun(ownerId, { status: 'failed', error: safeError });
    return { status: 'failed', error: safeError, exportedAssets: 0 };
  }
}
