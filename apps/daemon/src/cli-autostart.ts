import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CliContext, DaemonCliConfig } from './cli-program.ts';

const run = promisify(execFile);
const unit = 'ai-pier.service';
const marker = '# Managed by pier autostart\n';
const options = { timeout: 15_000, encoding: 'utf8' } as const;

function systemctl(...args: string[]) {
  return run('systemctl', ['--user', ...args], options);
}

async function lingerEnabled() {
  try {
    const { stdout } = await run(
      'loginctl',
      ['show-user', String(process.getuid!()), '--property=Linger', '--value'],
      options,
    );
    return stdout.trim() === 'yes' ? true : stdout.trim() === 'no' ? false : null;
  } catch {
    return null;
  }
}

function quote(value: string) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error('systemd 配置值不能包含控制字符');
  return JSON.stringify(value.replaceAll('%', '%%'));
}

// Only ExecStart performs dollar expansion. Both settings expand systemd specifiers.
function argument(value: string) {
  return quote(value).replaceAll('$', () => '$$');
}

function serviceFile(config: DaemonCliConfig, entry: string) {
  const env = {
    PATH: `${dirname(process.execPath)}:${homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    PIER_STATE_DIR: config.state,
    PIER_PORT: config.port,
    PIER_HOST: config.host,
    ...(config.roots && { PIER_PROJECTS: JSON.stringify(config.roots) }),
  };
  // Keep the detached daemon and broker alive after connect exits. Pier owns restarts.
  return `${marker}[Unit]
Description=Start AI Pier

[Service]
Type=oneshot
RemainAfterExit=yes
${Object.entries(env)
  .map(([key, value]) => 'Environment=' + quote(key + '=' + value))
  .join('\n')}
ExecStart=${argument(process.execPath)} ${argument(resolve(entry))} connect
StandardOutput=null

[Install]
WantedBy=default.target
`;
}

function writeUnit(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID();
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

async function inspect(path: string) {
  const { stdout } = await systemctl(
    'show',
    unit,
    '--property=LoadState,FragmentPath,UnitFileState',
  );
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const text = stat?.isFile() ? readFileSync(path, 'utf8') : undefined;
  const fragment = /^FragmentPath=(.+)$/m.exec(stdout)?.[1];
  if (
    (stat && !text?.startsWith(marker)) ||
    (fragment && (!stat || realpathSync(fragment) !== realpathSync(path))) ||
    /^LoadState=masked$/m.test(stdout)
  ) {
    throw new Error(`同名服务非 Pier 自启命令管理，已保留原配置：${fragment || path}`);
  }
  return { enabled: /^UnitFileState=enabled$/m.test(stdout), text };
}

async function autostart(action: string, config: DaemonCliConfig, entry: string) {
  if (process.platform !== 'linux') throw new Error('当前仅支持 Linux 用户级 systemd 自启');
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  if (!isAbsolute(base)) throw new Error('XDG_CONFIG_HOME 必须使用绝对路径');
  const path = join(base, 'systemd/user', unit);
  const previous = await inspect(path);
  let { enabled } = previous;
  if (action === 'enable') {
    const text = serviceFile(config, entry);
    if (!enabled || text !== previous.text) {
      if (text !== previous.text) writeUnit(path, text);
      try {
        await systemctl('enable', unit);
        enabled = (await inspect(path)).enabled;
        if (!enabled)
          throw new Error(`systemd 未启用 ${unit}，请检查用户服务目录 ${dirname(path)}`);
      } catch (error) {
        if (previous.text === undefined) rmSync(path, { force: true });
        else if (previous.text !== text) writeUnit(path, previous.text);
        throw error;
      }
    }
  } else if (action === 'disable' && previous.text) {
    await systemctl('disable', unit, '--no-reload');
    rmSync(path);
    await systemctl('daemon-reload');
    enabled = (await inspect(path)).enabled;
  }
  const linger = await lingerEnabled();
  return {
    unit,
    path,
    enabled,
    linger,
    startsAt: !enabled ? 'disabled' : linger === null ? 'unknown' : linger ? 'boot' : 'login',
    ...(enabled &&
      linger === false && {
        hint: '当前在登录后启动。如需未登录时开机启动，可运行 loginctl enable-linger。',
      }),
  };
}

export function registerAutostartCommands(cli: CliContext, entry = process.argv[1]) {
  const cmd = cli.program.command('autostart').description('管理本机 Linux 用户级 systemd 自启');
  for (const [action, description] of Object.entries({
    enable: '启用自启，下次用户服务启动时执行 pier connect',
    status: '查看自启状态，确认在开机时还是登录后启动',
    disable: '移除自启配置，保留当前运行的 Pier',
  })) {
    cmd
      .command(action)
      .description(description)
      .action(async () => {
        cli.output(await autostart(action, cli.config, entry));
      });
  }
}
