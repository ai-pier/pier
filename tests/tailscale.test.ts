import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PierError } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  createTailscaleOriginSuggester,
  disableTailscaleServe,
  enableTailscaleServe,
  inspectTailscale,
  matchesLocalPort,
  parseTailscaleServeStatus,
  type TailscaleCommandRunner,
} from '../apps/daemon/src/tailscale.ts';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

async function freePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const { port } = addr;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test('parseTailscaleServeStatus handles standard and Services JSON schemas and local port matching', () => {
  const standard = parseTailscaleServeStatus(
    JSON.stringify({
      TCP: { '443': { HTTPS: true }, '80': { HTTP: true }, '8443': { HTTPS: true } },
      Web: {
        'mac-mini.tail123.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:4477' } },
        },
        'mac-mini.tail123.ts.net:80': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:4477' } },
        },
        'mac-mini.tail123.ts.net:8443': {
          Handlers: { '/': { Proxy: 'http://localhost:9000' } },
        },
      },
    }),
  );
  assert.equal(standard.length, 2);
  assert.deepEqual(standard[0], {
    origin: 'https://mac-mini.tail123.ts.net',
    hostname: 'mac-mini.tail123.ts.net',
    httpsPort: 443,
    target: 'http://127.0.0.1:4477',
    path: '/',
  });
  assert.deepEqual(standard[1], {
    origin: 'https://mac-mini.tail123.ts.net:8443',
    hostname: 'mac-mini.tail123.ts.net',
    httpsPort: 8443,
    target: 'http://localhost:9000',
    path: '/',
  });

  const servicesSchema = parseTailscaleServeStatus(
    JSON.stringify({
      Services: {
        'svc:pier': {
          TCP: { '8443': { HTTPS: true } },
          Web: {
            'pier.tail999.ts.net:8443': {
              Handlers: { '/': { Proxy: 'http://[::1]:4477/' } },
            },
          },
        },
      },
    }),
  );
  assert.equal(servicesSchema.length, 1);
  assert.equal(servicesSchema[0].origin, 'https://pier.tail999.ts.net:8443');
  assert.equal(matchesLocalPort(servicesSchema[0].target, 4477), true);
  assert.equal(matchesLocalPort('http://192.0.2.5:4477', 4477), false);
  assert.equal(matchesLocalPort('https://127.0.0.1:4477', 4477), false);
  assert.equal(matchesLocalPort('http://127.0.0.1:4478', 4477), false);
});

test('inspectTailscale, enableTailscaleServe, and disableTailscaleServe enforce preconditions and port safety', async () => {
  // 1. Missing binary (ENOENT)
  const enoentRunner: TailscaleCommandRunner = async () => {
    const err = new Error('spawn tailscale ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  };
  const missing = await inspectTailscale(4477, { runner: enoentRunner });
  assert.equal(missing.available, false);
  await assert.rejects(
    () => enableTailscaleServe(4477, { runner: enoentRunner }),
    (err: unknown) => err instanceof PierError && err.code === 'tailscale_unavailable',
  );

  // 2. HTTPS disabled in Tailnet
  const noHttpsRunner: TailscaleCommandRunner = async (args) => {
    if (args[0] === 'status') {
      return {
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { DNSName: 'devbox.tail1.ts.net.' },
          CertDomains: [],
        }),
        stderr: '',
      };
    }
    return { stdout: '{}', stderr: '' };
  };
  await assert.rejects(
    () => enableTailscaleServe(4477, { runner: noHttpsRunner }),
    (err: unknown) => err instanceof PierError && err.code === 'tailscale_https_disabled',
  );

  // 3. Port conflict protection, --force override, idempotency, and surgical disable
  let currentServe: Record<string, unknown> = {
    TCP: { '443': { HTTPS: true } },
    Web: {
      'devbox.tail1.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } },
      },
    },
  };
  const invocations: string[][] = [];
  const statefulRunner: TailscaleCommandRunner = async (args) => {
    invocations.push([...args]);
    if (args[0] === 'status') {
      return {
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { DNSName: 'devbox.tail1.ts.net.' },
          CertDomains: ['devbox.tail1.ts.net'],
        }),
        stderr: '',
      };
    }
    if (args[0] === 'serve' && args[1] === 'status') {
      return { stdout: JSON.stringify(currentServe), stderr: '' };
    }
    if (args[0] === 'serve' && args[1] === '--bg') {
      const port = args[2].split('=')[1];
      const target = args[3];
      currentServe = {
        TCP: { [port]: { HTTPS: true } },
        Web: {
          [`devbox.tail1.ts.net:${port}`]: {
            Handlers: { '/': { Proxy: target } },
          },
        },
      };
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'serve' && args[2] === 'off') {
      currentServe = {};
      return { stdout: '', stderr: '' };
    }
    throw new Error('Unexpected args: ' + args.join(' '));
  };

  // Port 443 already points to :3000 -> refuses without force
  await assert.rejects(
    () => enableTailscaleServe(4477, { runner: statefulRunner }),
    (err: unknown) => err instanceof PierError && err.code === 'tailscale_port_in_use',
  );

  // Using custom port 8443 succeeds without clobbering 443
  const enabled = await enableTailscaleServe(4477, { httpsPort: 8443, runner: statefulRunner });
  assert.equal(enabled.origin, 'https://devbox.tail1.ts.net:8443');
  assert.equal(enabled.alreadyExposed, false);
  assert.deepEqual(
    invocations.find((c) => c[1] === '--bg'),
    ['serve', '--bg', '--https=8443', 'http://127.0.0.1:4477'],
  );

  // Calling again is idempotent
  const again = await enableTailscaleServe(4477, { httpsPort: 8443, runner: statefulRunner });
  assert.equal(again.alreadyExposed, true);

  // Disabling targets only --https=8443 off
  const disabled = await disableTailscaleServe(4477, { runner: statefulRunner });
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.httpsPort, 8443);
  assert.deepEqual(
    invocations.find((c) => c[2] === 'off'),
    ['serve', '--https=8443', 'off'],
  );
});

