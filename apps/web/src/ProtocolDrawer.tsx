import { useState } from 'react';
import { Icon } from './Icon.tsx';
import { useLocale, type UiLocale } from './i18n.tsx';
import type { WorkspaceView } from './orchestration.ts';

type ProtocolSnippet = {
  title: string;
  subtitle: string;
  primitives: string[];
  mcpTools: string[];
  code: string;
};

const snippetsByLocale: Record<UiLocale, Record<WorkspaceView, ProtocolSnippet>> = {
  zh: {
    console: {
      title: '跨设备上下文直供与多会话工作台 · 底座原语映射',
      subtitle:
        '跨设备 @session 提及传递上下文、千级多设备目录、SSE 实时流、原位续聊与单会话分享。',
      primitives: [
        'SessionMention (@session 跨机提及)',
        'GET /api/sessions (ETag 304)',
        'GET /api/events (SSE)',
        'POST /api/sessions/:id/messages',
        'POST /api/sessions/:id/shares',
        'POST /api/shares/:shareId/login',
        '@ai-pier/sdk',
        '@ai-pier/react · MessageFlow',
        '@ai-pier/vue · MessageFlow',
      ],
      mcpTools: ['workspace_devices', 'sessions_find', 'session_read', 'session_send'],
      code: `import { PierClient } from '@ai-pier/sdk';

// 1. 直接连接本机或汇聚中心，不依赖本样板间 UI
const client = new PierClient({ baseUrl, token });

// 2. 在 Mac 的 Codex 会话里直接 @ 开发机上的 Agy 会话传递上下文
await client.send(macCodexSessionId, '按开发机上刚定位的根因修复超时问题', crypto.randomUUID(), {
  mentions: [{ sessionId: devboxAgySessionId, mode: 'auto' }],
});`,
    },
    mesh: {
      title: '全会话网状协作（Mesh）· 底座原语映射',
      subtitle: '打破孤立会话：任意设备、任意运行时之间自由发现、互查上下文与跨模型 Review。',
      primitives: [
        'POST /api/agent-tools',
        'GET /api/sessions/search',
        'GET /api/sessions/:id/conversation',
        'POST /api/sessions/:id/messages (text + images)',
      ],
      mcpTools: [
        'workspace_devices',
        'sessions_find',
        'session_read',
        'session_send',
        'operation_get',
      ],
      code: `// 任意 Agent 或你自建的调度平台，只需同一组开放原语即可织网：
const { sessions } = await client.findWorkspaceSessions('网关超时');
const ctx = await client.callAgentTool('session_read', {
  sessionId: sessions[0].id,
  turns: 3,
});

// 跨设备向另一台机器上的 Claude / Codex / Agy 发送上下文或截图做交叉 Review
await client.callAgentTool('session_send', {
  sessionId: reviewerSessionId,
  text: '请基于上述上下文核查是否存在竞态风险并给出修补建议。',
  requestId: crypto.randomUUID(),
});`,
    },
  },
  en: {
    console: {
      title: 'Cross-Device @Context & Console · Underlying Primitives',
      subtitle:
        'Cross-device @session mentions, 1,000+ federated session catalog, live SSE streams, in-place continuation, and isolated single-session sharing.',
      primitives: [
        'SessionMention (Cross-Device @)',
        'GET /api/sessions (ETag 304)',
        'GET /api/events (SSE)',
        'POST /api/sessions/:id/messages',
        'POST /api/sessions/:id/shares',
        'POST /api/shares/:shareId/login',
        '@ai-pier/sdk',
        '@ai-pier/react · MessageFlow',
        '@ai-pier/vue · MessageFlow',
      ],
      mcpTools: ['workspace_devices', 'sessions_find', 'session_read', 'session_send'],
      code: `import { PierClient } from '@ai-pier/sdk';

// 1. Connect directly to your local daemon or multi-device Hub — no UI lock-in
const client = new PierClient({ baseUrl, token });

// 2. @mention a Linux devbox Agy session directly from a Mac Codex session
await client.send(
  macCodexSessionId,
  'Fix the streaming flush timeout using the root cause found on the devbox.',
  crypto.randomUUID(),
  { mentions: [{ sessionId: devboxAgySessionId, mode: 'auto' }] },
);`,
    },
    mesh: {
      title: 'All-to-All Mesh Collaboration · Underlying Primitives',
      subtitle:
        'Break session silos: discover peers across devices & runtimes, pull compact session_read digests, and trigger cross-model reviews.',
      primitives: [
        'POST /api/agent-tools',
        'GET /api/sessions/search',
        'GET /api/sessions/:id/conversation',
        'POST /api/sessions/:id/messages (text + images)',
      ],
      mcpTools: [
        'workspace_devices',
        'sessions_find',
        'session_read',
        'session_send',
        'operation_get',
      ],
      code: `// Any Agent or custom orchestrator can weave a mesh using the same open primitives:
const { sessions } = await client.findWorkspaceSessions('gateway timeout');
const ctx = await client.callAgentTool('session_read', {
  sessionId: sessions[0].id,
  turns: 3,
});

// Send context or local screenshots to Claude / Codex / Agy on another machine
await client.callAgentTool('session_send', {
  sessionId: reviewerSessionId,
  text: 'Review the latest context for race conditions and suggest a fix.',
  requestId: crypto.randomUUID(),
});`,
    },
  },
};

