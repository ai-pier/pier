import { Icon, type IconName } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { ArchViewId } from './arch-types.ts';
import type { DocSlug } from './catalog.ts';

interface PhilosophyPillar {
  readonly id: string;
  readonly icon: IconName;
  readonly tag: Record<UiLocale, string>;
  readonly title: Record<UiLocale, string>;
  readonly body: Record<UiLocale, string>;
  readonly anchor: string;
}

const PHILOSOPHY_PILLARS: readonly PhilosophyPillar[] = [
  {
    id: 'passthrough',
    icon: 'shield',
    tag: { zh: '0 字节注入', en: '0 B Injection' },
    title: {
      zh: '日常对话与归类严格 0 注入',
      en: 'Strictly 0 B on Standalone & Organize',
    },
    body: {
      zh: '独立原生会话与事项默认归组（organize）一字节不写入上下文，消息原样直达 Codex / Claude Code / Agy，实测 Prompt Cache 读命中稳居 95.1%–96.7%。',
      en: 'Standalone sessions and default Matter organize bindings add zero bytes to context — prompts pass verbatim to Codex, Claude Code, and Agy with 95.1%–96.7% measured KV-Cache hit rates.',
    },
    anchor: 'passthrough · organize = 0 B',
  },
  {
    id: 'callbacks',
    icon: 'refresh',
    tag: { zh: '事件驱动回调', en: 'Event-Driven Callbacks' },
    title: {
      zh: '外置状态机驱动自动回调',
      en: 'Control-Plane State Machine Callbacks',
    },
    body: {
      zh: '托管任务状态持久化在独立 matters.sqlite；守护进程直接监听原生运行时 idle / 审批 / 异常与 stallTimeoutMs 看门狗，按 callbackBatchWindowMs 合批推送回执给主控，子会话无需背诵回调指令，主控无需轮询。',
      en: 'Delegations live in isolated matters.sqlite. The daemon observes real native idle, approval, failure, and stallTimeoutMs events and coalesces receipts inside callbackBatchWindowMs — zero callback prompt coaching, zero polling.',
    },
    anchor: 'matters.sqlite · callbackBatchWindowMs · stallTimeoutMs',
  },
  {
    id: 'collaboration',
    icon: 'network',
    tag: { zh: '按需拉取协作', en: 'Pull-First Collaboration' },
    title: {
      zh: '一次性指针 + 共享记忆按需拉取',
      en: 'One-Time Pointer & Pull-First Memory',
    },
    body: {
      zh: '仅显式协作（collaborate）首轮附一条极简 <pier-matter> 角色与记忆键指针，完整记忆与进度由 Agent 按需调用 matter_context / session_read 拉取；跨会话 @mention 显式可选 auto / reference / summary。',
      en: 'Opt-in collaborate threads receive a single compact <pier-matter> role & key index on turn 1; agents pull shared memory or peer threads via matter_context / session_read, while @mention stays explicit (auto / reference / summary).',
    },
    anchor: '<pier-matter> · matter_context · @mention',
  },
];

export function ZeroIntrusionSection({
  locale,
  isEn,
  onNavigateDoc,
  onNavigateArchitecture,
}: {
  locale: UiLocale;
  isEn: boolean;
  onNavigateDoc: (slug: DocSlug) => void;
  onNavigateArchitecture?: (tab?: ArchViewId) => void;
}) {
  const handleOpenArch = () => {
    if (onNavigateArchitecture) {
      onNavigateArchitecture('intrusion');
      return;
    }
    window.location.hash = '#architecture/intrusion';
  };

  return (
    <div className="philosophy-panel" data-testid="zero-intrusion-philosophy">
      <div className="philosophy-panel-head">
        <div className="philosophy-panel-copy">
          <span className="philosophy-kicker">
            {isEn
              ? 'Design Philosophy · Control Plane vs. Context Plane'
              : '核心理念 · 控制面与上下文面分离'}
          </span>
          <h3>
            {isEn
              ? 'How AI Pier Delivers Callbacks & Multi-Agent Collaboration Without Prompt Injection'
              : '不往会话偷偷塞 Prompt，如何做到自动回调、多 Agent 协作与共享记忆？'}
          </h3>
          <p>
            {isEn
              ? 'Orchestration state, runtime event listeners, queued delivery, approvals, and plugin storage run outside your conversation context — keeping native reasoning pure and every official plugin cleanly removable.'
              : 'AI Pier 把状态机、事件监听、排队发送、审批路由与插件存储全部留在守护进程控制面，把上下文窗口完整还给你的代码与模型推理。'}
          </p>
        </div>
        <div className="philosophy-panel-actions">
          <button
            type="button"
            className="btn btn-primary"
            data-testid="philosophy-read-doc-btn"
            onClick={() => onNavigateDoc('zero-intrusion')}
          >
            <span>{isEn ? 'Read Philosophy & Mechanics →' : '阅读理念与实现原理 →'}</span>
          </button>
          <button
            type="button"
            className="btn"
            data-testid="philosophy-compare-arch-btn"
            onClick={handleOpenArch}
          >
            <Icon name="layers" size={13} />
            <span>{isEn ? 'Interactive Mode Comparison' : '交互式对比注入边界'}</span>
          </button>
        </div>
      </div>

      <div className="philosophy-pillars-grid">
        {PHILOSOPHY_PILLARS.map((pillar) => (
          <article
            key={pillar.id}
            className="philosophy-pillar"
            data-testid={`philosophy-pillar-${pillar.id}`}
          >
            <div className="philosophy-pillar-top">
              <span className="trust-card-icon" aria-hidden="true">
                <Icon name={pillar.icon} size={14} />
              </span>
              <span className="philosophy-pillar-tag">{pillar.tag[locale]}</span>
            </div>
            <h4>{pillar.title[locale]}</h4>
            <p>{pillar.body[locale]}</p>
            <code className="philosophy-pillar-anchor">{pillar.anchor}</code>
          </article>
        ))}
      </div>
    </div>
  );
}

export function DocsArchCallout({
  slug,
  isEn,
  onOpenArchitecture,
}: {
  slug?: DocSlug;
  isEn: boolean;
  onOpenArchitecture: (tab: ArchViewId) => void;
}) {
  if (slug !== 'architecture' && slug !== 'zero-intrusion') return null;
  const isZeroIntrusion = slug === 'zero-intrusion';
  return (
    <div className="docs-arch-callout">
      <span>
        <strong>{isEn ? 'Visual Explorer: ' : '交互式浏览：'}</strong>
        {isZeroIntrusion
          ? isEn
            ? 'Compare Standalone (0 B) vs. Matters Collaboration payloads, callbacks, and invariants live.'
            : '实时切换对比「普通独立会话（0 B）」与「事项协作」真实载荷、回调机制与不变量。'
          : isEn
            ? 'Inspect the 4 substrate layers, multi-device topology, minimal-intrusion mode comparison, and invariants interactively.'
            : '可视化点选四层开放底座、多设备联邦拓扑、极低侵入对比与工程不变量。'}
      </span>
      <button
        type="button"
        className="btn"
        data-testid="docs-open-interactive-arch"
        onClick={() => onOpenArchitecture(isZeroIntrusion ? 'intrusion' : 'layers')}
      >
        <Icon name="layers" size={13} />
        <span>
          {isZeroIntrusion
            ? isEn
              ? 'Open Minimal-Intrusion Explorer →'
              : '打开极低侵入交互对比 →'
            : isEn
              ? 'Open Interactive Architecture →'
              : '打开交互式架构总览 →'}
        </span>
      </button>
    </div>
  );
}
