import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { PierService, type Binding } from '@ai-pier/core/service';
import type { Adapter } from '@ai-pier/core';
import {
  buildDaemonLaunchEnv,
  canonicalConfigDir,
  manifestProfileDirs,
  sanitizeDaemonEnv,
} from '../src/daemon-env.ts';

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pier-daemon-env-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin',
    HOME: '/home/tester',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-cli',
    CLAUDE_CODE_SESSION_ID: 'parent-session-id',
    CLAUDE_CONFIG_DIR: '/home/tester/agent-profile',
    ...overrides,
  };
}

/** A plain interactive terminal with no parent agent session markers. */
function plainEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin',
    HOME: '/home/tester',
    ...overrides,
  };
}

test('sanitizeDaemonEnv removes parent markers and their injected config but keeps normal env', () => {
  const env = sanitizeDaemonEnv(baseEnv(), { scanAmbientHomes: false });
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/tester');
  // The marker-bearing CLAUDE_CONFIG_DIR is parent-session context, not a
  // deliberate daemon setting, so it is removed alongside the markers.
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
});

test('a lone session marker still drops CLAUDE_CONFIG_DIR with no manifest profile or ambient home', () => {
  // Mirrors a third-party Claude-compatible extension whose binding reuses the
  // claude identity namespace but writes neither options.profile nor any
  // *_HOME variable. It only injects the session id, entrypoint and its own
  // config dir into the child shell.
  const parentProfile = tempDir();
  const env = sanitizeDaemonEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/tester',
      CLAUDE_CODE_SESSION_ID: 'parent-session-uuid',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CONFIG_DIR: parentProfile,
    },
    { claimedDirs: [], scanAmbientHomes: true },
  );
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
});

test('a CLAUDECODE marker alone is enough to treat CLAUDE_CONFIG_DIR as parent context', () => {
  const parentProfile = tempDir();
  const env = sanitizeDaemonEnv({
    PATH: '/usr/bin',
    CLAUDECODE: '1',
    CLAUDE_CONFIG_DIR: parentProfile,
  });
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
});

test('an empty marker value does not by itself classify the shell as a parent session', () => {
  const independent = tempDir();
  const env = sanitizeDaemonEnv(
    plainEnv({ CLAUDE_CODE_SESSION_ID: '', CLAUDE_CONFIG_DIR: independent }),
  );
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, independent);
});

test('CLAUDE_CONFIG_DIR colliding with a manifest runtime profile is removed', () => {
  const partnerHome = tempDir();
  const env = sanitizeDaemonEnv(baseEnv({ CLAUDE_CONFIG_DIR: partnerHome }), {
    claimedDirs: [partnerHome],
  });
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
});

test('CLAUDE_CONFIG_DIR colliding with a co-located ambient runtime home is removed', () => {
  const partnerHome = tempDir();
  const env = sanitizeDaemonEnv(
    baseEnv({
      CLAUDE_CONFIG_DIR: partnerHome,
      PARTNER_CONFIG_DIR: partnerHome,
    }),
  );
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
  // The other runtime's own selector is untouched.
  assert.equal(env.PARTNER_CONFIG_DIR, partnerHome);
});

test('an independent deliberate CLAUDE_CONFIG_DIR in a plain terminal is preserved', () => {
  const independent = tempDir();
  const env = sanitizeDaemonEnv(plainEnv({ CLAUDE_CONFIG_DIR: independent }));
  assert.equal(env.CLAUDE_CONFIG_DIR, independent);
});

test('same-family and generic XDG roots are not treated as another runtime home', () => {
  const shared = tempDir();
  const env = sanitizeDaemonEnv(
    plainEnv({
      CLAUDE_CONFIG_DIR: shared,
      PIER_CLAUDE_HOME: shared,
      XDG_CONFIG_HOME: shared,
    }),
  );
  assert.equal(env.CLAUDE_CONFIG_DIR, shared);
});

test('canonicalConfigDir matches adapter sourcePath semantics (realpath for existing)', () => {
  const root = tempDir();
  const real = join(root, 'profile');
  mkdirSync(real, { recursive: true });
  const link = join(root, 'profile-link');
  symlinkSync(real, link);
  assert.equal(canonicalConfigDir(link), canonicalConfigDir(real));
  assert.equal(canonicalConfigDir(join(real, '..', 'profile')), canonicalConfigDir(real));
  const missing = join(root, 'does-not-exist');
  assert.equal(canonicalConfigDir(missing), missing);
  assert.equal(canonicalConfigDir('   '), undefined);
});

