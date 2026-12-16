import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { basename } from 'node:path';
import { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { TerminalBackend, TerminalShellInfo, TerminalSignal } from './model.ts';

export interface SpawnPtyOptions {
  cwd: string;
  cols: number;
  rows: number;
  shell?: string;
  backend?: 'auto' | TerminalBackend;
  env?: NodeJS.ProcessEnv;
}

export interface PtyProcess {
  readonly backend: TerminalBackend;
  readonly shell: string;
  readonly pid?: number;
  readonly cols: number;
  readonly rows: number;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  signal(sig: TerminalSignal): void;
  pause?(): void;
  resume?(): void;
  close(): Promise<{ exitCode: number | null; signal: string | null }>;
  onData(listener: (chunk: string) => void): () => void;
  onRawData(listener: (chunk: Buffer) => void): () => void;
  onExit(listener: (info: { exitCode: number | null; signal: string | null }) => void): () => void;
}

const PYTHON_PTY_BRIDGE = String.raw`
import errno, fcntl, os, pty, select, signal, struct, sys, termios, time

shell = sys.argv[1]
cols = max(20, min(400, int(sys.argv[2])))
rows = max(5, min(200, int(sys.argv[3])))
initial_ppid = os.getppid()

master_fd, slave_fd = pty.openpty()
try:
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
except OSError:
    pass

pid = os.fork()
if pid == 0:
    os.close(master_fd)
    try:
        os.close(3)
    except OSError:
        pass
    os.setsid()
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    except OSError:
        pass
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    # Restore default signal handlers in the interactive shell child.
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT, signal.SIGPIPE):
        try:
            signal.signal(sig, signal.SIG_DFL)
        except OSError:
            pass
    try:
        os.execv(shell, [shell])
    except OSError:
        os.execvp(shell, [shell])
    os._exit(127)

os.close(slave_fd)

stopping = False
reaped_status = None

def kill_group(sig):
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass

def reap_nowait():
    global reaped_status
    if reaped_status is not None:
        return True
    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            reaped_status = status
            return True
    except ChildProcessError:
        reaped_status = 0
        return True
    return False

def collect_session_pids():
    found = set()
    # Fast path on Linux: scan /proc for all processes in the PTY child's session or process tree.
    if os.path.isdir('/proc'):
        children_by_ppid = {}
        for entry in os.listdir('/proc'):
            if not entry.isdigit():
                continue
            p = int(entry)
            try:
                with open(f'/proc/{p}/stat', 'r', encoding='utf-8', errors='ignore') as fh:
                    raw = fh.read()
                rparen = raw.rfind(')')
                if rparen < 0:
                    continue
                fields = raw[rparen + 2:].split()
                if len(fields) < 4:
                    continue
                ppid = int(fields[1])
                sid = int(fields[3])
                children_by_ppid.setdefault(ppid, []).append(p)
                if sid == pid:
                    found.add(p)
            except OSError:
                continue
        stack = [pid]
        while stack:
            cur = stack.pop()
            for child_p in children_by_ppid.get(cur, ()):
                if child_p not in found:
                    found.add(child_p)
                    stack.append(child_p)
        found.discard(os.getpid())
        return found
    # Portable fallback (macOS/BSD): walk descendant PIDs via ps.
    try:
        import subprocess
        out = subprocess.check_output(['ps', '-eo', 'pid=,ppid='], text=True, timeout=0.8)
        children_by_ppid = {}
        for line in out.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                children_by_ppid.setdefault(int(parts[1]), []).append(int(parts[0]))
        stack = [pid]
        while stack:
            cur = stack.pop()
            for child_p in children_by_ppid.get(cur, ()):
                if child_p not in found:
                    found.add(child_p)
                    stack.append(child_p)
    except Exception:
        pass
    found.discard(os.getpid())
    return found

def signal_all_session_targets(sig, extra_pids):
    try:
        fg = os.tcgetpgrp(master_fd)
        if fg > 0 and fg != os.getpgrp():
            os.killpg(fg, sig)
    except OSError:
        pass
    kill_group(sig)
    for p in extra_pids:
        try:
            os.kill(p, sig)
        except OSError:
            pass

def terminate_child():
    global stopping, reaped_status
    stopping = True
    targets = collect_session_pids()
    if not reap_nowait() or targets:
        signal_all_session_targets(signal.SIGHUP, targets)
        signal_all_session_targets(signal.SIGTERM, targets)
        deadline = time.monotonic() + 0.25
        while time.monotonic() < deadline:
            shell_done = reap_nowait()
            targets = collect_session_pids()
            if shell_done and not targets:
                return
            time.sleep(0.015)
        targets = collect_session_pids()
        signal_all_session_targets(signal.SIGKILL, targets)
        try:
            if reaped_status is None:
                _, status = os.waitpid(pid, 0)
                reaped_status = status
        except ChildProcessError:
            if reaped_status is None:
                reaped_status = 0

def on_term(_signum, _frame):
    global stopping
    stopping = True

signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGINT, on_term)
signal.signal(signal.SIGHUP, on_term)
signal.signal(signal.SIGPIPE, signal.SIG_IGN)

def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            n = os.write(fd, view)
            if n <= 0:
                break
            view = view[n:]
        except InterruptedError:
            continue
        except OSError:
            break

ctrl_fd = 3
ctrl_buf = b''
stdin_open = True
ctrl_open = True

def handle_ctrl_line(line):
    global stopping
    parts = line.strip().split()
    if not parts:
        return
    cmd = parts[0]
    if cmd == 'R' and len(parts) == 3:
        try:
            c = max(20, min(400, int(parts[1])))
            r = max(5, min(200, int(parts[2])))
            fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
            kill_group(signal.SIGWINCH)
        except (ValueError, OSError):
            pass
    elif cmd == 'S' and len(parts) == 2:
        sig_map = {'INT': signal.SIGINT, 'TERM': signal.SIGTERM, 'KILL': signal.SIGKILL}
        sig = sig_map.get(parts[1])
        if sig is not None:
            if sig == signal.SIGINT:
                try:
                    fg = os.tcgetpgrp(master_fd)
                    os.killpg(fg, sig)
                except OSError:
                    kill_group(sig)
            else:
                kill_group(sig)
    elif cmd == 'Q':
        stopping = True

try:
    while not stopping:
        if os.getppid() != initial_ppid:
            stopping = True
            break
        watch = [master_fd]
        if stdin_open:
            watch.append(0)
        if ctrl_open:
            watch.append(ctrl_fd)
        try:
            readable, _, _ = select.select(watch, [], [], 0.1)
        except InterruptedError:
            continue
        except OSError:
            break

        if master_fd in readable:
            try:
                chunk = os.read(master_fd, 8192)
                if not chunk:
                    break
                write_all(1, chunk)
            except OSError as exc:
                if exc.errno in (errno.EIO, errno.EBADF):
                    break
                if exc.errno not in (errno.EAGAIN, errno.EINTR):
                    break

        if 0 in readable:
            try:
                data = os.read(0, 4096)
                if not data:
                    stdin_open = False
                    stopping = True
                    break
                write_all(master_fd, data)
            except OSError:
                stdin_open = False
                stopping = True
                break

        if ctrl_fd in readable:
            try:
                cdata = os.read(ctrl_fd, 1024)
                if not cdata:
                    ctrl_open = False
                    stopping = True
                    break
                else:
                    ctrl_buf += cdata
                    while b'\n' in ctrl_buf:
                        line, ctrl_buf = ctrl_buf.split(b'\n', 1)
                        handle_ctrl_line(line.decode('utf-8', 'ignore'))
            except OSError:
                ctrl_open = False
                stopping = True
                break

        if reap_nowait():
            # Drain any buffered bytes left in master_fd before exiting.
            while True:
                try:
                    r2, _, _ = select.select([master_fd], [], [], 0.02)
                except OSError:
                    break
                if not r2:
                    break
                try:
                    chunk = os.read(master_fd, 8192)
                    if not chunk:
                        break
                    write_all(1, chunk)
                except OSError:
                    break
            break
finally:
    terminate_child()
    try:
        os.close(master_fd)
    except OSError:
        pass

status = reaped_status if reaped_status is not None else 0
if os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(0)
`;

interface EnvironmentProbe {
  python3: boolean;
  scriptFlavor: 'none' | 'bsd' | 'linux';
}

let cachedProbe: EnvironmentProbe | undefined;

function probePtyBackends(): EnvironmentProbe {
  if (cachedProbe) return cachedProbe;
  if (process.platform === 'win32') {
    cachedProbe = { python3: false, scriptFlavor: 'none' };
    return cachedProbe;
  }
  let python3 = false;
  try {
    const check = spawnSync(
      'python3',
      ['-c', 'import pty, fcntl, termios, select, struct, os, signal'],
      { stdio: 'ignore', timeout: 3000 },
    );
    python3 = !check.error && check.status === 0;
  } catch {
    python3 = false;
  }
  let scriptFlavor: 'none' | 'bsd' | 'linux' = 'none';
  if (!python3) {
    try {
      const check = spawnSync('which', ['script'], { stdio: 'ignore', timeout: 2000 });
      if (!check.error && check.status === 0) {
        scriptFlavor = process.platform === 'darwin' ? 'bsd' : 'linux';
      }
    } catch {
      scriptFlavor = 'none';
    }
  }
  cachedProbe = { python3, scriptFlavor };
  return cachedProbe;
}

export function detectTerminalBackend(
  preferred: 'auto' | TerminalBackend = 'auto',
): TerminalBackend {
  if (preferred !== 'auto') return preferred;
  const probe = probePtyBackends();
  if (probe.python3) return 'python-pty';
  if (probe.scriptFlavor !== 'none') return 'script-pty';
  return 'pipe';
}

export function isExecutableShell(file: string): boolean {
  if (!file || file.includes('\0')) return false;
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveShell(configured?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (configured?.trim()) return configured.trim();
  if (process.platform === 'win32') {
    return env.COMSPEC || 'cmd.exe';
  }
  const candidates = [env.SHELL, '/bin/bash', '/bin/zsh', '/usr/bin/bash', '/bin/sh'].filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  );
  for (const candidate of candidates) {
    if (isExecutableShell(candidate)) return candidate;
  }
  return '/bin/sh';
}

export function listAvailableShells(
  configured?: string,
  env: NodeJS.ProcessEnv = process.env,
): TerminalShellInfo[] {
  const defaultShell = resolveShell(configured, env);
  if (process.platform === 'win32') {
    const candidates = [configured?.trim(), env.COMSPEC, 'pwsh.exe', 'powershell.exe', 'cmd.exe'];
    const seen = new Set<string>();
    const out: TerminalShellInfo[] = [];
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      out.push({
        path: candidate,
        name: basename(candidate),
        isDefault: candidate === defaultShell,
      });
    }
    return out;
  }
  const candidates = [
    configured?.trim(),
    env.SHELL?.trim(),
    '/bin/zsh',
    '/usr/bin/zsh',
    '/bin/bash',
    '/usr/bin/bash',
    '/usr/bin/fish',
    '/opt/homebrew/bin/fish',
    '/bin/sh',
  ];
  const seen = new Set<string>();
  const out: TerminalShellInfo[] = [];
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    if (!isExecutableShell(candidate)) continue;
    seen.add(candidate);
    out.push({
      path: candidate,
      name: basename(candidate),
      isDefault: candidate === defaultShell,
    });
  }
  if (!out.length) {
    out.push({ path: defaultShell, name: basename(defaultShell) || defaultShell, isDefault: true });
  }
  return out;
}