test('GET /api/devices exposes suggestedOrigin when wired with createTailscaleOriginSuggester', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-tailscale-api-'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { mode: 0o700 });
  const journal = new SendJournal(stateDir);
  const store = new DevicesStore(stateDir, 'home-hub');
  const hub = new DeviceHub(store);
  const service = new PierService([], () => true);

  let calls = 0;
  const suggester = createTailscaleOriginSuggester(4477, {
    ttlMs: 60_000,
    runner: async (args) => {
      if (args[0] === 'status') {
        calls++;
        return {
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { DNSName: 'home-hub.tail77.ts.net.' },
            CertDomains: ['home-hub.tail77.ts.net'],
          }),
          stderr: '',
        };
      }
      return {
        stdout: JSON.stringify({
          TCP: { '443': { HTTPS: true } },
          Web: {
            'home-hub.tail77.ts.net:443': {
              Handlers: { '/': { Proxy: 'http://127.0.0.1:4477' } },
            },
          },
        }),
        stderr: '',
      };
    },
  });

  const app = buildServer({ service, journal, hub, suggestOrigin: suggester });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const client = new PierClient({ baseUrl: origin, token: journal.token });
  const first = await client.devices();
  const second = await client.devices();
  assert.equal(first.suggestedOrigin, 'https://home-hub.tail77.ts.net');
  assert.equal(second.suggestedOrigin, 'https://home-hub.tail77.ts.net');
  // TTL cache ensures rapid polling does not spawn tailscale repeatedly.
  assert.equal(calls, 1);
});

