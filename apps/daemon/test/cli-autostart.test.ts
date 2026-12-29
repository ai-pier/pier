import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const linux = { skip: process.platform !== 'linux' };
const cli = resolve('apps/daemon/src/cli.ts');

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'pier-autostart-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const unit = join(home, 'config/systemd/user/ai-pier.service');
  const env = {
    HOME: home,
    PATH: home + ':/usr/bin:/bin',
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_RUNTIME_DIR: home,
    PIER_STATE_DIR: join(home, 'state %u "test"'),
    PIER_PORT: '30123',
    PIER_PROJECTS: JSON.stringify([home]),
    PIER_ENROLL_TOKEN: 'do-not-save',
    LINGER: 'yes',
    FAIL: '',
  };
  await writeFile(join(home, 'loginctl'), '#!/bin/sh\necho "$LINGER"\n', { mode: 0o700 });
  await writeFile(
    join(home, 'systemctl'),
    `#!/bin/sh
set -eu
[ "$1" = --user ] || exit 11
echo "$@" >> "$HOME/calls"
[ "$FAIL" != "$2" ] || { echo "failed $2" >&2; exit 1; }
[ "$FAIL:$2" != "noop:enable" ] || exit 0
case "$2" in
  show)
    if [ -f "$XDG_CONFIG_HOME/systemd/user/ai-pier.service" ]; then
      echo LoadState=loaded
      echo "FragmentPath=$XDG_CONFIG_HOME/systemd/user/ai-pier.service"
      if [ -f "$HOME/enabled" ]; then echo UnitFileState=enabled; else echo UnitFileState=disabled; fi
    else
      echo LoadState=not-found
    fi ;;
  enable) [ "$3" = ai-pier.service ] && touch "$HOME/enabled" ;;
  disable) [ "$3" = ai-pier.service ] && rm -f "$HOME/enabled" ;;
  daemon-reload) ;;
  *) exit 12 ;;
esac
`,
    { mode: 0o700 },
  );
  const invoke = async (action: string) => {
    const { stdout } = await run(process.execPath, [cli, 'autostart', action, '--json'], {
      env,
      timeout: 15000,
    });
    return JSON.parse(stdout);
  };
  return { home, unit, env, invoke };
}

test(
  'autostart manages only the next user-manager start and preserves the workspace',
  linux,
  async (t) => {
    const { home, env, unit, invoke } = await setup(t);
    assert.equal((await invoke('status')).enabled, false);
    assert.equal(existsSync(dirname(unit)), false);
    const enabled = await invoke('enable');
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.startsAt, 'boot');
    assert.equal(enabled.path, unit);
    const text = await readFile(unit, 'utf8');
    assert.equal((await stat(unit)).mode & 0o777, 0o600);
    assert.ok(text.includes(`ExecStart="${process.execPath}" "${cli}" connect\n`));
    assert.match(text, /Type=oneshot\nRemainAfterExit=yes/);
    assert.match(text, /WantedBy=default.target/);
    assert.ok(
      text.includes(JSON.stringify('PIER_STATE_DIR=' + env.PIER_STATE_DIR.replace('%', '%%'))),
    );
    assert.ok(text.includes(JSON.stringify('PIER_PROJECTS=' + env.PIER_PROJECTS)));
    assert.match(text, /PIER_PORT=30123/);
    assert.doesNotMatch(text, /do-not-save|PIER_ENROLL_TOKEN|--restart/);
    await invoke('enable');
    assert.equal(await readFile(unit, 'utf8'), text);
    env.LINGER = 'no';
    const status = await invoke('status');
    assert.equal(status.startsAt, 'login');
    assert.match(status.hint, /loginctl enable-linger/);
    env.LINGER = '';
    assert.equal((await invoke('status')).startsAt, 'unknown');
    assert.equal((await invoke('disable')).enabled, false);
    assert.equal(existsSync(unit), false);
    assert.equal((await invoke('disable')).enabled, false);
    assert.doesNotMatch(
      await readFile(join(home, 'calls'), 'utf8'),
      /--now|--user (start|stop|restart)/,
    );
    assert.equal(existsSync(env.PIER_STATE_DIR), false);
  },
);

test('autostart protects unrelated files and symlinks', linux, async (t) => {
  const { home, unit, invoke } = await setup(t);
  await mkdir(dirname(unit), { recursive: true });
  await writeFile(unit, '[Unit]\nDescription=Personal service\n');
  await assert.rejects(invoke('enable'), /非 Pier/);
  await assert.rejects(invoke('disable'), /非 Pier/);
  assert.match(await readFile(unit, 'utf8'), /Personal service/);
  await rm(unit);
  await symlink(join(home, 'missing'), unit);
  await assert.rejects(invoke('enable'), /非 Pier/);
  await assert.rejects(invoke('disable'), /非 Pier/);
});

test(
  'failed systemd operations preserve the previous autostart configuration',
  linux,
  async (t) => {
    const { env, unit, invoke } = await setup(t);
    env.FAIL = 'show';
    await assert.rejects(invoke('enable'), /failed show/);
    assert.equal(existsSync(unit), false);
    env.FAIL = 'enable';
    await assert.rejects(invoke('enable'), /failed enable/);
    assert.equal(existsSync(unit), false);
    env.FAIL = 'noop';
    await assert.rejects(invoke('enable'), /systemd 未启用/);
    assert.equal(existsSync(unit), false);
    env.FAIL = '';
    await invoke('enable');
    const saved = await readFile(unit, 'utf8');
    env.PIER_PORT = '30124';
    env.FAIL = 'enable';
    await assert.rejects(invoke('enable'), /failed enable/);
    assert.equal(await readFile(unit, 'utf8'), saved);
    env.FAIL = 'disable';
    await assert.rejects(invoke('disable'), /failed disable/);
    assert.equal(await readFile(unit, 'utf8'), saved);
  },
);
