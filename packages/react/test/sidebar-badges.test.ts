import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const reactDir = resolve(import.meta.dirname, '..');

test('ActivityBadge compact mode humanizes waiting labels while prioritizing human-blocking states, and SessionRow omits CollaborationBadge', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-sidebar-badges-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const outFile = join(workDir, 'sidebar-badges-harness.mjs');
  const contents = `
    import { renderToStaticMarkup } from 'react-dom/server';
    import type { Session } from '@ai-pier/core';
    import { ActivityBadge, CollaborationBadge } from './src/sidebar/Badges.tsx';
    import { SessionRow, type RowContext } from './src/sidebar/SessionRow.tsx';

    const baseSession: Session = {
      id: 'sess-1',
      nativeId: 'native-1',
      agent: 'codex',
      title: 'Sidebar noise check',
      cwd: '/tmp/workspace/ai-pier',
      updatedAt: '2026-12-28T09:00:00.000Z',
      pierMcp: 'read-write',
      activity: {
        state: 'idle',
        waiting: [
          {
            kind: 'task',
            label: 'npm run build',
            since: '2026-12-28T08:59:00.000Z',
          },
        ],
      },
    };

    const rowContext: RowContext = {
      props: {
        sessions: [baseSession],
        locale: 'zh',
        onSelectSession: () => {},
      },
      attention: new Set(),
      attentionMode: false,
      menu: {
        setOpenRowMenu: () => {},
        openSessionMenuAt: () => {},
      },
    };

    export function renderSamples() {
      const compactWaitingZh = renderToStaticMarkup(
        <ActivityBadge locale="zh" activity={baseSession.activity} compact />,
      );
      const compactWaitingEn = renderToStaticMarkup(
        <ActivityBadge locale="en" activity={baseSession.activity} compact />,
      );
      const fullWaitingZh = renderToStaticMarkup(
        <ActivityBadge locale="zh" activity={baseSession.activity} />,
      );
      const compactApprovalWithWaitingZh = renderToStaticMarkup(
        <ActivityBadge
          locale="zh"
          compact
          activity={{
            state: 'waiting-approval',
            waiting: baseSession.activity.waiting,
          }}
        />,
      );
      const compactInputWithWaitingEn = renderToStaticMarkup(
        <ActivityBadge
          locale="en"
          compact
          activity={{
            state: 'waiting-input',
            waiting: baseSession.activity.waiting,
          }}
        />,
      );
      const sessionRowZh = renderToStaticMarkup(
        <SessionRow
          options={{
            session: baseSession,
            pills: [{ label: '2 子任务运行中', tone: 'active', title: '运行中子任务：A、B' }],
          }}
          context={rowContext}
        />,
      );
      const headerCollabZh = renderToStaticMarkup(
        <CollaborationBadge locale="zh" access="read-write" />,
      );
      return {
        compactWaitingZh,
        compactWaitingEn,
        fullWaitingZh,
        compactApprovalWithWaitingZh,
        compactInputWithWaitingEn,
        sessionRowZh,
        headerCollabZh,
      };
    }
  `;

  await build({
    stdin: {
      contents,
      resolveDir: reactDir,
      loader: 'tsx',
    },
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
    renderSamples(): Record<string, string>;
  };
  const html = harness.renderSamples();

  // Compact waiting badge displays short "执行中" / "Running" while keeping data-activity="waiting", count, and full tooltip.
  assert.match(html.compactWaitingZh, /class="activity activity-waiting"/);
  assert.match(html.compactWaitingZh, /data-activity="waiting"/);
  assert.match(html.compactWaitingZh, /data-waiting-count="1"/);
  assert.match(html.compactWaitingZh, /title="等待后台任务 · npm run build/);
  assert.match(html.compactWaitingZh, />执行中<\/span>/);
  assert.doesNotMatch(html.compactWaitingZh, />等待后台任务/);

  assert.match(html.compactWaitingEn, /data-activity="waiting"/);
  assert.match(html.compactWaitingEn, /title="Waiting for background task · npm run build/);
  assert.match(html.compactWaitingEn, />Running<\/span>/);

  // Non-compact mode preserves full waiting headline.
  assert.match(html.fullWaitingZh, /等待后台任务 · npm run build/);

  // Human-blocking states take priority over background waiting in compact mode.
  assert.match(html.compactApprovalWithWaitingZh, /data-activity="waiting-approval"/);
  assert.match(html.compactApprovalWithWaitingZh, />等待审批<\/span>/);
  assert.match(html.compactInputWithWaitingEn, /data-activity="waiting-input"/);
  assert.match(html.compactInputWithWaitingEn, />Needs Input<\/span>/);

  // Sidebar SessionRow omits CollaborationBadge even when session.pierMcp === 'read-write'.
  assert.doesNotMatch(html.sessionRowZh, /session-collaboration/);
  assert.doesNotMatch(html.sessionRowZh, /可协作/);
  assert.match(html.sessionRowZh, /sidebar-plugin-pill-label">2 子任务运行中<\/span>/);
  assert.match(html.sessionRowZh, />执行中<\/span>/);

  // CollaborationBadge itself remains available for thread header and session info drawer.
  assert.match(html.headerCollabZh, /data-testid="session-collaboration"/);
  assert.match(html.headerCollabZh, />可协作<\/span>/);
});
