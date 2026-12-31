import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { transientNoticePresentation } from '../src/flow/transient-notice-presentation.ts';

const reactDir = resolve(import.meta.dirname, '..');

test('transientNoticePresentation formats bilingual copy for all kinds and hides outside running state', () => {
  const timeoutZh = transientNoticePresentation(
    {
      state: 'running',
      transientNotice: {
        kind: 'retrying',
        message: 'Upstream request timed out after 30s',
        attempt: 3,
      },
    },
    'zh',
  );
  assert.ok(timeoutZh);
  assert.equal(timeoutZh.tone, 'warning');
  assert.equal(timeoutZh.headline, '上游连接超时，正在重试（第 3 次）');
  assert.equal(timeoutZh.badgeLabel, '重试中 (#3)');
  assert.equal(timeoutZh.detail, 'Upstream request timed out after 30s');

  const timeoutEn = transientNoticePresentation(
    {
      state: 'running',
      transientNotice: {
        kind: 'retrying',
        message: 'Upstream request timed out after 30s',
        attempt: 3,
      },
    },
    'en',
  );
  assert.ok(timeoutEn);
  assert.equal(timeoutEn.headline, 'Upstream connection timed out, retrying (attempt 3)');
  assert.equal(timeoutEn.badgeLabel, 'Retrying (#3)');

  const rateLimitedZh = transientNoticePresentation(
    {
      state: 'running',
      transientNotice: { kind: 'rate_limited', message: 'HTTP 429 Too Many Requests', attempt: 2 },
    },
    'zh',
  );
  assert.equal(rateLimitedZh?.headline, '上游触发限流，正在重试（第 2 次）');
  assert.equal(rateLimitedZh?.badgeLabel, '限流重试 (#2)');
  assert.equal(rateLimitedZh?.tone, 'warning');

  const authEn = transientNoticePresentation(
    {
      state: 'running',
      transientNotice: {
        kind: 'auth_issue',
        message: 'Token refresh failed Bearer sk-secretToken1234567890',
      },
    },
    'en',
  );
  assert.ok(authEn);
  assert.equal(authEn.tone, 'danger');
  assert.equal(authEn.headline, 'Upstream authentication issue');
  assert.equal(authEn.badgeLabel, 'Auth issue');
  assert.equal(authEn.detail?.includes('sk-secretToken'), false);

  const upstreamErrZh = transientNoticePresentation(
    {
      state: 'running',
      transientNotice: { kind: 'upstream_error', message: '502 Bad Gateway', attempt: 1 },
    },
    'zh',
  );
  assert.equal(upstreamErrZh?.headline, '上游服务异常（第 1 次）');

  const warningEn = transientNoticePresentation(
    {
      state: 'running',
      transientNotice: { kind: 'warning', message: 'Slow upstream stream' },
    },
    'en',
  );
  assert.equal(warningEn?.headline, 'Runtime notice');
  assert.equal(warningEn?.badgeLabel, 'Warning');

  // Non-running states MUST return undefined.
  for (const state of [
    'idle',
    'failed',
    'interrupted',
    'waiting-approval',
    'waiting-input',
    'unknown',
  ] as const) {
    assert.equal(
      transientNoticePresentation(
        {
          state,
          transientNotice: { kind: 'retrying', message: 'Timeout', attempt: 1 },
        },
        'zh',
      ),
      undefined,
    );
  }
});

test('RunningBar and ActivityBadge render transientNotice in running state and clear cleanly on recovery/exit', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-transient-notice-react-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const outFile = join(workDir, 'harness.mjs');
  const contents = `
    import { renderToStaticMarkup } from 'react-dom/server';
    import { RunningBar } from './src/RunningBar.tsx';
    import { ActivityBadge } from './src/sidebar/Badges.tsx';

    export function renderAll() {
      const retrying = {
        state: 'running' as const,
        since: '2026-12-31T14:00:00.000Z',
        transientNotice: {
          kind: 'retrying' as const,
          message: 'Upstream request timed out after 30s',
          attempt: 4,
          at: '2026-12-31T14:05:00.000Z',
        },
      };
      const recovered = {
        state: 'running' as const,
        since: '2026-12-31T14:00:00.000Z',
      };
      const idleWithStale = {
        state: 'idle' as const,
        transientNotice: retrying.transientNotice,
      };
      return {
        barZh: renderToStaticMarkup(<RunningBar activity={retrying} locale="zh" />),
        barEn: renderToStaticMarkup(<RunningBar activity={retrying} locale="en" />),
        barRecovered: renderToStaticMarkup(<RunningBar activity={recovered} locale="zh" />),
        barIdle: renderToStaticMarkup(<RunningBar activity={idleWithStale} locale="zh" />),
        badgeZh: renderToStaticMarkup(<ActivityBadge activity={retrying} locale="zh" compact />),
        badgeEn: renderToStaticMarkup(<ActivityBadge activity={retrying} locale="en" compact />),
        badgeRecovered: renderToStaticMarkup(<ActivityBadge activity={recovered} locale="zh" compact />),
      };
    }
  `;

  await build({
    stdin: { contents, resolveDir: reactDir, loader: 'tsx' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    outfile: outFile,
  });

  const harness = (await import(pathToFileURL(outFile).href)) as {
    renderAll(): Record<string, string>;
  };
  const html = harness.renderAll();

  assert.match(html.barZh, /data-transient-notice=""/);
  assert.match(html.barZh, /data-notice-kind="retrying"/);
  assert.match(html.barZh, /data-notice-attempt="4"/);
  assert.match(html.barZh, /上游连接超时，正在重试（第 4 次）/);
  assert.match(html.barZh, /Upstream request timed out after 30s/);

  assert.match(html.barEn, /Upstream connection timed out, retrying \(attempt 4\)/);

  assert.doesNotMatch(html.barRecovered, /data-transient-notice/);
  assert.match(html.barRecovered, /data-running-bar/);
  assert.equal(html.barIdle, '');

  assert.match(html.badgeZh, /data-activity="running"/);
  assert.match(html.badgeZh, /data-transient-notice="retrying"/);
  assert.match(html.badgeZh, /重试中 \(#4\)/);
  assert.match(html.badgeEn, /Retrying \(#4\)/);
  assert.doesNotMatch(html.badgeRecovered, /data-transient-notice/);
});
