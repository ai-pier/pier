// Deterministic persistent-on-disk runtime fixture and Playwright guards for Layer 1 E2E.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Page } from 'playwright';

const execFileAsync = promisify(execFile);

export async function initJourneyGitWorkspace(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  await writeFile(join(repoDir, 'README.md'), '# Release Confidence Workspace\n', 'utf8');
  await writeFile(join(repoDir, 'src.ts'), 'export const ready = true;\n', 'utf8');
  await execFileAsync('git', ['init'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Pier Release Confidence'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'release-confidence@example.com'], {
    cwd: repoDir,
  });
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'chore: seed journey workspace'], { cwd: repoDir });
}

export async function writeJourneyRuntime(dir: string, projectDir: string): Promise<string> {
  const runtimeFile = join(dir, 'journey-runtime.mjs');
  const stateFile = join(dir, 'journey-runtime-state.json');
  const configFile = join(dir, 'journey-runtimes.json');
  const now = new Date(Date.UTC(2026, 11, 25, 10, 0, 0)).toISOString();

  await writeFile(
    stateFile,
    JSON.stringify(
      {
        messages: {
          'journey-lead': [
            { id: 'l-m1', turnId: 'l-t1', role: 'user', text: 'Initialize release verification.' },
            {
              id: 'l-m2',
              turnId: 'l-t1',
              role: 'assistant',
              text: 'Release verification lead session is ready.',
            },
          ],
          'journey-busy': [
            { id: 'b-m1', turnId: 'b-t1', role: 'user', text: 'Run long-running build job.' },
          ],
          'journey-worker': [
            { id: 'w-m1', turnId: 'w-t1', role: 'user', text: 'Prepare worker deliverable.' },
            { id: 'w-m2', turnId: 'w-t1', role: 'assistant', text: 'Worker ready for dispatch.' },
          ],
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  await writeFile(
    runtimeFile,
    `import { readFileSync, writeFileSync } from 'node:fs';

const STATE_FILE = ${JSON.stringify(stateFile)};
const BASE_TS = ${JSON.stringify(now)};

function loadState() {
  return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

export default {
  protocolVersion: 1,
  id: 'codex',
  label: 'Journey Fixture Codex',
  create({ options }) {
    const cwd = options.cwd;
    let listener;
    const makeSessions = () => [
      {
        nativeId: 'journey-lead',
        title: 'Release Journey Lead Session',
        cwd,
        updatedAt: BASE_TS,
        activity: { state: 'idle' },
      },
      {
        nativeId: 'journey-busy',
        title: 'Release Journey Running Session',
        cwd,
        updatedAt: BASE_TS,
        activity: { state: 'running', since: BASE_TS },
      },
      {
        nativeId: 'journey-worker',
        title: 'Release Journey Worker Session',
        cwd,
        updatedAt: BASE_TS,
        activity: { state: 'idle' },
      },
    ];

    return {
      source: cwd,
      adapter: {
        agent: 'codex',
        async observe(cb) {
          listener = cb;
          return () => {
            listener = undefined;
          };
        },
        async list() {
          return makeSessions();
        },
        async lookup(id) {
          const found = makeSessions().find((s) => s.nativeId === id);
          if (!found) {
            const err = new Error('Session not found: ' + id);
            err.status = 404;
            throw err;
          }
          return found;
        },
        async read(id) {
          const found = makeSessions().find((s) => s.nativeId === id);
          if (!found) {
            const err = new Error('Session not found: ' + id);
            err.status = 404;
            throw err;
          }
          const state = loadState();
          const messages = state.messages[id] ?? [];
          const isBusy = id === 'journey-busy';
          return {
            session: found,
            messages,
            access: isBusy
              ? { mode: 'read-only', reason: 'Session busy', reasonCode: 'session_in_use' }
              : { mode: 'reply' },
          };
        },
        async send(id, text, _images, _settings, context) {
          const state = loadState();
          const list = state.messages[id] ?? [];
          const turnId = 'turn-' + (list.length + 1);
          const at = new Date().toISOString();
          list.push({
            id: id + '-u-' + list.length,
            sourceMessageId: context?.requestId,
            turnId,
            role: 'user',
            text,
            at,
          });
          list.push({
            id: id + '-a-' + list.length,
            turnId,
            role: 'assistant',
            text: 'Streamed reply confirmed: ' + text,
            at,
          });
          state.messages[id] = list;
          saveState(state);
          listener?.({ nativeId: id, scope: 'messages' });
          return { nativeId: id, turnId, clientMessageId: context?.requestId };
        },
      },
    };
  },
};
`,
    'utf8',
  );

  await writeFile(
    configFile,
    JSON.stringify([{ module: runtimeFile, options: { cwd: projectDir } }], null, 2),
    'utf8',
  );
  return configFile;
}

export interface PageGuard {
  consoleErrors: string[];
  pageErrors: string[];
  server5xx: string[];
  assertClean(label: string): void;
}

export function attachPageGuards(page: Page): PageGuard {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const server5xx: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? err.stack || err.message : String(err));
  });
  page.on('response', (res) => {
    if (res.status() >= 500) {
      server5xx.push(`${res.request().method()} ${res.url()} -> ${res.status()}`);
    }
  });

  return {
    consoleErrors,
    pageErrors,
    server5xx,
    assertClean(label: string) {
      assert.deepEqual(pageErrors, [], `[${label}] uncaught page errors`);
      assert.deepEqual(consoleErrors, [], `[${label}] console errors`);
      assert.deepEqual(server5xx, [], `[${label}] unexpected 5xx responses`);
    },
  };
}

export async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
    innerWidth: window.innerWidth,
    textLength: (document.body.innerText || '').trim().length,
  }));
  const overflow = Math.max(
    metrics.scrollWidth - metrics.clientWidth,
    metrics.bodyScrollWidth - metrics.innerWidth,
  );
  assert.ok(metrics.textLength > 0, `[${label}] viewport rendered blank`);
  assert.ok(
    overflow <= 1,
    `[${label}] horizontal overflow ${overflow}px: ${JSON.stringify(metrics)}`,
  );
}
