import { useState } from 'react';
import { Icon } from './Icon.tsx';
import { useLocale, type UiLocale } from './i18n.tsx';

type ProtocolSnippet = {
  title: string;
  subtitle: string;
  primitives: string[];
  mcpTools: string[];
  code: string;
};

const snippetsByLocale: Record<UiLocale, ProtocolSnippet> = {
  zh: {
    title: 'AI Pier v0.16 · 开放能力底座原语映射',
    subtitle:
      '跨设备 @session 提及、PierPlugin v1 全栈插件（SidePane / WorkspaceView / watchVisibility）、默认代理网关、SSE 实时流与单会话分享。',
    primitives: [
      'SessionMention (@session 跨机提及)',
      'PierPlugin v1 (SidePane / WorkspaceView / CLI / Skill)',
      'GET /api/sessions (ETag 304)',
      'GET /api/events (SSE)',
      'PUT /api/providers/defaults/:wireApi',
      'GET /api/plugin-management',
      '@ai-pier/sdk',
      '@ai-pier/react · MessageFlow',
      '@ai-pier/vue · MessageFlow',
    ],
    mcpTools: [
      'workspace_devices',
      'sessions_find',
      'session_read',
      'session_send',
      'workspace_session_create',
      'operation_get',
    ],
    code: `import { PierClient } from '@ai-pier/sdk';

// 1. 直接连接本机或汇聚中心，不依赖自带界面
const client = new PierClient({ baseUrl, token });

// 2. 在 Mac 的 Codex 会话里直接 @ 开发机上的 Agy 会话传递上下文
await client.send(macCodexSessionId, '按开发机上刚定位的根因修复超时问题', crypto.randomUUID(), {
  mentions: [{ sessionId: devboxAgySessionId, mode: 'auto' }],
});`,
  },
  en: {
    title: 'AI Pier v0.16 · Open Capability Substrate Primitives',
    subtitle:
      'Cross-device @session mentions, PierPlugin v1 full-stack plugins (SidePane / WorkspaceView / watchVisibility), per-protocol default gateways, SSE resync, and isolated sharing.',
    primitives: [
      'SessionMention (Cross-Device @)',
      'PierPlugin v1 (SidePane / WorkspaceView / CLI / Skill)',
      'GET /api/sessions (ETag 304)',
      'GET /api/events (SSE)',
      'PUT /api/providers/defaults/:wireApi',
      'GET /api/plugin-management',
      '@ai-pier/sdk',
      '@ai-pier/react · MessageFlow',
      '@ai-pier/vue · MessageFlow',
    ],
    mcpTools: [
      'workspace_devices',
      'sessions_find',
      'session_read',
      'session_send',
      'workspace_session_create',
      'operation_get',
    ],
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
};

export function ProtocolDrawer({ onClose }: { onClose(): void }) {
  const { locale, isEn } = useLocale();
  const [copied, setCopied] = useState(false);
  const spec = snippetsByLocale[locale];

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
                <strong>Design Philosophy: Open Substrate First, Modular Plugins</strong>
                <br />
                Everything in this v0.16 workspace — console, side workbench tools, scheduled
                automations, usage analytics, and pluggable extensions — runs on public HTTP/SSE
                contracts, <code>@ai-pier/sdk</code>, and <code>PierPlugin v1</code>. Reuse
                individual pieces or <strong>build your own Agent UI</strong> on top of the same
                substrate.
              </>
            ) : (
              <>
                <strong>设计初心：能力底座开放，插件与界面可拆可换</strong>
                <br />
                当前 v0.16
                样板间呈现的跨设备工作台、右侧文件/Git/终端/预览/屏幕工作台、定时任务、用量统计与插件管理，全部建立在公开
                HTTP/SSE 契约、<code>@ai-pier/sdk</code> 与 <code>PierPlugin v1</code>{' '}
                之上，支持按需复用或<strong>完全自建界面</strong>。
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
