import {
  formatMentionEnvelope,
  type Activity,
  type Message,
  type PierMcpAccess,
} from '@ai-pier/core';
import type { UiLocale } from '../../i18n.tsx';
import {
  createShowcaseLeadSessionMeta,
  SHOWCASE_NON_GIT_SESSION_ID,
  SHOWCASE_PRIMARY_SESSION_ID,
} from './showcase-scenarios.ts';

export type ShowcaseExampleAgent = 'codex' | 'claude' | 'agy-app' | 'agy' | 'workflow';

export interface ShowcaseDeviceRef {
  id: string;
  name: string;
  online: boolean;
}

export interface ShowcaseSessionSeed {
  id: string;
  agent: ShowcaseExampleAgent;
  title: string;
  cwd: string;
  device?: ShowcaseDeviceRef;
  pierMcp?: PierMcpAccess;
  activity?: Activity;
  rich?: boolean;
  multiSegment?: boolean;
  updatedOffsetMs?: number;
  intro: string;
  userAsk?: string;
}

export const SHOWCASE_PREVIEW_HTML: Record<UiLocale, string> = {
  zh: `<style>
  body{margin:0;padding:12px 14px;font:13px/1.45 Inter,system-ui,sans-serif;color:#0f172a;background:#f8fafc}
  .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-bottom:10px}
  .item{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px}
  .item strong{display:block;font-size:14px;color:#0f172a;margin-bottom:2px}
  .item span{font-size:11.5px;color:#475569}
  button{padding:6px 11px;border-radius:7px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;font-size:12px;font-weight:600;cursor:pointer}
</style>
<div class="grid">
  <div class="item"><strong id="doc-state">发布会方案 · 已定稿</strong><span id="doc-note">非 Git 目录零代码噪音</span></div>
  <div class="item"><strong id="load-state">首屏加载 · 流畅就绪</strong><span id="load-note">按块流式渲染，等待耗时减半</span></div>
</div>
<button onclick="document.getElementById('load-state').textContent='优化前 · 需等待整包加载';document.getElementById('load-note').textContent='弱网下曾出现 8 秒首屏停顿'">对比优化前状态</button>`,
  en: `<style>
  body{margin:0;padding:12px 14px;font:13px/1.45 Inter,system-ui,sans-serif;color:#0f172a;background:#f8fafc}
  .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-bottom:10px}
  .item{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px}
  .item strong{display:block;font-size:14px;color:#0f172a;margin-bottom:2px}
  .item span{font-size:11.5px;color:#475569}
  button{padding:6px 11px;border-radius:7px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;font-size:12px;font-weight:600;cursor:pointer}
</style>
<div class="grid">
  <div class="item"><strong id="doc-state">Launch Brief · Finalized</strong><span id="doc-note">Clean non-Git folder, zero repo clutter</span></div>
  <div class="item"><strong id="load-state">First Paint · Fast & Ready</strong><span id="load-note">Per-chunk streaming cuts wait in half</span></div>
</div>
<button onclick="document.getElementById('load-state').textContent='Before Fix · Full-Buffer Wait';document.getElementById('load-note').textContent='Stalled up to 8s on slow links'">Compare Before Fix</button>`,
};

