import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { ProviderProfile } from '../packages/core/src/providers.ts';
import { PierService } from '../packages/core/src/service.ts';
import { buildMissingCredentialsWarning } from '../apps/daemon/src/cli-providers.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const execFile = promisify(execFileCb);
const cliEntry = resolve(import.meta.dirname, '../apps/daemon/src/cli.ts');

test('buildMissingCredentialsWarning distinguishes missing credentials from keyless local and extension providers', () => {
  const nativeProfile: ProviderProfile = {
    id: 'native',
    label: '原生（默认）',
    mode: 'native',
    source: 'native',
    hasCredentials: true,
  };
  assert.equal(buildMissingCredentialsWarning(nativeProfile), undefined);

  const configuredCustom: ProviderProfile = {
    id: 'my-gw',
    label: 'My GW',
    mode: 'proxy',
    source: 'custom',
    wireApi: 'openai-responses',
    baseUrl: 'https://gateway.example.com/v1',
    hasCredentials: true,
  };
  assert.equal(buildMissingCredentialsWarning(configuredCustom), undefined);

  // Keyless local loopback custom proxies must NOT trigger false warnings
  for (const baseUrl of [
    'http://127.0.0.1:11434/v1',
    'http://localhost:4000/v1',
    'http://[::1]:8000/v1',
    'http://ollama.localhost:11434/v1',
  ]) {
    assert.equal(
      buildMissingCredentialsWarning({
        id: 'local-gw',
        label: 'Local GW',
        mode: 'proxy',
        source: 'custom',
        wireApi: 'openai-responses',
        baseUrl,
        hasCredentials: false,
      }),
      undefined,
      `Expected no warning for keyless loopback gateway ${baseUrl}`,
    );
  }

  // Unauthenticated extension (requiresCredentials omitted) must NOT trigger false warnings
  assert.equal(
    buildMissingCredentialsWarning({
      id: 'ext-keyless',
      label: 'Keyless Extension',
      mode: 'proxy',
      source: 'extension',
      extensionId: 'local-ext',
      wireApi: 'openai-responses',
      baseUrl: 'https://keyless.example.com/v1',
      hasCredentials: false,
    }),
    undefined,
  );

  // Extension declaring requiresCredentials=true with hasCredentials=false MUST warn
  const extWarn = buildMissingCredentialsWarning({
    id: 'ext-auth',
    label: 'Auth Extension',
    mode: 'proxy',
    source: 'extension',
    extensionId: 'auth-ext',
    wireApi: 'openai-responses',
    baseUrl: 'https://auth-ext.example.com/v1',
    hasCredentials: false,
    requiresCredentials: true,
  });
  assert.ok(extWarn);
  assert.match(extWarn, /ext-auth/);
  assert.match(extWarn, /尚未配置凭据/);

  // Custom proxy declaring apiKeyEnv whose env var is unset MUST warn even on loopback
  const envWarn = buildMissingCredentialsWarning({
    id: 'env-gw',
    label: 'Env GW',
    mode: 'proxy',
    source: 'custom',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:4000/v1',
    apiKeyEnv: 'UNSET_GATEWAY_KEY',
    hasCredentials: false,
  });
  assert.ok(envWarn);
  assert.match(envWarn, /UNSET_GATEWAY_KEY/);
  assert.match(envWarn, /pier provider add env-gw/);

  // Remote custom proxy without credentials MUST warn
  const remoteWarn = buildMissingCredentialsWarning({
    id: 'remote-gw',
    label: 'Remote GW',
    mode: 'proxy',
    source: 'custom',
    wireApi: 'anthropic-messages',
    baseUrl: 'https://api.example.com/v1',
    hasCredentials: false,
  });
  assert.ok(remoteWarn);
  assert.match(remoteWarn, /remote-gw/);
  assert.match(remoteWarn, /pier provider add remote-gw/);
});