test(
  'CLI pier expose tailscale / status / off and auto-origin in pair-code, invite-device, status, and open --tailscale',
  { timeout: 45_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-tailscale-cli-'));
    const stateDir = join(root, 'state');
    const claudeHome = join(root, 'claude');
    const codexHome = join(root, 'codex');
    const fakeStateFile = join(root, 'ts-serve-state.json');
    const fakeTailscale = join(root, 'fake-tailscale.mjs');
    await Promise.all([
      mkdir(stateDir, { mode: 0o700 }),
      mkdir(claudeHome, { mode: 0o700 }),
      mkdir(codexHome, { mode: 0o700 }),
    ]);

    await writeFile(fakeStateFile, '{}');
    await writeFile(
      fakeTailscale,
      `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
const stateFile = ${JSON.stringify(fakeStateFile)};
const args = process.argv.slice(2);
if (args[0] === 'status' && args[1] === '--json') {
  console.log(JSON.stringify({
    BackendState: 'Running',
    Self: { DNSName: 'studio-mac.tail42.ts.net.' },
    CertDomains: ['studio-mac.tail42.ts.net'],
  }));
  process.exit(0);
}
if (args[0] === 'serve' && args[1] === 'status' && args[2] === '--json') {
  console.log(readFileSync(stateFile, 'utf8'));
  process.exit(0);
}
if (args[0] === 'serve' && args[1] === '--bg') {
  const port = args[2].split('=')[1];
  const target = args[3];
  writeFileSync(stateFile, JSON.stringify({
    TCP: { [port]: { HTTPS: true } },
    Web: { ['studio-mac.tail42.ts.net:' + port]: { Handlers: { '/': { Proxy: target } } } },
  }));
  process.exit(0);
}
if (args[0] === 'serve' && args[2] === 'off') {
  writeFileSync(stateFile, '{}');
  process.exit(0);
}
console.error('unexpected args:', args);
process.exit(1);
`,
    );
    await chmod(fakeTailscale, 0o755);

    const port = await freePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PIER_PORT: String(port),
      PIER_STATE_DIR: stateDir,
      PIER_PROJECTS: JSON.stringify([root]),
      PIER_CLAUDE_HOME: claudeHome,
      CODEX_HOME: codexHome,
      PIER_CODEX_ENDPOINT: 'unix://' + join(root, 'inactive-codex.sock'),
      PIER_LOG_LEVEL: 'warn',
      PIER_TAILSCALE_BIN: fakeTailscale,
    };
    delete env.PIER_PUBLIC_CERT;
    delete env.PIER_RUNTIME_CONFIG;

    t.after(async () => {
      try {
        await execFileAsync(process.execPath, [cliEntry, 'disconnect', '--stop'], { env });
      } catch {
        /* ignore */
      }
      await rm(root, { recursive: true, force: true });
    });

    // 1. pier expose tailscale starts background daemon, configures serve, and mints ready-to-run connectCommand.
    const { stdout: exposeOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'expose', 'tailscale'],
      { env },
    );
    const exposed = JSON.parse(exposeOut);
    assert.equal(exposed.origin, 'https://studio-mac.tail42.ts.net');
    assert.equal(exposed.httpsPort, 443);
    assert.equal(exposed.daemon.running, true);
    assert.ok(exposed.pairCode);
    assert.equal(
      exposed.connectCommand,
      `pier connect --hub https://studio-mac.tail42.ts.net --pair ${exposed.pairCode}`,
    );

    // 2. pier status surfaces tailscaleOrigin automatically.
    const { stdout: statusOut } = await execFileAsync(process.execPath, [cliEntry, 'status'], {
      env,
    });
    const status = JSON.parse(statusOut);
    assert.equal(status.running, true);
    assert.equal(status.tailscaleOrigin, 'https://studio-mac.tail42.ts.net');

    // 3. pier pair-code without --origin auto-fills Tailscale origin into connect command.
    const { stdout: pairOut } = await execFileAsync(process.execPath, [cliEntry, 'pair-code'], {
      env,
    });
    const pair = JSON.parse(pairOut);
    assert.equal(
      pair.command,
      `pier connect --hub https://studio-mac.tail42.ts.net --pair ${pair.code}`,
    );

    // 4. pier invite-device without --origin auto-fills Tailscale origin.
    const { stdout: inviteOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'invite-device'],
      { env },
    );
    const invite = JSON.parse(inviteOut);
    assert.ok(invite.link.includes(encodeURIComponent('https://studio-mac.tail42.ts.net')));

    // 5. pier open --tailscale --print outputs one-time login URL pointing at Tailscale HTTPS origin.
    const { stdout: openOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'open', '--tailscale', '--print'],
      { env },
    );
    assert.match(openOut.trim(), /^https:\/\/studio-mac\.tail42\.ts\.net\/\?open=1#invite=/);

    // 6. pier expose status & pier expose off cleanly inspect and tear down the rule.
    const { stdout: exposeStatusOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'expose', 'status'],
      { env },
    );
    assert.equal(JSON.parse(exposeStatusOut).exposure.origin, 'https://studio-mac.tail42.ts.net');

    const { stdout: offOut } = await execFileAsync(process.execPath, [cliEntry, 'expose', 'off'], {
      env,
    });
    assert.equal(JSON.parse(offOut).disabled, true);
    assert.equal((await readFile(fakeStateFile, 'utf8')).trim(), '{}');
  },
);
