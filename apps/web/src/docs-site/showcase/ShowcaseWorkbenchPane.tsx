import { useState } from 'react';
import type { PierSidePaneContext } from '@ai-pier/core/plugin';
import { SHOWCASE_NON_GIT_SESSION_ID } from './showcase-scenarios.ts';

interface MockFileNode {
  path: string;
  name: string;
  dir: string;
  lang: string;
  content: string;
}

const gitRepoFiles: readonly MockFileNode[] = [
  {
    path: 'src/stream-writer.ts',
    name: 'stream-writer.ts',
    dir: 'src/',
    lang: 'typescript',
    content: `export class ChunkStreamWriter {
  private readonly encoder = new TextEncoder();

  constructor(private readonly res: WritableStreamDefaultWriter<Uint8Array>) {}

  async writeChunk(event: string, payload: unknown): Promise<void> {
    const frame = \`event: \${event}\\ndata: \${JSON.stringify(payload)}\\n\\n\`;
    // Flush immediately per chunk instead of waiting for 64KB buffer threshold
    await this.res.write(this.encoder.encode(frame));
  }
}`,
  },
  {
    path: 'src/route.ts',
    name: 'route.ts',
    dir: 'src/',
    lang: 'typescript',
    content: `export const callbackHeaders = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
} as const;`,
  },
  {
    path: 'benchmarks/p99-summary.json',
    name: 'p99-summary.json',
    dir: 'benchmarks/',
    lang: 'json',
    content: `{
  "baselineP99Ms": 74,
  "fixedP99Ms": 42,
  "improvementPct": -43.2,
  "concurrentSessions": 1005,
  "throughputReqPerSec": 1280
}`,
  },
];

const scratchNotesFiles: readonly MockFileNode[] = [
  {
    path: 'launch-plan.md',
    name: 'launch-plan.md',
    dir: './',
    lang: 'markdown',
    content: `# Q2 Launch Plan & Positioning (Non-Git Folder)

- [x] Finalize 3 core story pillars & competitor comparison table
- [x] Confirm Git tools stay hidden automatically in non-code folders
- [ ] Sync final hero copy with the frontend polish session`,
  },
  {
    path: 'competitor-brief.md',
    name: 'competitor-brief.md',
    dir: './',
    lang: 'markdown',
    content: `Directory: /Users/alex/q2-launch-docs
This is a plain document folder with no .git directory.
Git tools stay hidden automatically so planning and writing remain distraction-free.`,
  },
];

export function ShowcaseFilesPane({ ctx }: { ctx: PierSidePaneContext }) {
  const isEn = ctx.locale === 'en';
  const files = ctx.sessionId === SHOWCASE_NON_GIT_SESSION_ID ? scratchNotesFiles : gitRepoFiles;
  const [selectedPath, setSelectedPath] = useState(files[0].path);
  const [quoted, setQuoted] = useState(false);
  const active = files.find((f) => f.path === selectedPath) ?? files[0];

  const quoteToComposer = async () => {
    await ctx.appendComposerContext({
      text: isEn
        ? `Please review \`${active.path}\`:\n\`\`\`${active.lang}\n${active.content}\n\`\`\``
        : `请结合 \`${active.path}\` 核对实现：\n\`\`\`${active.lang}\n${active.content}\n\`\`\``,
      focus: true,
    });
    setQuoted(true);
    setTimeout(() => setQuoted(false), 1800);
  };

  return (
    <div className="sc-wb-pane" data-testid="showcase-pane-files">
      <div className="sc-wb-bar">
        <span className="sc-wb-meta">{ctx.cwd || '/workspace/payment-gateway'}</span>
        <button type="button" className="btn sc-wb-mini-btn" onClick={() => void quoteToComposer()}>
          {quoted
            ? isEn
              ? 'Quoted to draft'
              : '已引用到草稿'
            : isEn
              ? 'Quote to draft'
              : '引用到输入框'}
        </button>
      </div>
      <div className="sc-files-split">
        <aside className="sc-file-tree" aria-label={isEn ? 'Workspace files' : '工作区文件树'}>
          {files.map((item) => (
            <button
              key={item.path}
              type="button"
              className={'sc-file-node' + (item.path === active.path ? ' is-active' : '')}
              onClick={() => setSelectedPath(item.path)}
            >
              <span className="sc-file-dir">{item.dir}</span>
              <span className="sc-file-name">{item.name}</span>
            </button>
          ))}
        </aside>
        <div className="sc-file-preview">
          <div className="sc-file-preview-head">
            <code>{active.path}</code>
            <span>{active.lang}</span>
          </div>
          <pre className="sc-code-block">
            <code>{active.content}</code>
          </pre>
        </div>
      </div>
    </div>
  );
}