export function createShowcasePrimaryTurns(
  seed: ShowcaseSessionSeed,
  locale: UiLocale,
  atOffset: (offsetMs?: number) => string,
): {
  turns: Array<{
    id: string;
    status: 'completed';
    startedAt: string;
    completedAt: string;
    durationMs: number;
  }>;
  messages: Message[];
} {
  const isEn = locale === 'en';
  const turn0 = seed.id + '-turn-0';
  const turn1 = seed.id + '-turn-1';
  const t0Start = atOffset(-180_000);
  const t0End = atOffset(-167_000);
  const t1Start = atOffset(-24_000);
  const t1End = atOffset(-10_000);

  const turn0Messages: Message[] = [
    {
      id: seed.id + '-ask-0',
      turnId: turn0,
      role: 'user',
      at: t0Start,
      text: isEn
        ? 'Check launch page responsiveness and sync progress across Mac, Linux, and the non-Git launch brief folder.'
        : '帮我核对 Q2 发布页首屏体验与各端协同进度，整理一份清晰的就绪清单和对比图。',
    },
    {
      id: seed.id + '-reason',
      turnId: turn0,
      role: 'assistant',
      text: isEn
        ? 'Pulled the streaming flush root cause from the Linux Devbox session and synced copy points with the non-Git Launch Plan folder.'
        : '已读取开发机定位的流式缓冲根因，并核对非代码目录里的发布会方案卖点，开始在 Mac 本地完成收尾校验。',
      presentation: { kind: 'reasoning' },
    },
    {
      id: seed.id + '-plan',
      turnId: turn0,
      role: 'assistant',
      text: isEn ? 'Launch Page Polish & Alignment Plan' : '发布页体验与方案对齐计划',
      presentation: {
        kind: 'plan',
        steps: isEn
          ? [
              { text: 'Adopt root cause from the Linux Devbox session', status: 'completed' },
              {
                text: 'Switch response writer to per-chunk flush and align launch copy',
                status: 'completed',
              },
            ]
          : [
              { text: '承接 Linux 开发机定位的流式等待根因', status: 'completed' },
              { text: '改为按块即时输出，并与发布会方案卖点对齐', status: 'completed' },
            ],
      },
    },
    {
      id: seed.id + '-read',
      turnId: turn0,
      role: 'tool',
      text: '',
      presentation: {
        kind: 'tool',
        name: 'session_read',
        actionKind: 'read',
        readPath: 'docs/launch-readiness.json',
        status: 'completed',
      },
    },
    {
      id: seed.id + '-cmd',
      turnId: turn0,
      role: 'tool',
      text: '',
      presentation: {
        kind: 'tool',
        name: 'shell',
        callId: 'verify-suite',
        actionKind: 'command',
        command: { text: 'pnpm verify:launch && pnpm build' },
        status: 'completed',
        output: 'All 18 checks passed · zero regressions',
        durationMs: 620,
        exitCode: 0,
      },
    },
    {
      id: seed.id + '-diff',
      turnId: turn0,
      role: 'tool',
      text: '',
      presentation: {
        kind: 'tool',
        name: isEn ? 'Update streaming flush behavior' : '更新流式按块输出逻辑',
        status: 'completed',
        changes: [
          {
            path: 'src/stream-writer.ts',
            kind: 'update',
            diff: '@@ -12,2 +12,2 @@\n- if (this.bufferedBytes >= 65536) await this.flush();\n+ await this.res.write(frame);',
          },
        ],
      },
    },
    {
      id: seed.id + '-chart',
      turnId: turn0,
      role: 'assistant',
      text: '',
      presentation: {
        kind: 'attachment',
        imageSource: 'generated',
        imageKey: 'chart',
        mediaType: 'image/png',
        name: isEn ? 'Cross-Device Launch Readiness Overview' : '发布跨端协同进度与体验对比',
      },
    },
    {
      id: seed.id + '-result-0',
      turnId: turn0,
      sourceMessageId: seed.id + '-summary-0',
      role: 'assistant',
      phase: 'final_answer',
      text: isEn
        ? 'Synced all active tracks for the Q2 launch:\n\n| Device | Track | Status |\n| --- | --- | --- |\n| Mac · Non-Git Folder | Launch Plan & Competitor Brief | Finalized |\n| Mac Workstation | Frontend Polish & API Sign-Off | Ready |\n| Linux Devbox | Launch Page Latency Investigation | Fixed |'
        : '已同步 Q2 发布各条协同线的最新进展：\n\n| 设备与目录 | 协作线程 | 当前状态 |\n| --- | --- | --- |\n| Mac · 非 Git 目录 | 发布会方案与竞品纪要 | 已定稿 |\n| Mac 工作站 | 前端体验与接口收尾 | 已就绪 |\n| Linux 开发机 | 排查发布页首屏加载与接口延迟 | 已修复 |',
    },
    {
      id: seed.id + '-viz',
      turnId: turn0,
      sourceMessageId: seed.id + '-summary-0',
      role: 'assistant',
      phase: 'final_answer',
      text: '',
      presentation: {
        kind: 'visualization',
        htmlKey: 'report',
        mode: 'regular',
        title: isEn ? 'Q2 Launch Readiness · Interactive Checklist' : 'Q2 发布验收清单 · 交互看板',
      },
    },
  ];

  const turn1Messages: Message[] = [
    {
      id: seed.id + '-ask',
      turnId: turn1,
      role: 'user',
      at: t1Start,
      text: seed.userAsk ?? '',
    },
    {
      id: seed.id + '-result',
      turnId: turn1,
      sourceMessageId: seed.id + '-summary',
      role: 'assistant',
      phase: 'final_answer',
      at: t1End,
      text: seed.intro,
    },
  ];

  return {
    turns: [
      {
        id: turn0,
        status: 'completed',
        startedAt: t0Start,
        completedAt: t0End,
        durationMs: 13_000,
      },
      {
        id: turn1,
        status: 'completed',
        startedAt: t1Start,
        completedAt: t1End,
        durationMs: 14_000,
      },
    ],
    messages: [...turn0Messages, ...turn1Messages],
  };
}

