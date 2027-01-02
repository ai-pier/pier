// Portable Node.js `codex` CLI shim for V5 QA E2E tests when global `codex` is
// absent (e.g. GitHub Actions Ubuntu runners) or when `PIER_V5_QA_FORCE_SHIM=1`.
// Speaks the real `codex exec [resume] --json ... -` protocol against the local
// loopback Responses API configured in `$CODEX_HOME/config.toml` and persists
// session JSONL strictly inside `$CODEX_HOME/sessions/`.
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

function hasExecutableCodex(pathEnv: string | undefined, excludeDir: string): boolean {
  if (!pathEnv) return false;
  const excluded = resolve(excludeDir);
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim();
    if (!dir || resolve(dir) === excluded) continue;
    const candidate = join(dir, 'codex');
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

function buildCodexShimScript(nodeExecPath: string): string {
  return `#!${nodeExecPath}
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

function fail(message) {
  const text = String(message || 'Codex shim failed');
  process.stdout.write(JSON.stringify({ type: 'error', message: text }) + '\\n');
  process.stderr.write(text + '\\n');
  process.exit(1);
}

function parseArgs(argv) {
  if (argv[0] !== 'exec') fail('Unsupported command: ' + argv.join(' '));
  let idx = 1;
  let resume = false;
  if (argv[idx] === 'resume') {
    resume = true;
    idx += 1;
  }
  let model = undefined;
  const positionals = [];
  for (; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (arg === '--json' || arg === '--skip-git-repo-check') continue;
    if (arg === '--model' || arg === '-m') {
      model = argv[++idx];
      continue;
    }
    if (arg.startsWith('--model=')) {
      model = arg.slice('--model='.length);
      continue;
    }
    positionals.push(arg);
  }
  let threadId = undefined;
  let promptArg = undefined;
  if (resume) {
    threadId = positionals[0];
    promptArg = positionals[1];
  } else {
    promptArg = positionals[0];
  }
  return { resume, model, threadId, promptArg };
}

function readConfigToml(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  const raw = fs.readFileSync(configPath, 'utf8');
  const baseUrlMatch = /^\\s*base_url\\s*=\\s*"([^"]+)"/m.exec(raw);
  const modelMatch = /^\\s*model\\s*=\\s*"([^"]+)"/m.exec(raw);
  if (!baseUrlMatch) fail('Missing base_url in ' + configPath);
  return { baseUrl: baseUrlMatch[1], defaultModel: modelMatch ? modelMatch[1] : 'gpt-5.4' };
}

function findSessionFile(sessionsDir, threadId) {
  if (!fs.existsSync(sessionsDir)) return undefined;
  const suffix = '-' + threadId + '.jsonl';
  const stack = [sessionsDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith(suffix)) return full;
    }
  }
  return undefined;
}

function ensureSessionFile(codexHome, threadId, resume) {
  const sessionsDir = path.join(codexHome, 'sessions');
  if (resume) {
    const existing = findSessionFile(sessionsDir, threadId);
    if (existing) return existing;
  }
  const now = new Date();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const dir = path.join(sessionsDir, yyyy, mm, dd);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(dir, 'rollout-' + stamp + '-' + threadId + '.jsonl');
  const meta = {
    timestamp: now.toISOString(),
    type: 'session_meta',
    payload: {
      id: threadId,
      timestamp: now.toISOString(),
      cwd: process.cwd(),
      originator: 'codex_exec',
      cli_version: '0.0.0-qa-shim',
    },
  };
  fs.writeFileSync(filePath, JSON.stringify(meta) + '\\n', 'utf8');
  return filePath;
}

function appendJsonl(filePath, entry) {
  fs.appendFileSync(filePath, JSON.stringify(entry) + '\\n', 'utf8');
}

function readStdinUtf8() {
  return new Promise((resolveStdin, rejectStdin) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    process.stdin.on('error', rejectStdin);
    process.stdin.on('end', () => resolveStdin(Buffer.concat(chunks).toString('utf8')));
  });
}

function extractOutputText(item) {
  if (!item || !Array.isArray(item.content)) return '';
  return item.content
    .filter((part) => part && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

async function main() {
  const codexHome = process.env.CODEX_HOME;
  if (!codexHome) fail('CODEX_HOME must be set for codex shim');
  const parsed = parseArgs(process.argv.slice(2));
  const prompt = parsed.promptArg && parsed.promptArg !== '-' ? parsed.promptArg : await readStdinUtf8();
  const config = readConfigToml(codexHome);
  const endpointUrl = new URL(config.baseUrl.replace(/\\/+$/, '') + '/responses');
  const host = endpointUrl.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    fail('Codex shim only allows loopback model endpoints, got: ' + endpointUrl.origin);
  }

  const threadId = parsed.resume ? parsed.threadId : crypto.randomUUID();
  if (!threadId || !/^[a-f0-9-]{36}$/i.test(threadId)) {
    fail('Invalid thread id for codex resume: ' + String(threadId));
  }
  const sessionFile = ensureSessionFile(codexHome, threadId, parsed.resume);
  appendJsonl(sessionFile, {
    timestamp: new Date().toISOString(),
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: prompt }],
    },
  });

  // Emit thread.started + turn.started before the network roundtrip so HOLD-* turns
  // observe the exact same native acceptance boundary as the real Codex CLI.
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');

  const body = JSON.stringify({
    model: parsed.model || config.defaultModel,
    stream: true,
    input: [
      {
        role: 'user',
        content: [{ type: 'input_text', text: prompt }],
      },
    ],
  });

  const transport = endpointUrl.protocol === 'https:' ? https : http;
  const result = await new Promise((resolveReq, rejectReq) => {
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) rejectReq(err);
      else resolveReq(value);
    };
    const req = transport.request(
      endpointUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        if (statusCode < 200 || statusCode >= 300) {
          let errBody = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            errBody += chunk;
          });
          res.on('end', () => done(new Error('HTTP ' + statusCode + ': ' + errBody.slice(0, 400))));
          res.on('error', (err) => done(err));
          return;
        }
        let buffer = '';
        let assistantText = '';
        let deltaText = '';
        let usage = undefined;
        let sawCompleted = false;

        const handleEvent = (dataText) => {
          if (!dataText || dataText === '[DONE]') return;
          let event;
          try {
            event = JSON.parse(dataText);
          } catch {
            return;
          }
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
            deltaText += event.delta;
          } else if (event.type === 'response.output_item.done' && event.item) {
            const text = extractOutputText(event.item);
            if (text) assistantText = text;
          } else if (event.type === 'response.completed') {
            sawCompleted = true;
            if (event.response && event.response.usage) usage = event.response.usage;
            if (!assistantText && event.response && Array.isArray(event.response.output)) {
              for (const item of event.response.output) {
                const text = extractOutputText(item);
                if (text) assistantText = text;
              }
            }
          }
        };

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          let newlineIdx = buffer.indexOf('\\n');
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx).replace(/\\r$/, '');
            buffer = buffer.slice(newlineIdx + 1);
            if (line.startsWith('data:')) {
              handleEvent(line.slice(5).trim());
            }
            newlineIdx = buffer.indexOf('\\n');
          }
        });
        res.on('aborted', () => done(new Error('Stream aborted before completion')));
        res.on('error', (err) => done(err));
        res.on('end', () => {
          if (buffer.trim().startsWith('data:')) {
            handleEvent(buffer.trim().slice(5).trim());
          }
          if (!res.complete || !sawCompleted) {
            done(new Error('Stream ended before response.completed'));
            return;
          }
          done(null, { text: assistantText || deltaText, usage });
        });
      },
    );
    req.on('error', (err) => done(err));
    req.end(body);
  });

  appendJsonl(sessionFile, {
    timestamp: new Date().toISOString(),
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: result.text }],
    },
  });

  process.stdout.write(
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_0', type: 'agent_message', text: result.text },
    }) + '\\n',
  );
  process.stdout.write(
    JSON.stringify({
      type: 'turn.completed',
      usage: result.usage || { input_tokens: 0, output_tokens: 0 },
    }) + '\\n',
  );
}

main().catch((err) => fail(err && err.message ? err.message : String(err)));
`;
}

/**
 * Resolve the `PATH` value for spawning `codex` inside V5 QA tests.
 * Uses the system `codex` binary when present unless `PIER_V5_QA_FORCE_SHIM=1` is set;
 * otherwise materializes an executable Node.js shim inside `<root>/bin/codex` and prepends
 * `<root>/bin` to `PATH`.
 */
export function resolveCodexSpawnPath(root: string): string {
  const binDir = join(root, 'bin');
  const currentPath = process.env.PATH ?? '';
  const forceShim = process.env.PIER_V5_QA_FORCE_SHIM === '1';

  if (!forceShim && hasExecutableCodex(currentPath, binDir)) {
    return currentPath;
  }

  const shimPath = join(binDir, 'codex');
  if (!existsSync(shimPath)) {
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const tmpPath = join(binDir, `.codex.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(tmpPath, buildCodexShimScript(process.execPath), { mode: 0o755 });
    chmodSync(tmpPath, 0o755);
    renameSync(tmpPath, shimPath);
  }

  return currentPath ? `${binDir}${delimiter}${currentPath}` : binDir;
}