interface DiffCard {
  path: string;
  added: number;
  removed: number;
  hunks: readonly { type: 'ctx' | 'del' | 'add'; line: string }[];
}

const mockDiffs: readonly DiffCard[] = [
  {
    path: 'src/stream-writer.ts',
    added: 4,
    removed: 2,
    hunks: [
      { type: 'ctx', line: '  async writeChunk(event: string, payload: unknown) {' },
      { type: 'del', line: '-   this.buffer.push(encodeFrame(event, payload));' },
      { type: 'del', line: '-   if (this.bufferedBytes >= 65536) await this.flush();' },
      { type: 'add', line: '+   const frame = encodeFrame(event, payload);' },
      { type: 'add', line: '+   // Flush per chunk to eliminate 8.2s TTFB stall' },
      { type: 'add', line: '+   await this.res.write(frame);' },
      { type: 'ctx', line: '  }' },
    ],
  },
  {
    path: 'src/route.ts',
    added: 2,
    removed: 0,
    hunks: [
      { type: 'ctx', line: 'export const callbackHeaders = {' },
      { type: 'ctx', line: "  'Content-Type': 'text/event-stream; charset=utf-8'," },
      { type: 'add', line: "+ 'Cache-Control': 'no-cache, no-transform'," },
      { type: 'add', line: "+ 'X-Accel-Buffering': 'no'," },
      { type: 'ctx', line: '} as const;' },
    ],
  },
];

export function ShowcaseGitPane({ ctx }: { ctx: PierSidePaneContext }) {
  const isEn = ctx.locale === 'en';
  const [commented, setCommented] = useState('');

  const sendReviewNote = async (filePath: string) => {
    await ctx.appendComposerContext({
      text: isEn
        ? `[Git Review · ${filePath}] Looks clean — please confirm backpressure handling when res.write() slows down.`
        : `[Git 评审 · ${filePath}] 改动清晰，请补充确认下游消费变慢时的背压处理。`,
      focus: true,
    });
    setCommented(filePath);
    setTimeout(() => setCommented(''), 1800);
  };

  return (
    <div className="sc-wb-pane" data-testid="showcase-pane-git">
      <div className="sc-wb-bar">
        <span className="sc-git-branch">feat/streaming-flush</span>
        <span className="sc-wb-meta">{isEn ? '2 files · +6 -2' : '2 个变更文件 · +6 -2'}</span>
      </div>
      <div className="sc-diff-list">
        {mockDiffs.map((diff) => (
          <article className="sc-diff-card" key={diff.path}>
            <header className="sc-diff-card-head">
              <code>{diff.path}</code>
              <span className="sc-diff-stats">
                <span className="is-add">+{diff.added}</span>
                <span className="is-del">-{diff.removed}</span>
              </span>
              <button
                type="button"
                className="btn sc-wb-mini-btn"
                onClick={() => void sendReviewNote(diff.path)}
              >
                {commented === diff.path
                  ? isEn
                    ? 'Sent to draft'
                    : '已回传评审'
                  : isEn
                    ? 'Comment'
                    : '添加批注'}
              </button>
            </header>
            <pre className="sc-diff-body">
              {diff.hunks.map((row, idx) => (
                <div key={idx} className={'sc-diff-line is-' + row.type}>
                  {row.line}
                </div>
              ))}
            </pre>
          </article>
        ))}
      </div>
    </div>
  );
}

const presetTermOutputs: Record<string, string> = {
  'git status':
    'On branch feat/streaming-flush\nChanges not staged for commit:\n  modified:   src/stream-writer.ts\n  modified:   src/route.ts',
  'pnpm test':
    '✔ chunked SSE flushes first byte under 50ms (18ms)\n✔ Last-Event-ID resync replays missed frames (24ms)\nℹ pass 18 · fail 0 · P99=42ms',
  'pier status':
    'Hub: Center Hub (online)\nPaired Nodes: Mac Workstation (online), Linux Devbox (online), Load-Test Node (online)\nRuntimes: codex, claude, agy-app, agy',
};