test('CLI pier provider default warns gently on missing credentials while keeping --json stdout clean', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-default-warn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const providers = new ProviderStore(dir, {});
  providers.upsert({
    id: 'remote-no-key',
    label: 'Remote No-Key',
    wireApi: 'openai-responses',
    baseUrl: 'https://gateway.example.com/v1',
    defaultModel: 'model-a',
  });
  providers.upsert({
    id: 'remote-with-key',
    label: 'Remote With-Key',
    wireApi: 'openai-responses',
    baseUrl: 'https://gateway.example.com/v1',
    defaultModel: 'model-a',
    apiKey: 'sk-test-secret-1234',
  });
  providers.upsert({
    id: 'local-ollama',
    label: 'Local Ollama',
    wireApi: 'openai-responses',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen-local',
  });
  providers.registerExtension('demo-ext', {
    providers: [
      {
        id: 'ext-needs-key',
        label: 'Ext Needs Key',
        wireApi: 'anthropic-messages',
        baseUrl: 'https://ext-auth.example.com/v1',
        resolveCredentials: () => undefined,
      },
      {
        id: 'ext-keyless',
        label: 'Ext Keyless',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:9999/v1',
      },
    ],
  });

  const service = new PierService([], () => true);
  const journal = new SendJournal(dir);
  const app = buildServer({ service, journal, providers });
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await providers.close();
  });

  const port = String((app.server.address() as AddressInfo).port);
  const cliEnv = {
    ...process.env,
    PIER_PORT: port,
    PIER_STATE_DIR: dir,
  };

  // 1. Remote custom provider without credentials (human output)
  const humanMissing = await execFile(
    process.execPath,
    [cliEntry, 'provider', 'default', 'remote-no-key'],
    { env: cliEnv },
  );
  assert.match(humanMissing.stdout, /openai-responses: remote-no-key \(Remote No-Key\)/);
  assert.match(humanMissing.stderr, /尚未配置凭据/);
  assert.match(humanMissing.stderr, /remote-no-key/);
  assert.equal(providers.getDefaults()['openai-responses'], 'remote-no-key');

  // 2. Remote custom provider without credentials (--json must keep stdout strictly pure JSON)
  const jsonMissing = await execFile(
    process.execPath,
    [cliEntry, 'provider', 'default', 'remote-no-key', '--json'],
    { env: cliEnv },
  );
  assert.equal(jsonMissing.stderr, '');
  const parsedMissing = JSON.parse(jsonMissing.stdout) as {
    defaults: Record<string, string>;
    warnings?: string[];
  };
  assert.deepEqual(parsedMissing.defaults, { 'openai-responses': 'remote-no-key' });
  assert.equal(Array.isArray(parsedMissing.warnings), true);
  assert.equal(parsedMissing.warnings?.length, 1);
  assert.match(parsedMissing.warnings![0], /尚未配置凭据/);

  // 3. Extension requiring credentials without active key warns in both modes without blocking
  const jsonExtMissing = await execFile(
    process.execPath,
    [cliEntry, 'provider', 'default', 'ext-needs-key', '--json'],
    { env: cliEnv },
  );
  assert.equal(jsonExtMissing.stderr, '');
  const parsedExtMissing = JSON.parse(jsonExtMissing.stdout) as {
    defaults: Record<string, string>;
    warnings?: string[];
  };
  assert.equal(parsedExtMissing.defaults['anthropic-messages'], 'ext-needs-key');
  assert.equal(parsedExtMissing.warnings?.length, 1);
  assert.match(parsedExtMissing.warnings![0], /ext-needs-key/);

  // 4. Local keyless custom gateway must NOT warn
  const humanLocal = await execFile(
    process.execPath,
    [cliEntry, 'provider', 'default', 'local-ollama'],
    { env: cliEnv },
  );
  assert.match(humanLocal.stdout, /openai-responses: local-ollama/);
  assert.equal(humanLocal.stderr, '');

  const jsonLocal = await execFile(
    process.execPath,
    [cliEntry, 'provider', 'default', 'local-ollama', '--json'],
    { env: cliEnv },
  );
  assert.equal(jsonLocal.stderr, '');
  const parsedLocal = JSON.parse(jsonLocal.stdout) as {
    defaults: Record<string, string>;
    warnings?: string[];
  };
  assert.equal(parsedLocal.defaults['openai-responses'], 'local-ollama');
  assert.equal(parsedLocal.warnings, undefined);

  // 5. Keyless extension must NOT warn
  const jsonKeylessExt = await execFile(
    process.execPath,
    [cliEntry, 'provider', 'default', 'ext-keyless', '--json'],
    { env: cliEnv },
  );
  assert.equal(jsonKeylessExt.stderr, '');
  const parsedKeylessExt = JSON.parse(jsonKeylessExt.stdout) as {
    defaults: Record<string, string>;
    warnings?: string[];
  };
  assert.equal(parsedKeylessExt.defaults['anthropic-messages'], 'ext-keyless');
  assert.equal(parsedKeylessExt.warnings, undefined);

  // 6. Configured provider with valid credentials must NOT warn
  const jsonConfigured = await execFile(
    process.execPath,
    [cliEntry, 'provider', 'default', 'remote-with-key', '--json'],
    { env: cliEnv },
  );
  assert.equal(jsonConfigured.stderr, '');
  const parsedConfigured = JSON.parse(jsonConfigured.stdout) as {
    defaults: Record<string, string>;
    warnings?: string[];
  };
  assert.equal(parsedConfigured.defaults['openai-responses'], 'remote-with-key');
  assert.equal(parsedConfigured.warnings, undefined);
});
