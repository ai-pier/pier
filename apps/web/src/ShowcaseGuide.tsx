import { useState } from 'react';
import { Icon } from './Icon.tsx';
import { isStandaloneShowcase } from './environment.ts';
import type { WorkspaceView } from './orchestration.ts';

interface ShowcaseCardSpec {
  id: WorkspaceView;
  index: string;
  name: string;
  principle: string;
  problem: string;
  guideSteps: string[];
}

const showcaseSpecs: ShowcaseCardSpec[] = [
  {
    id: 'console',
    index: '01',
    name: '跨设备上下文直供与多会话工作台',
    principle: '「在 Mac 的 Codex 里 @ 开发机的 Agy，零复制粘贴传递上下文」',
    problem:
      '同一工作台统一接入 Mac、Linux 开发机上的 Codex、Claude Code、Agy App 等原生会话。输入 @ 即可跨设备提及任意会话传递结论与上下文，点击芯片即可原位侧滑穿透预览，同时内置注意力分流、HTML 交互看板与断线补读。',
    guideSteps: [
      '点击消息里的 @排查支付回调超时与堆栈定位 芯片，右侧直接穿透查看 Linux 开发机 Agy App 原位会话',
      '在下方输入框敲 @（或点 @ 按钮），体验跨设备选择 Mac / 开发机会话传递上下文',
      '展开「已工作 13s」工作步骤与「HTML 交互看板」，或点左侧「+ 新建」向 Mac 远程发起会话',
    ],
  },
  {
    id: 'mesh',
    index: '02',
    name: '全会话网状协作（Mesh）',
    principle: '「打破设备与模型孤岛，跨机互查、传图与交叉 Review」',
    problem:
      '分散在笔记本与服务器、不同模型运行时上的会话不再彼此隔绝：任意会话都能通过 MCP 互相发现、即时读取最近上下文、携带本机截图跨设备投递，或发起跨模型交叉评审。',
    guideSteps: [
      '点击右上角「一键演练：跨设备交叉 Review」观察跨设备连线与消息流转',
      '点击画布中任意会话节点，在右侧浮层查看实时 session_read 上下文摘要',
      '在浮层里选另一台设备上的会话直接发起互查或接力修复指令',
    ],
  },
];

export function ShowcaseGuide({
  view,
  onSelectView,
  onOpenProtocol,
}: {
  view: WorkspaceView;
  onSelectView(view: WorkspaceView): void;
  onOpenProtocol(): void;
}) {
  const [compact, setCompact] = useState(false);
  const current = showcaseSpecs.find((s) => s.id === view) ?? showcaseSpecs[0];

  return (
    <section className="showcase-strip" aria-label="能力样板间导览">
      <div className="showcase-strip-top">
        <div className="showcase-strip-intro">
          <span className="showcase-kicker">AI Pier 能力样板间</span>
          <span className="showcase-tagline">
            底座能力全开放（多设备 / 跨机 @ 上下文 / MCP / SDK），以下 2
            个样板间展示典型用法——可直接开箱使用、拆解复用，或完全丢弃自带 UI 自建 Agent 平台。
          </span>
        </div>
        <div className="showcase-strip-actions">
          <button type="button" className="quiet-link-btn" onClick={onOpenProtocol}>
            <Icon name="code" size={13} />
            <span>查看底层原语</span>
          </button>
          <button type="button" className="quiet-link-btn" onClick={() => setCompact((v) => !v)}>
            <Icon name={compact ? 'chevronDown' : 'chevronRight'} size={13} />
            <span>{compact ? '展开理念说明' : '收起说明'}</span>
          </button>
          {isStandaloneShowcase() ? (
            <a
              className="btn"
              href="https://github.com/ai-pier/pier"
              target="_blank"
              rel="noopener noreferrer"
              style={{ height: 26, fontSize: 12 }}
            >
              GitHub 仓库
            </a>
          ) : (
            <a className="btn" href="/" style={{ height: 26, fontSize: 12 }}>
              进入真实会话
            </a>
          )}
        </div>
      </div>

      {!compact ? (
        <>
          <div className="showcase-cards" role="navigation" aria-label="切换样板间设计范式">
            {showcaseSpecs.map((spec) => {
              const active = spec.id === view;
              return (
                <button
                  type="button"
                  key={spec.id}
                  data-testid={'showcase-card-' + spec.id}
                  aria-current={active ? 'page' : undefined}
                  className={'showcase-card' + (active ? ' is-active' : '')}
                  onClick={() => onSelectView(spec.id)}
                >
                  <div className="showcase-card-head">
                    <span className="showcase-card-num">{spec.index}</span>
                    <strong>{spec.name}</strong>
                    {active && <span className="showcase-active-tag">当前</span>}
                  </div>
                  <div className="showcase-card-principle">{spec.principle}</div>
                  <p className="showcase-card-desc">{spec.problem}</p>
                </button>
              );
            })}
          </div>

          <div className="showcase-walkthrough" aria-label="本页体验指引">
            <span className="walkthrough-label">怎么体验本页：</span>
            <ol>
              {current.guideSteps.map((step, idx) => (
                <li key={idx}>
                  <span>{idx + 1}.</span> {step}
                </li>
              ))}
            </ol>
          </div>
        </>
      ) : (
        <div className="showcase-compact-bar">
          {showcaseSpecs.map((spec) => (
            <button
              type="button"
              key={spec.id}
              className={'triage-tab' + (spec.id === view ? ' is-active-compact' : '')}
              aria-pressed={spec.id === view}
              onClick={() => onSelectView(spec.id)}
            >
              {spec.index} · {spec.name}
            </button>
          ))}
          <span className="showcase-compact-note">设计理念：{current.principle}</span>
        </div>
      )}
    </section>
  );
}