export function ShowcaseTerminalPane({ ctx }: { ctx: PierSidePaneContext }) {
  const isEn = ctx.locale === 'en';
  const [lines, setLines] = useState<string[]>([
    `$ pwd\n${ctx.cwd || '/Users/dev/payment-gateway'}`,
    `$ pier status\n${presetTermOutputs['pier status']}`,
  ]);
  const [cmdInput, setCmdInput] = useState('');

  const runCmd = (raw: string) => {
    const cmd = raw.trim();
    if (!cmd) return;
    const reply =
      presetTermOutputs[cmd] ??
      (isEn
        ? `[simulated remote PTY] executed: ${cmd} (exit 0)`
        : `[远端模拟终端] 已执行：${cmd}（退出码 0）`);
    setLines((prev) => [...prev, `$ ${cmd}\n${reply}`]);
    setCmdInput('');
  };

  return (
    <div className="sc-wb-pane" data-testid="showcase-pane-terminal">
      <div className="sc-wb-bar">
        <span className="sc-wb-meta">
          {isEn ? 'Remote PTY · Connected' : '远端交互终端 · 已连接'}
        </span>
        <div className="sc-term-quick">
          {Object.keys(presetTermOutputs).map((cmd) => (
            <button key={cmd} type="button" className="sc-chip-btn" onClick={() => runCmd(cmd)}>
              {cmd}
            </button>
          ))}
        </div>
      </div>
      <pre className="sc-term-output">{lines.join('\n\n')}</pre>
      <form
        className="sc-term-input-row"
        onSubmit={(e) => {
          e.preventDefault();
          runCmd(cmdInput);
        }}
      >
        <span className="sc-term-prompt">$</span>
        <input
          type="text"
          value={cmdInput}
          onChange={(e) => setCmdInput(e.target.value)}
          placeholder={isEn ? 'Run simulated remote command…' : '输入演示命令并回车…'}
          aria-label={isEn ? 'Simulated terminal input' : '模拟终端输入'}
        />
        <button type="submit" className="btn sc-wb-mini-btn">
          {isEn ? 'Run' : '执行'}
        </button>
      </form>
    </div>
  );
}

interface PreviewTarget {
  id: string;
  selector: string;
  labelZh: string;
  labelEn: string;
  detailZh: string;
  detailEn: string;
}

const previewTargets: readonly PreviewTarget[] = [
  {
    id: 'cta',
    selector: 'button[data-testid="checkout-submit"]',
    labelZh: '结算提交按钮 · CTA',
    labelEn: 'Checkout Submit CTA',
    detailZh: '首字节超时提示前缺少 loading 禁用态',
    detailEn: 'Missing disabled loading state during first-byte flush',
  },
  {
    id: 'kpi',
    selector: 'section.latency-kpi-card',
    labelZh: 'P99 延迟指标卡 · 42 ms',
    labelEn: 'P99 Latency KPI Card · 42 ms',
    detailZh: '当前流式首字节 P99=42ms（优化前 74ms）',
    detailEn: 'Current streaming TTFB P99=42ms (down from 74ms)',
  },
  {
    id: 'badge',
    selector: 'span.stream-status-pill',
    labelZh: '流式回调状态徽章',
    labelEn: 'Streaming Status Pill',
    detailZh: '断线重连后自动恢复 Last-Event-ID 游标',
    detailEn: 'Resumes Last-Event-ID cursor cleanly after reconnect',
  },
];