export function ProtocolDrawer({ view, onClose }: { view: WorkspaceView; onClose(): void }) {
  const { locale, isEn } = useLocale();
  const [copied, setCopied] = useState(false);
  const spec = snippetsByLocale[locale][view];

  return (
    <div
      className="drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="protocol-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? 'Open Capability Substrate' : '开放能力底座'}
      >
        <div className="slide-drawer-bar">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
            <Icon name="code" size={15} />
            <span>
              {isEn ? 'Open Substrate · Architecture X-Ray' : '开放能力底座 · 样板间透视'}
            </span>
          </span>
          <button
            type="button"
            className="icon-button"
            aria-label={isEn ? 'Close' : '关闭'}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="protocol-body">
          <div className="protocol-callout">
            {isEn ? (
              <>
                <strong>Design Philosophy: Open Substrate First, Replaceable Showcase</strong>
                <br />
                Both the Console and Mesh views you see here are built entirely on public HTTP/SSE
                contracts, <code>@ai-pier/sdk</code>, and standard MCP tools. Reuse any component or{' '}
                <strong>discard this built-in UI completely</strong> to build your own Agent command
                platform on top of the same substrate.
              </>
            ) : (
              <>
                <strong>设计初心：能力底座开放，样板间可拆可换</strong>
                <br />
                当前看到的「跨设备会话工作台」与「网状协作」全部构建在公开的 HTTP/SSE 契约、
                <code>@ai-pier/sdk</code> 与标准 MCP 工具之上。你可以直接复用局部组件，也可以
                <strong>完全丢弃这套自带界面</strong>，基于同一套底座搭建属于自己的 Agent
                指挥作战平台。
              </>
            )}
          </div>

          <div className="protocol-card">
            <h4>{spec.title}</h4>
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)' }}>{spec.subtitle}</p>
            <div className="protocol-tags">
              {spec.primitives.map((item) => (
                <span className="protocol-tag" key={item}>
                  {item}
                </span>
              ))}
            </div>
          </div>

          <div className="protocol-card">
            <h4>
              {isEn
                ? 'Standard MCP Tools (Agent-Callable)'
                : '标准 MCP 协作工具（供 Agent 自主调用）'}
            </h4>
            <div className="protocol-tags">
              {spec.mcpTools.map((tool) => (
                <span className="protocol-tag" key={tool}>
                  mcp:{tool}
                </span>
              ))}
            </div>
          </div>

          <div className="protocol-card">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <h4>{isEn ? 'Minimal SDK Snippet' : '最小集成代码参考'}</h4>
              <button
                type="button"
                className="btn"
                style={{ height: 24, padding: '0 8px', fontSize: 11.5 }}
                onClick={() => {
                  void navigator.clipboard?.writeText(spec.code).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1600);
                  });
                }}
              >
                <Icon name="copy" size={12} />
                <span>
                  {copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy Code' : '复制代码'}
                </span>
              </button>
            </div>
            <pre className="protocol-code">
              <code>{spec.code}</code>
            </pre>
          </div>
        </div>
      </aside>
    </div>
  );
}