export function createShowcaseDemoSeeds(
  locale: UiLocale,
  devices: {
    mac: ShowcaseDeviceRef;
    linux: ShowcaseDeviceRef;
    bench: ShowcaseDeviceRef;
  },
  atOffset: (offsetMs?: number) => string,
): ShowcaseSessionSeed[] {
  const isEn = locale === 'en';
  const { mac, linux, bench } = devices;
  const leadMeta = createShowcaseLeadSessionMeta(locale);

  const crossDevicePrompt = formatMentionEnvelope(
    isEn
      ? 'Using the latency finding from the Linux devbox, wrap up the launch page polish and align copy with the Launch Plan brief so we are ready for review.'
      : '结合开发机刚定位的接口延迟原因，顺手把发布页体验收尾并和「发布会方案与竞品纪要」对齐，确认没问题就进发布评审。',
    [
      {
        sessionId: 'demo-devbox-agy',
        title: isEn ? 'Trace Launch Page Load & API Latency' : '排查发布页首屏加载与接口延迟',
        agent: 'agy-app',
        deviceName: linux.name,
        cwd: '/workspace/q2-launch-api',
        hasSummary: false,
      },
    ],
  );

  if (isEn) {
    return [
      {
        id: SHOWCASE_NON_GIT_SESSION_ID,
        agent: 'codex',
        title: 'Launch Plan & Competitor Brief (Non-Git Dir)',
        cwd: '/Users/alex/q2-launch-docs',
        device: mac,
        updatedOffsetMs: -5_000,
        intro:
          'Drafted the Q2 launch positioning and competitor comparison in `/Users/alex/q2-launch-docs` (**non-Git folder**).\n\n- **Zero code clutter**: Open **Tools ⌄** in the top bar — Files, Terminal, Preview, and Screen stay ready while **Git automatically hides** outside code repos.\n- **Shared context**: Engineering sessions can reference this brief directly via `@` without copy-pasting.',
        userAsk: 'Organize the Q2 launch story and competitor notes in our plain document folder.',
      },
      {
        id: SHOWCASE_PRIMARY_SESSION_ID,
        agent: 'codex',
        title: 'Frontend Polish & API Sign-Off',
        cwd: '/Users/alex/q2-launch-web',
        device: mac,
        pierMcp: 'read-write',
        rich: true,
        updatedOffsetMs: -10_000,
        intro:
          '**Wrapped up across devices with zero copy-paste.** Pulled the exact root cause directly from the Linux Devbox via `@` mention and aligned copy with the non-Git Launch Plan brief:\n\n- **First-paint speed**: Switched streaming callbacks to flush immediately per chunk — mobile loading feels crisp.\n- **Copy aligned**: Hero talking points match *Launch Plan & Competitor Brief (Non-Git Dir)* verbatim.\n- **Next step**: Switch to **Q2 Launch Coordination · Lead** in the sidebar to sign off the rollout pace, or open **Tools ⌄** above to inspect files and send preview elements to your draft.',
        userAsk: crossDevicePrompt,
      },
      {
        id: leadMeta.id,
        agent: 'claude',
        title: leadMeta.title,
        cwd: '/workspace/q2-launch-hub',
        device: linux,
        pierMcp: 'read-write',
        multiSegment: true,
        updatedOffsetMs: -15_000,
        intro: leadMeta.intro,
      },
      {
        id: 'demo-devbox-agy',
        agent: 'agy-app',
        title: 'Trace Launch Page Load & API Latency',
        cwd: '/workspace/q2-launch-api',
        device: linux,
        pierMcp: 'read-write',
        updatedOffsetMs: -35_000,
        intro:
          'Root cause isolated in `stream-writer.ts`: the response writer waited for a 64KB buffer before flushing, stalling slow mobile links for up to 8s. Flushing each chunk immediately and disabling proxy buffering eliminates the stall.',
        userAsk: 'Investigate why the launch page API occasionally stalls on mobile networks.',
      },
      {
        id: 'demo-devbox-claude',
        agent: 'claude',
        title: 'Cross-Device Sync & Reconnect Check',
        cwd: '/workspace/q2-launch-api',
        device: linux,
        pierMcp: 'read-write',
        activity: { state: 'running', since: atOffset(-45_000) },
        updatedOffsetMs: -45_000,
        intro:
          'Verifying cross-device file sync and automatic reconnect recovery across Mac and Linux. 18 checks passed; running final flaky-network pass.',
      },
      {
        id: 'demo-mac-agy',
        agent: 'agy-app',
        title: 'Mobile Navigation & Touch Polish',
        cwd: '/Users/alex/q2-launch-web',
        device: mac,
        pierMcp: 'read-write',
        activity: { state: 'waiting-approval', since: atOffset(-20_000) },
        updatedOffsetMs: -55_000,
        intro:
          'Finished one-handed mobile navigation, bottom spacing, and cross-device `@` mention picker polish. Waiting for merge approval.',
      },
      {
        id: 'demo-bench-agy',
        agent: 'agy',
        title: 'Pre-Release Regression & Slow-Link Check',
        cwd: '/workspace/q2-launch-qa',
        device: bench,
        pierMcp: 'read-write',
        updatedOffsetMs: -85_000,
        intro:
          'Full pre-release verification passed across desktop and mobile viewports with clean reconnect recovery.',
      },
    ];
  }

  return [
    {
      id: SHOWCASE_NON_GIT_SESSION_ID,
      agent: 'codex',
      title: '发布会方案与竞品纪要（非 Git 目录）',
      cwd: '/Users/alex/q2-launch-docs',
      device: mac,
      updatedOffsetMs: -5_000,
      intro:
        '已在普通文档目录 `/Users/alex/q2-launch-docs`（**非 Git 仓库**）整理完 Q2 发布会主线与竞品对比纪要：\n\n- **非代码目录零噪音**：点右上角「**工具 ⌄**」可见文件、终端、预览、屏幕正常可用，**Git 工具已自动隐藏**，写方案不被代码界面打扰；\n- **研发直接引用**：前端与接口会话可直接 `@` 引用本纪要核对卖点，全程无需手动复制粘贴。',
      userAsk: '在普通文档目录整理 Q2 发布会方案要点与竞品对比纪要。',
    },
    {
      id: SHOWCASE_PRIMARY_SESSION_ID,
      agent: 'codex',
      title: '前端体验与接口收尾',
      cwd: '/Users/alex/q2-launch-web',
      device: mac,
      pierMcp: 'read-write',
      rich: true,
      updatedOffsetMs: -10_000,
      intro:
        '**已直接承接 Linux 开发机的排查上下文完成收尾，全程零复制粘贴。** 通过跨设备 `@` 引用拿到接口延迟根因后，已同步完成前端修复与文案对齐：\n\n- **首屏体验收尾**：发布页改为按块即时输出，弱网等待时间减半、滚动流畅；\n- **卖点口径对齐**：文案已与侧栏「发布会方案与竞品纪要（非 Git 目录）」核对一致；\n- **下一步**：可点左侧「**Q2 发布协同 · 主控**」一键拍板上线节奏，或点右上角「**工具 ⌄**」直接看文件与实时页面预览。',
      userAsk: crossDevicePrompt,
    },
    {
      id: leadMeta.id,
      agent: 'claude',
      title: leadMeta.title,
      cwd: '/workspace/q2-launch-hub',
      device: linux,
      pierMcp: 'read-write',
      multiSegment: true,
      updatedOffsetMs: -15_000,
      intro: leadMeta.intro,
    },
    {
      id: 'demo-devbox-agy',
      agent: 'agy-app',
      title: '排查发布页首屏加载与接口延迟',
      cwd: '/workspace/q2-launch-api',
      device: linux,
      pierMcp: 'read-write',
      updatedOffsetMs: -35_000,
      intro:
        '根因已定位：`stream-writer.ts` 之前要等缓冲攒满 64KB 才输出，导致弱网下首屏停顿 8 秒；改为按块即时输出并关闭上游缓冲后，首字节响应立刻恢复流畅。',
      userAsk: '在开发机排查发布页接口在弱网环境下偶发首屏卡顿的原因。',
    },
    {
      id: 'demo-devbox-claude',
      agent: 'claude',
      title: '跨设备文件同步与断线重连回归',
      cwd: '/workspace/q2-launch-api',
      device: linux,
      pierMcp: 'read-write',
      activity: { state: 'running', since: atOffset(-45_000) },
      updatedOffsetMs: -45_000,
      intro: '正在核验 Mac 与 Linux 之间的文件同步和断线补读恢复，18 项核心校验已通过。',
    },
    {
      id: 'demo-mac-agy',
      agent: 'agy-app',
      title: '移动端单手操作与导航细节打磨',
      cwd: '/Users/alex/q2-launch-web',
      device: mac,
      pierMcp: 'read-write',
      activity: { state: 'waiting-approval', since: atOffset(-20_000) },
      updatedOffsetMs: -55_000,
      intro: '已完成移动端单手导航、列表底部留白与跨设备 `@` 提及弹窗优化，等待放行合并。',
    },
    {
      id: 'demo-bench-agy',
      agent: 'agy',
      title: '发布前全量回归与弱网体验核验',
      cwd: '/workspace/q2-launch-qa',
      device: bench,
      pierMcp: 'read-write',
      updatedOffsetMs: -85_000,
      intro: '桌面端与移动端全量回归校验通过，弱网断线后自动补读零丢消息。',
    },
  ];
}