export function ShowcasePreviewPane({ ctx }: { ctx: PierSidePaneContext }) {
  const isEn = ctx.locale === 'en';
  const [inspectMode, setInspectMode] = useState(true);
  const [pickedId, setPickedId] = useState('');

  const handleSelectElement = async (target: PreviewTarget) => {
    setPickedId(target.id);
    const label = isEn ? target.labelEn : target.labelZh;
    const detail = isEn ? target.detailEn : target.detailZh;
    await ctx.appendComposerContext({
      text: isEn
        ? `[Preview Element] ${label} (\`${target.selector}\`) — ${detail}`
        : `[预览选中元素] ${label}（\`${target.selector}\`）— ${detail}`,
      focus: true,
    });
  };

  return (
    <div className="sc-wb-pane" data-testid="showcase-pane-preview">
      <div className="sc-wb-bar">
        <code className="sc-preview-url">http://127.0.0.1:5173/checkout</code>
        <button
          type="button"
          className={'sc-chip-btn' + (inspectMode ? ' is-active' : '')}
          aria-pressed={inspectMode}
          onClick={() => setInspectMode((v) => !v)}
        >
          {isEn ? 'Select Element → Draft' : '选中元素回传草稿'}
        </button>
      </div>
      <div className="sc-preview-stage">
        <p className="sc-preview-hint">
          {inspectMode
            ? isEn
              ? 'Click any preview block below to send its selector & context directly into the Composer draft.'
              : '点击下方任意预览元素，直接把选择器与上下文回传到输入框草稿。'
            : isEn
              ? 'Enable “Select Element → Draft” above to capture element context.'
              : '开启上方「选中元素回传草稿」后，点击页面块即可回填草稿。'}
        </p>
        <div className="sc-preview-mock-app">
          {previewTargets.map((target) => {
            const active = pickedId === target.id;
            return (
              <button
                key={target.id}
                type="button"
                data-testid={'preview-el-' + target.id}
                disabled={!inspectMode}
                className={'sc-preview-el' + (active ? ' is-picked' : '')}
                onClick={() => void handleSelectElement(target)}
              >
                <div className="sc-preview-el-head">
                  <strong>{isEn ? target.labelEn : target.labelZh}</strong>
                  <code>{target.selector}</code>
                </div>
                <span>{isEn ? target.detailEn : target.detailZh}</span>
              </button>
            );
          })}
        </div>
        {pickedId && (
          <div className="sc-preview-toast" role="status" data-testid="preview-draft-sent">
            {isEn
              ? 'Element context appended to the Composer draft.'
              : '已将选中元素上下文回传至输入框草稿。'}
          </div>
        )}
      </div>
    </div>
  );
}

export function ShowcaseScreenPane({ ctx }: { ctx: PierSidePaneContext }) {
  const isEn = ctx.locale === 'en';
  const [frameSeq, setFrameSeq] = useState(1);
  const [captured, setCaptured] = useState(false);

  const quoteScreen = async () => {
    await ctx.appendComposerContext({
      text: isEn
        ? `[Remote Screen Snapshot #${frameSeq}] Read-only desktop frame (1440×900 · VNC loopback) from remote workspace.`
        : `[远端桌面快照 #${frameSeq}] 来自远端设备的只读桌面画面（1440×900 · VNC 环回）。`,
      focus: true,
    });
    setCaptured(true);
    setTimeout(() => setCaptured(false), 1800);
  };

  return (
    <div className="sc-wb-pane" data-testid="showcase-pane-screen">
      <div className="sc-wb-bar">
        <span className="sc-screen-badge">
          {isEn ? 'Read-only Desktop · VNC' : '只读桌面预览 · VNC'}
        </span>
        <div className="sc-term-quick">
          <button
            type="button"
            className="btn sc-wb-mini-btn"
            onClick={() => setFrameSeq((n) => n + 1)}
          >
            {isEn ? 'Refresh' : '刷新画面'}
          </button>
          <button type="button" className="btn sc-wb-mini-btn" onClick={() => void quoteScreen()}>
            {captured ? (isEn ? 'Quoted' : '已引用') : isEn ? 'Quote Snapshot' : '引用快照'}
          </button>
        </div>
      </div>
      <div className="sc-screen-viewport">
        <div className="sc-screen-desktop">
          <div className="sc-screen-menubar">
            <span>Mac Workstation · 1440×900</span>
            <span>Frame #{frameSeq} · 18 ms</span>
          </div>
          <div className="sc-screen-windows">
            <div className="sc-screen-win">
              <div className="sc-screen-win-bar">
                <i />
                <i />
                <i />
                <span>Editor — stream-writer.ts</span>
              </div>
              <div className="sc-screen-win-body">
                <code>await this.res.write(frame); // TTFB 42ms</code>
                <div className="sc-screen-bars">
                  <span style={{ width: '82%' }} />
                  <span style={{ width: '58%' }} />
                  <span style={{ width: '68%' }} />
                </div>
              </div>
            </div>
            <div className="sc-screen-win">
              <div className="sc-screen-win-bar">
                <i />
                <i />
                <i />
                <span>Load Test · 1,280 req/s</span>
              </div>
              <div className="sc-screen-win-body">
                <div className="sc-screen-kpi">P99 42 ms · 0 errors</div>
                <div className="sc-screen-bars">
                  <span style={{ width: '44%' }} />
                  <span style={{ width: '90%' }} />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
