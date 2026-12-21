import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

test(
  'Web Transcript displays same-turnId multi-round final_answer wakeups independently on top for completed and live turns',
  { timeout: 60_000 },
  async () => {
    const state = await mkdtemp(join(tmpdir(), 'pier-multi-answer-web-'));
    const journal = new SendJournal(state);
    const iso = (s: number) => new Date(Date.UTC(2026, 4, 2, 10) + s * 1000).toISOString();

    const completedId = '11111111-aaaa-4111-8111-111111111111';
    const runningId = '22222222-bbbb-4222-8222-222222222222';
    const completedSession: NativeSession = {
      nativeId: completedId,
      title: '多轮唤醒已完成会话',
      cwd: '/tmp/multi-answer',
      updatedAt: '2026-12-16T10:10:00Z',
      activity: { state: 'idle' },
    };
    const runningSession: NativeSession = {
      nativeId: runningId,
      title: '多轮唤醒进行中会话',
      cwd: '/tmp/multi-answer',
      updatedAt: '2026-12-16T10:09:00Z',
      activity: { state: 'running', since: iso(80) },
    };
    const sessions = [completedSession, runningSession];

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return sessions;
      },
      async lookup(id) {
        return sessions.find((s) => s.nativeId === id) ?? completedSession;
      },
      async read(id) {
        if (id === runningId) {
          return {
            session: runningSession,
            access: { mode: 'reply' },
            turns: [{ id: 'turn-live', status: 'running', startedAt: iso(0) }],
            messages: [
              {
                id: 'live-u',
                turnId: 'turn-live',
                sourceMessageId: 'step-0',
                role: 'user',
                text: '持续跟踪后台构建',
                at: iso(0),
              },
              {
                id: 'live-t1',
                turnId: 'turn-live',
                role: 'tool',
                text: 'start-build',
                at: iso(1),
                completedAt: iso(24),
                presentation: { kind: 'tool', name: 'start-build', status: 'completed' },
              },
              {
                id: 'live-a1',
                turnId: 'turn-live',
                sourceMessageId: 'step-2',
                role: 'assistant',
                phase: 'final_answer',
                text: '阶段一正式回复：构建已启动，等待子任务回传',
                at: iso(25),
              },
              {
                id: 'live-t2',
                turnId: 'turn-live',
                role: 'tool',
                text: 'collect-logs',
                at: iso(80),
                presentation: { kind: 'tool', name: 'collect-logs', status: 'running' },
              },
            ],
          };
        }
        return {
          session: completedSession,
          access: { mode: 'reply' },
          turns: [{ id: 'turn-wake', status: 'completed', durationMs: 230_000 }],
          messages: [
            {
              id: 'wake-u',
              turnId: 'turn-wake',
              sourceMessageId: 'step-0',
              role: 'user',
              text: '派发三轮后台验证任务',
              at: iso(0),
            },
            {
              id: 'wake-t1',
              turnId: 'turn-wake',
              role: 'tool',
              text: 'dispatch-jobs',
              at: iso(2),
              completedAt: iso(29),
              presentation: { kind: 'tool', name: 'dispatch-jobs', status: 'completed' },
            },
            {
              id: 'wake-a1',
              turnId: 'turn-wake',
              sourceMessageId: 'step-2',
              role: 'assistant',
              phase: 'final_answer',
              text: '正式回复 1：已派发全部后台检查',
              at: iso(31),
            },
            {
              id: 'wake-t2',
              turnId: 'turn-wake',
              role: 'tool',
              text: 'summarize-worker-a',
              at: iso(90),
              completedAt: iso(148),
              presentation: { kind: 'tool', name: 'summarize-worker-a', status: 'completed' },
            },
            {
              id: 'wake-a2',
              turnId: 'turn-wake',
              sourceMessageId: 'step-4',
              role: 'assistant',
              phase: 'final_answer',
              text: '正式回复 2：第一批构建与测试通过',
              at: iso(150),
            },
            {
              id: 'wake-t3',
              turnId: 'turn-wake',
              role: 'tool',
              text: 'final-gate',
              at: iso(200),
              completedAt: iso(228),
              presentation: { kind: 'tool', name: 'final-gate', status: 'completed' },
            },
            {
              id: 'wake-a3',
              turnId: 'turn-wake',
              sourceMessageId: 'step-6',
              role: 'assistant',
              phase: 'final_answer',
              text: '正式回复 3：全部门禁已通过，可交付',
              at: iso(230),
            },
          ],
        };
      },
      async send() {
        return { nativeId: completedId };
      },
    };

    const service = new PierService([{ source: 'multi-answer-test', adapter }], () => true);
    const server = buildServer({
      service,
      journal,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    let browser;
    try {
      const origin = await server.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      });
      const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
      page.setDefaultTimeout(9000);
      const scriptErrors: string[] = [];
      page.on('pageerror', (err) => scriptErrors.push(err.message));

      await page.goto(origin + '/#token=' + encodeURIComponent(journal.token));
      await page.getByTestId('session-row').filter({ hasText: '多轮唤醒已完成会话' }).click();
      const transcript = page.getByTestId('transcript');
      await transcript.getByText('正式回复 3：全部门禁已通过，可交付').waitFor();
      // All 3 formal replies must be directly visible at top-level without expanding any disclosure.
      const exchanges = transcript.locator('.flow-exchange');
      assert.equal(await exchanges.count(), 3);
      await exchanges.nth(0).getByText('正式回复 1：已派发全部后台检查').waitFor();
      await exchanges.nth(1).getByText('正式回复 2：第一批构建与测试通过').waitFor();
      await exchanges.nth(2).getByText('正式回复 3：全部门禁已通过，可交付').waitFor();
      await exchanges.nth(0).getByRole('button', { name: '已工作 31s', exact: true }).waitFor();
      await exchanges.nth(1).getByRole('button', { name: '已工作 1m', exact: true }).waitFor();
      await exchanges.nth(2).getByRole('button', { name: '已工作 30s', exact: true }).waitFor();

      // Switch to live second-round wakeup session: reply 1 stays visible on top, round 2 shows live work.
      await page.getByTestId('session-row').filter({ hasText: '多轮唤醒进行中会话' }).click();
      await transcript.getByText('阶段一正式回复：构建已启动，等待子任务回传').waitFor();
      assert.equal(await exchanges.count(), 2);
      await exchanges.nth(0).getByRole('button', { name: '已工作 25s', exact: true }).waitFor();
      await exchanges
        .nth(1)
        .getByRole('button', { name: /正在工作.*已执行 1 步/ })
        .waitFor();

      assert.deepEqual(scriptErrors, []);
    } finally {
      await browser?.close();
      await server.close();
      await rm(state, { recursive: true, force: true });
    }
  },
);