export function drawShowcaseProgressChart(ctx: CanvasRenderingContext2D, isEn: boolean): void {
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 360, 196);
  ctx.fillStyle = '#0f172a';
  ctx.font = '600 14px Inter, system-ui';
  ctx.fillText(isEn ? 'Q2 Launch First-Paint Experience' : 'Q2 发布页首屏加载体验对比', 20, 30);
  ctx.font = '12px Inter, system-ui';
  const rows = isEn
    ? [
        { label: 'Before Fix', value: 74, text: 'Buffered wait', color: '#94a3b8' },
        { label: 'After Fix', value: 42, text: 'Fast (-43%)', color: '#2563eb' },
      ]
    : [
        { label: '优化前基线', value: 74, text: '等待整包缓冲', color: '#94a3b8' },
        { label: '按块即时输出', value: 42, text: '首屏提速 43%', color: '#2563eb' },
      ];
  rows.forEach((row, index) => {
    const y = 64 + 54 * index;
    ctx.fillStyle = '#334155';
    ctx.fillText(row.label, 20, y + 14);
    ctx.fillStyle = row.color;
    ctx.fillRect(118, y, row.value * 2.1, 20);
    ctx.fillStyle = '#0f172a';
    ctx.fillText(row.text, 126 + row.value * 2.1, y + 14);
  });
}