test('manifestProfileDirs reads only string options.profile entries', () => {
  const dir = tempDir();
  const dirs = manifestProfileDirs([
    { options: { profile: dir } },
    { options: { profile: 42 } },
    { options: {} },
    null,
  ]);
  assert.deepEqual(dirs, [canonicalConfigDir(dir)]);
});

test('buildDaemonLaunchEnv removes the colliding value using the state runtimes.json', () => {
  const state = tempDir();
  const partnerHome = tempDir();
  writeFileSync(
    join(state, 'runtimes.json'),
    JSON.stringify([
      { module: '/abs/runtime-partner/index.js', options: { profile: partnerHome } },
    ]),
  );
  const env = buildDaemonLaunchEnv(baseEnv({ CLAUDE_CONFIG_DIR: partnerHome }), state);
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
});

test('buildDaemonLaunchEnv keeps an independent config in a plain terminal when runtimes.json is absent', () => {
  const state = tempDir();
  const independent = tempDir();
  const env = buildDaemonLaunchEnv(plainEnv({ CLAUDE_CONFIG_DIR: independent }), state);
  assert.equal(env.CLAUDE_CONFIG_DIR, independent);
});

test('buildDaemonLaunchEnv strips parent-injected config even with no manifest profile', () => {
  const state = tempDir();
  // Empty/absent manifest: the third-party extension registers no profile and
  // the parent shell exports no other runtime home selector.
  writeFileSync(join(state, 'runtimes.json'), JSON.stringify([]));
  const parentProfile = tempDir();
  const env = buildDaemonLaunchEnv(
    {
      PATH: '/usr/bin',
      CLAUDE_CODE_SESSION_ID: 'parent-session-uuid',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CONFIG_DIR: parentProfile,
    },
    state,
  );
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
});

test('buildDaemonLaunchEnv honours PIER_RUNTIME_CONFIG pointing elsewhere', () => {
  const state = tempDir();
  const configDir = tempDir();
  const partnerHome = tempDir();
  const configFile = join(configDir, 'custom-runtimes.json');
  writeFileSync(
    configFile,
    JSON.stringify([{ module: '/abs/x.js', options: { profile: partnerHome } }]),
  );
  const env = buildDaemonLaunchEnv(
    baseEnv({ CLAUDE_CONFIG_DIR: partnerHome, PIER_RUNTIME_CONFIG: configFile }),
    state,
  );
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
});

test('buildDaemonLaunchEnv tolerates a corrupt runtimes.json so interrupted-upgrade recovery can spawn', () => {
  const state = tempDir();
  const parentProfile = tempDir();
  writeFileSync(join(state, 'runtimes.json'), 'broken');
  const env = buildDaemonLaunchEnv(baseEnv({ CLAUDE_CONFIG_DIR: parentProfile }), state);
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
});

function stubBinding(
  source: string,
  agent: Binding['adapter']['agent'],
  identityNamespace?: Binding['identityNamespace'],
): Binding {
  return { source, identityNamespace, adapter: { agent } as unknown as Adapter };
}

test('sanitised launch env separates the colliding claude and relay sources', () => {
  const shared = canonicalConfigDir(tempDir())!;
  const claudeDefault = join('/home/tester', '.claude');

  // The relay-family runtime reuses the same identity namespace while exposing
  // its own agent, exactly like a co-located relay binding. Unsanitised parent
  // environment makes both runtimes claim the same directory.
  assert.throws(
    () =>
      new PierService(
        [stubBinding(shared, 'claude', 'claude'), stubBinding(shared, 'relay', 'claude')],
        () => true,
      ),
    /duplicate source/,
  );

  // The launch-boundary sanitizer removes the colliding selector; the built-in
  // Claude runtime then falls back to its own default profile directory, so the
  // two sources are distinct and the daemon can construct the service.
  const launchEnv = sanitizeDaemonEnv(baseEnv({ CLAUDE_CONFIG_DIR: shared }), {
    claimedDirs: [shared],
  });
  assert.equal(launchEnv.CLAUDE_CONFIG_DIR, undefined);
  assert.doesNotThrow(() => {
    new PierService(
      [
        stubBinding(launchEnv.PIER_CLAUDE_HOME ?? claudeDefault, 'claude', 'claude'),
        stubBinding(shared, 'relay', 'claude'),
      ],
      () => true,
    );
  });
});
