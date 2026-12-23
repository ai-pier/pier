import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { PierError, type Adapter } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const execFile = promisify(execFileCb);
const cliEntry = resolve(import.meta.dirname, '../apps/daemon/src/cli.ts');

function missingCliAdapter(
  agent: string,
  behavior: 'wrapped-502' | 'direct-503' | 'enoent' | 'real-502',
): Adapter {
  const missingMsg =
    agent === 'claude'
      ? '未检测到本机 Claude Code CLI，安装后即可使用（或检查 PATH）。'
      : '未检测到本机 Codex CLI，安装后即可使用（或检查 PATH）。';
  return {
    agent,
    async list(reportIssue) {
      if (behavior !== 'real-502') {
        reportIssue?.(new PierError('cli_not_installed', missingMsg, 503, 'warning'));
      }
      return [];
    },
    async lookup() {
      throw new PierError('session_not_found', 'missing', 404);
    },
    async read() {
      throw new PierError('session_not_found', 'missing', 404);
    },
    async permissionModes() {
      if (behavior === 'wrapped-502' || behavior === 'real-502') {
        throw new PierError('permissions_unavailable', '无法读取原生客户端的权限模式。', 502);
      }
      if (behavior === 'enoent') {
        const err = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
        throw err;
      }
      throw new PierError('cli_not_installed', missingMsg, 503, 'warning');
    },
    async create() {
      if (behavior === 'enoent') {
        throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
      }
      throw new PierError('cli_not_installed', missingMsg, 503, 'warning');
    },
    async send(id) {
      return { nativeId: id };
    },
  };
}

test('pier create --permission-mode surfaces 503 cli_not_installed with install hint instead of 502 permissions_unavailable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-create-cli-missing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const service = new PierService(
    [
      {
        adapter: missingCliAdapter('claude', 'wrapped-502'),
        source: 'claude-src',
        label: 'Claude Code',
      },
      { adapter: missingCliAdapter('codex', 'enoent'), source: 'codex-src', label: 'Codex' },
      {
        adapter: missingCliAdapter('real-broken', 'real-502'),
        source: 'broken-src',
        label: 'Broken',
      },
    ],
    () => true,
  );
  const journal = new SendJournal(dir);
  const app = buildServer({ service, journal });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const port = String((app.server.address() as AddressInfo).port);
  const cliEnv = { ...process.env, PIER_PORT: port, PIER_STATE_DIR: dir };
  const client = new PierClient({ baseUrl, token: journal.token });

  // 1. Claude adapter wraps ENOENT inside permissionModes() as 502 permissions_unavailable:
  //    `pier create --agent claude --permission-mode bypassPermissions` MUST surface 503 cli_not_installed + install hint.
  await assert.rejects(
    execFile(
      process.execPath,
      [
        cliEntry,
        'create',
        '--agent',
        'claude',
        '--cwd',
        dir,
        '--permission-mode',
        'bypassPermissions',
        '--text',
        'hello',
        '--json',
      ],
      { env: cliEnv },
    ),
    (err: unknown) => {
      const procErr = err as { code?: number; stdout?: string; stderr?: string };
      assert.equal(procErr.code, 1);
      assert.equal(procErr.stdout, '');
      const jsonLine = (procErr.stderr ?? '')
        .trim()
        .split('\n')
        .find((line) => line.startsWith('{'));
      assert.ok(jsonLine, 'expected structured JSON error on stderr');
      const payload = JSON.parse(jsonLine) as { code: string; status: number; message: string };
      assert.equal(payload.code, 'cli_not_installed');
      assert.equal(payload.status, 503);
      assert.match(payload.message, /npm i -g @anthropic-ai\/claude-code/);
      return true;
    },
  );

  // Direct permission-modes endpoint also resolves the masked 502 into 503 cli_not_installed.
  await assert.rejects(client.permissionModes('claude'), (err: unknown) => {
    assert.ok(err instanceof PierClientError);
    assert.equal(err.status, 503);
    assert.equal(err.code, 'cli_not_installed');
    assert.match(err.message, /npm i -g @anthropic-ai\/claude-code/);
    return true;
  });

  // 2. Codex ENOENT during permissionModes() or create() surfaces 503 cli_not_installed + codex install command.
  await assert.rejects(
    client.create('codex', dir, 'hello', randomUUID(), {
      settings: { permissionMode: 'full-access' },
    }),
    (err: unknown) => {
      assert.ok(err instanceof PierClientError);
      assert.equal(err.status, 503);
      assert.equal(err.code, 'cli_not_installed');
      assert.match(err.message, /npm i -g @openai\/codex/);
      return true;
    },
  );

  // Without --permission-mode, create() also enriches the message with the install command.
  await assert.rejects(client.create('codex', dir, 'hello', randomUUID()), (err: unknown) => {
    assert.ok(err instanceof PierClientError);
    assert.equal(err.status, 503);
    assert.equal(err.code, 'cli_not_installed');
    assert.match(err.message, /npm i -g @openai\/codex/);
    return true;
  });

  // 3. A genuine 502 permissions_unavailable (when CLI is NOT missing) must NOT be misclassified.
  await assert.rejects(
    client.create('real-broken', dir, 'hello', randomUUID(), {
      settings: { permissionMode: 'auto' },
    }),
    (err: unknown) => {
      assert.ok(err instanceof PierClientError);
      assert.equal(err.status, 502);
      assert.equal(err.code, 'permissions_unavailable');
      return true;
    },
  );
});