const REDACTED_ENV_KEYS = new Set([
  'PIER_WEBHOOK_SECRET',
  'PIER_SERVICE_TOKENS',
  'PIER_AUTH_TOKEN',
  'PIER_ACCESS_PASSWORD',
]);

function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  cols: number,
  rows: number,
  shell: string,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (REDACTED_ENV_KEYS.has(key)) continue;
    next[key] = value;
  }
  next.TERM = 'xterm-256color';
  next.COLORTERM = 'truecolor';
  next.CLICOLOR = '1';
  next.COLUMNS = String(cols);
  next.LINES = String(rows);
  next.SHELL = shell;
  return next;
}

function killProcessTree(child: ChildProcess, sig: NodeJS.Signals, detached: boolean) {
  const pid = child.pid;
  if (pid && detached && process.platform !== 'win32') {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      /* fallback to direct child kill */
    }
  }
  try {
    child.kill(sig);
  } catch {
    /* already exited */
  }
}

export function spawnPortablePty(options: SpawnPtyOptions): PtyProcess {
  const backend = detectTerminalBackend(options.backend ?? 'auto');
  const shell = resolveShell(options.shell, options.env ?? process.env);
  let cols = options.cols;
  let rows = options.rows;
  const env = buildChildEnv(options.env ?? process.env, cols, rows, shell);
  const detached = process.platform !== 'win32';

  let child: ChildProcess;
  let ctrlPipe: Writable | undefined;

  if (backend === 'python-pty') {
    child = spawn('python3', ['-u', '-c', PYTHON_PTY_BRIDGE, shell, String(cols), String(rows)], {
      cwd: options.cwd,
      env,
      detached,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    const fd3 = child.stdio[3];
    if (fd3 && fd3 instanceof Writable) {
      ctrlPipe = fd3;
      ctrlPipe.on('error', () => {
        /* ignore EPIPE during teardown */
      });
    }
  } else if (backend === 'script-pty') {
    const args =
      process.platform === 'darwin'
        ? ['-q', '/dev/null', shell]
        : ['-q', '-e', '-f', '-c', shell, '/dev/null'];
    child = spawn('script', args, {
      cwd: options.cwd,
      env,
      detached,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } else {
    const pipeArgs = process.platform === 'win32' ? [] : ['-i'];
    child = spawn(shell, pipeArgs, {
      cwd: options.cwd,
      env,
      detached,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  child.stdin?.on('error', () => {
    /* ignore EPIPE if child already exited */
  });

  const dataListeners = new Set<(chunk: string) => void>();
  const rawDataListeners = new Set<(chunk: Buffer) => void>();
  const exitListeners = new Set<
    (info: { exitCode: number | null; signal: string | null }) => void
  >();
  const utf8Decoder = new StringDecoder('utf8');
  let exited = false;
  let exitInfo: { exitCode: number | null; signal: string | null } = {
    exitCode: null,
    signal: null,
  };
  let resolveClosed!: (info: { exitCode: number | null; signal: string | null }) => void;
  const closedPromise = new Promise<{ exitCode: number | null; signal: string | null }>(
    (resolve) => {
      resolveClosed = resolve;
    },
  );

  const emitChunk = (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (!buf.byteLength) return;
    for (const listener of [...rawDataListeners]) listener(buf);
    if (dataListeners.size > 0) {
      const text = typeof chunk === 'string' ? chunk : utf8Decoder.write(buf);
      if (text) {
        for (const listener of [...dataListeners]) listener(text);
      }
    }
  };

  child.stdout?.on('data', emitChunk);
  if (backend !== 'python-pty') {
    child.stderr?.on('data', emitChunk);
  } else {
    // Only forward stderr in python-pty if the bridge itself fails to spawn.
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (text.trim()) emitChunk(chunk);
    });
  }

  const finalizeExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
    if (exited) return;
    const trailing = utf8Decoder.end();
    if (trailing && dataListeners.size > 0) {
      for (const listener of [...dataListeners]) listener(trailing);
    }
    exited = true;
    exitInfo = { exitCode, signal };
    resolveClosed(exitInfo);
    for (const listener of [...exitListeners]) listener(exitInfo);
    dataListeners.clear();
    rawDataListeners.clear();
    exitListeners.clear();
  };

  child.on('exit', (code, sig) => finalizeExit(code, sig));
  child.on('error', (err) => {
    emitChunk(`\r\n[terminal error] ${err.message}\r\n`);
    finalizeExit(1, null);
  });

  let closingPromise: Promise<{ exitCode: number | null; signal: string | null }> | undefined;

  return {
    backend,
    shell,
    get pid() {
      return child.pid;
    },
    get cols() {
      return cols;
    },
    get rows() {
      return rows;
    },
    write(data) {
      if (exited || !child.stdin || child.stdin.destroyed) return;
      if (backend === 'pipe') {
        const text =
          typeof data === 'string'
            ? data
            : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
        // In pipe fallback mode, translate Ctrl+C (\x03) to SIGINT and CR to LF.
        if (text.includes('\x03')) {
          killProcessTree(child, 'SIGINT', detached);
          const remaining = text.replace(/\x03/g, '');
          if (remaining) child.stdin.write(remaining.replace(/\r/g, '\n'));
          return;
        }
        child.stdin.write(text.replace(/\r/g, '\n'));
        return;
      }
      if (typeof data === 'string') {
        child.stdin.write(data);
      } else {
        child.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      }
    },
    resize(nextCols, nextRows) {
      cols = nextCols;
      rows = nextRows;
      if (exited) return;
      if (backend === 'python-pty' && ctrlPipe && !ctrlPipe.destroyed) {
        ctrlPipe.write(`R ${cols} ${rows}\n`);
      }
    },
    signal(sig) {
      if (exited) return;
      if (backend === 'python-pty' && ctrlPipe && !ctrlPipe.destroyed) {
        const short = sig === 'SIGINT' ? 'INT' : sig === 'SIGTERM' ? 'TERM' : 'KILL';
        ctrlPipe.write(`S ${short}\n`);
        return;
      }
      killProcessTree(child, sig, detached);
    },
    pause() {
      child.stdout?.pause();
    },
    resume() {
      child.stdout?.resume();
    },
    close() {
      if (exited) return Promise.resolve(exitInfo);
      if (closingPromise) return closingPromise;
      closingPromise = (async () => {
        try {
          if (backend === 'python-pty' && ctrlPipe && !ctrlPipe.destroyed) {
            ctrlPipe.write('Q\n');
            ctrlPipe.end();
          }
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.end();
          }
          killProcessTree(child, 'SIGTERM', detached);
        } catch {
          /* ignore */
        }
        const escalate = setTimeout(() => {
          if (!exited) killProcessTree(child, 'SIGKILL', detached);
        }, 450);
        escalate.unref();
        const hardTimeout = setTimeout(() => {
          if (!exited) {
            killProcessTree(child, 'SIGKILL', detached);
            finalizeExit(null, 'SIGKILL');
          }
        }, 900);
        hardTimeout.unref();
        try {
          return await closedPromise;
        } finally {
          clearTimeout(escalate);
          clearTimeout(hardTimeout);
        }
      })();
      return closingPromise;
    },
    onData(listener) {
      if (exited) return () => {};
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onRawData(listener) {
      if (exited) return () => {};
      rawDataListeners.add(listener);
      return () => rawDataListeners.delete(listener);
    },
    onExit(listener) {
      if (exited) {
        listener(exitInfo);
        return () => {};
      }
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
  };
}
