import { hostname as osHostname, userInfo } from 'node:os';

const GENERIC_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  '127.0.0.1',
  '::1',
  'devbox',
  'ubuntu',
  'debian',
  'linux',
  'container',
  'workspace',
  'root',
  'default',
  'node',
  'pod',
  'docker',
]);

function parsePort(rawPort) {
  if (typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())) {
    const num = Number(rawPort.trim());
    if (num >= 1 && num <= 65535) return num;
  }
  return 4477;
}

function parseSshServerIp(sshConnection) {
  if (typeof sshConnection !== 'string' || !sshConnection.trim()) return null;
  const parts = sshConnection.trim().split(/\s+/);
  const candidate = parts[2]?.trim();
  if (!candidate) return null;
  if (candidate === '127.0.0.1' || candidate === '::1') return null;
  return candidate;
}

function isGenericHostname(name) {
  if (!name) return true;
  const normalized = name.trim().toLowerCase();
  if (!normalized || /\s/.test(normalized)) return true;
  return GENERIC_HOSTNAMES.has(normalized);
}

function resolveUsername(env, getUserInfo) {
  const envUser = env.USER?.trim();
  if (envUser && !/\s/.test(envUser)) return envUser;
  try {
    const info = getUserInfo();
    if (info?.username?.trim() && !/\s/.test(info.username)) {
      return info.username.trim();
    }
  } catch {
    // Container environments without /etc/passwd entry may throw here.
  }
  const logname = env.LOGNAME?.trim();
  if (logname && !/\s/.test(logname)) return logname;
  return 'user';
}

export function detectSshContext(options = {}) {
  const env = options.env ?? process.env;
  const getHostname = options.getHostname ?? osHostname;
  const getUserInfo = options.getUserInfo ?? userInfo;

  const isSsh = Boolean(
    env.SSH_CONNECTION?.trim() || env.SSH_CLIENT?.trim() || env.SSH_TTY?.trim(),
  );
  const port = parsePort(env.PIER_PORT);
  const localUrl = `http://127.0.0.1:${port}`;

  if (!isSsh) {
    return {
      isSsh: false,
      user: null,
      host: null,
      serverIp: null,
      port,
      localUrl,
      sshForwardCommand: null,
      ideAutoForwardHint: null,
    };
  }

  const user = resolveUsername(env, getUserInfo);
  const rawHost = (() => {
    try {
      return (getHostname() ?? '').trim();
    } catch {
      return '';
    }
  })();
  const serverIp = parseSshServerIp(env.SSH_CONNECTION);
  const host = !isGenericHostname(rawHost) ? rawHost : serverIp || rawHost || '127.0.0.1';
  const sshForwardCommand = `ssh -N -L ${port}:127.0.0.1:${port} ${user}@${host}`;
  const serverIpHint =
    serverIp && serverIp !== host
      ? ` (if "${host}" does not resolve locally, replace it with ${serverIp})`
      : '';
  const ideAutoForwardHint = `If you are using VS Code, Cursor, or Antigravity Remote-SSH, port ${port} is usually forwarded automatically — open the one-time login URL directly.${serverIpHint}`;

  return {
    isSsh: true,
    user,
    host,
    serverIp,
    port,
    localUrl,
    sshForwardCommand,
    ideAutoForwardHint,
  };
}

export function detectSetupMode(parsed, env = process.env) {
  if (parsed.invitation || (parsed.hub && parsed.pair)) {
    return 'pair';
  }
  if (
    parsed.hub &&
    (parsed.token || env.PIER_ENROLL_TOKEN?.trim() || parsed.passthrough.includes('--auth-command'))
  ) {
    return 'enroll';
  }
  return 'standalone';
}

export function extractFirstHttpUrl(text) {
  if (typeof text !== 'string') return null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      return trimmed;
    }
  }
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : null;
}

export function buildNextSteps({ mode, ssh, hubOrigin, loginUrl, dryRun }) {
  const steps = [];
  if (mode === 'standalone') {
    if (ssh.isSsh) {
      steps.push(ssh.ideAutoForwardHint);
      steps.push(`Or run on your local machine: ${ssh.sshForwardCommand}`);
      if (loginUrl) {
        steps.push(`Then open the 10-minute one-time login URL in your local browser: ${loginUrl}`);
      } else if (dryRun) {
        steps.push(
          'After setup completes, open the printed 10-minute one-time login URL in your local browser.',
        );
      } else {
        steps.push(
          `Run \`pier open --print\` anytime for a fresh 10-minute login URL (${ssh.localUrl}).`,
        );
      }
      steps.push('Want phone/browser access without port forwarding? Run `pier expose tailscale`.');
    } else {
      if (loginUrl) {
        steps.push(`Open the 10-minute one-time login URL: ${loginUrl}`);
      } else if (dryRun) {
        steps.push(
          `Setup will start the background daemon at ${ssh.localUrl} and print a 10-minute login URL.`,
        );
      } else {
        steps.push(`Open ${ssh.localUrl} or run \`pier open --print\` for a one-time login URL.`);
      }
      steps.push('Pair another machine or phone with zero server: run `pier expose tailscale`.');
    }
  } else {
    if (hubOrigin) {
      steps.push(`Device paired with Hub ${hubOrigin}. Open your Hub console to view this device.`);
    } else {
      steps.push('Device paired with the Hub. Open your Hub console to view this device.');
    }
    steps.push('Check live connection status anytime with `pier status` or `pier doctor`.');
  }
  return steps;
}

export function formatHumanSummary(report) {
  const lines = [];
  const prefix = report.dryRun ? '[dry-run] ' : '';
  lines.push('');
  lines.push(`${prefix}AI Pier setup ${report.dryRun ? 'plan' : 'complete'} (v${report.version})`);
  lines.push(`  Mode:      ${report.mode}${report.isSsh ? ' (SSH headless detected)' : ''}`);
  lines.push(
    `  Runtimes:  ${
      report.dryRun
        ? report.runtimes.selected.length
          ? `${report.runtimes.selected.join(', ')} (${report.runtimes.source})`
          : 'skipped'
        : report.runtimes.registered.length
          ? report.runtimes.registered.join(', ')
          : report.runtimes.selected.length
            ? 'none registered (see warnings)'
            : 'skipped'
    }`,
  );
  lines.push(
    `  Plugins:   ${
      report.dryRun
        ? report.plugins.selected.length
          ? `${report.plugins.selected.join(', ')} (${report.plugins.source})`
          : `skipped (${report.plugins.source})`
        : report.plugins.installed.length
          ? report.plugins.installed.join(', ')
          : report.plugins.selected.length
            ? 'none installed (see warnings)'
            : `skipped (${report.plugins.source})`
    }`,
  );
  if (report.access.loginUrl) {
    lines.push(`  Login URL: ${report.access.loginUrl}`);
  } else {
    lines.push(`  Local URL: ${report.access.localUrl}`);
  }
  if (report.isSsh && report.access.sshForwardCommand) {
    lines.push('');
    lines.push('SSH remote devbox detected:');
    lines.push(`  • ${report.access.ideAutoForwardHint}`);
    lines.push(`  • Local terminal port forward: ${report.access.sshForwardCommand}`);
  }
  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const warning of report.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }
  if (report.nextSteps.length > 0) {
    lines.push('');
    lines.push('Next steps:');
    for (const step of report.nextSteps) {
      lines.push(`  - ${step}`);
    }
  }
  return lines.join('\n');
}
