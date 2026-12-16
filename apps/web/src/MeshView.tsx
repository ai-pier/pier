import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { parseMentionEnvelope, type Session } from '@ai-pier/core';
import type { Conversation } from '@ai-pier/core/agent-view';
import type { PierClient } from '@ai-pier/sdk';
import { ActivityBadge } from './ActivityBadge.tsx';
import { AgentLogo } from './AgentLogo.tsx';
import { centerDeviceLabel } from './DeviceBadge.tsx';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import { SelectMenu } from './SelectMenu.tsx';
import { agentName, displayTime, problem } from './environment.ts';
import { pierKeys } from './pier-cache.ts';
import {
  isAttentionSession,
  isRunningSession,
  projectBasename,
  type MeshEdge,
  type MeshEdgeKind,
} from './orchestration.ts';

const edgeKindLabelsZh: Record<MeshEdgeKind, string> = {
  query: '互查',
  dispatch: '派发',
  review: 'Review',
  negotiate: '协商',
};

const edgeKindLabelsEn: Record<MeshEdgeKind, string> = {
  query: 'Query',
  dispatch: 'Dispatch',
  review: 'Review',
  negotiate: 'Align',
};

const peerTemplatesZh = [
  {
    kind: 'review' as const,
    label: '交叉 Review',
    build: (source: Session) =>
      `请用 session_read 读取「${source.title || source.id}」（${source.id}）最近 3 轮上下文，做一次跨模型 Review 并给出风险与改进建议。`,
  },
  {
    kind: 'dispatch' as const,
    label: '接力验证',
    build: (source: Session) =>
      `请读取「${source.title || source.id}」（${source.id}）的最新进展，在此基础上接力验证并回报一行结论。`,
  },
  {
    kind: 'negotiate' as const,
    label: '对齐防冲突',
    build: (source: Session) =>
      `来自「${source.title || source.id}」的横向对齐：请核对共享接口边界，如存在冲突请协商拆分小任务。`,
  },
];

const peerTemplatesEn = [
  {
    kind: 'review' as const,
    label: 'Cross Review',
    build: (source: Session) =>
      `Use session_read to inspect the last 3 turns of "${source.title || source.id}" (${source.id}), perform a cross-model review, and report risks or improvements.`,
  },
  {
    kind: 'dispatch' as const,
    label: 'Handoff Verify',
    build: (source: Session) =>
      `Read the latest progress from "${source.title || source.id}" (${source.id}), run follow-up verification, and report back a one-line verdict.`,
  },
  {
    kind: 'negotiate' as const,
    label: 'Align Contract',
    build: (source: Session) =>
      `Peer alignment from "${source.title || source.id}": check shared interface boundaries and split tasks if any conflict exists.`,
  },
];

interface EdgeGeometry {
  id: string;
  d: string;
  kind: MeshEdgeKind;
  highlighted: boolean;
}

export function MeshView({
  client,
  sessions,
  edges,
  onAddEdge,
  initialFocusId,
  onInspectThread,
  onOpenInConsole,
  onCreateSession,
  demo,
}: {
  client: PierClient;
  sessions: readonly Session[];
  edges: readonly MeshEdge[];
  onAddEdge(edge: MeshEdge): void;
  initialFocusId?: string;
  onInspectThread(sessionId: string): void;
  onOpenInConsole(sessionId: string): void;
  onCreateSession(): void;
  demo?: boolean;
}) {
  const { locale, isEn } = useLocale();
  const centerLabel = centerDeviceLabel(locale);
  const edgeKindLabels = isEn ? edgeKindLabelsEn : edgeKindLabelsZh;
  const peerTemplates = isEn ? peerTemplatesEn : peerTemplatesZh;
  const cache = useQueryClient();
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<'active' | 'all'>(demo ? 'all' : 'active');
  const [selectedId, setSelectedId] = useState<string>(() => initialFocusId || '');
  const [targetId, setTargetId] = useState('');
  const [intent, setIntent] = useState<MeshEdgeKind>('review');
  const [message, setMessage] = useState('');
  const [feedback, setFeedback] = useState('');
  const [edgePaths, setEdgePaths] = useState<EdgeGeometry[]>([]);

  const graphRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  useEffect(() => {
    if (initialFocusId && sessions.some((s) => s.id === initialFocusId)) {
      setSelectedId(initialFocusId);
    }
  }, [initialFocusId, sessions]);

  const selectedSession = useMemo(
    () => (selectedId ? sessions.find((s) => s.id === selectedId) : undefined),
    [sessions, selectedId],
  );

  const visibleSessions = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const list = sessions.filter((s) => {
      if (needle) {
        return [
          s.title,
          s.cwd,
          s.id,
          agentName(s.agent, s.agentLabel),
          s.device?.name ?? centerLabel,
        ].some((f) => f.toLowerCase().includes(needle));
      }
      if (scope === 'active') {
        return (
          !!s.pierMcp ||
          isRunningSession(s) ||
          isAttentionSession(s) ||
          s.id === selectedId ||
          edges.some((e) => e.from === s.id || e.to === s.id)
        );
      }
      return true;
    });
    if (list.length > 0 || scope !== 'active') return list.slice(0, 28);
    return sessions.slice(0, 20);
  }, [sessions, search, scope, selectedId, edges]);

  const columns = useMemo(() => {
    const map = new Map<string, { id: string; name: string; online: boolean; items: Session[] }>();
    for (const s of visibleSessions) {
      const id = s.device?.id ?? 'center';
      const name = s.device?.name ?? centerLabel;
      const online = s.device ? s.device.online : true;
      const entry = map.get(id);
      if (entry) entry.items.push(s);
      else map.set(id, { id, name, online, items: [s] });
    }
    return [...map.values()];
  }, [visibleSessions, centerLabel]);

  // Measure node positions to draw real curved SVG connectors across device columns
  const recomputeEdges = useCallback(() => {
    const root = graphRef.current;
    if (!root) return;
    const base = root.getBoundingClientRect();
    const next: EdgeGeometry[] = [];
    for (const edge of edges) {
      const a = nodeRefs.current.get(edge.from);
      const b = nodeRefs.current.get(edge.to);
      if (!a || !b) continue;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const sameCol = Math.abs(ra.left - rb.left) < 40;
      let x1: number, y1: number, x2: number, y2: number, d: string;
      if (sameCol) {
        x1 = ra.right - base.left;
        y1 = ra.top + ra.height / 2 - base.top;
        x2 = rb.right - base.left;
        y2 = rb.top + rb.height / 2 - base.top;
        const bulge = 26;
        d = `M ${x1} ${y1} C ${x1 + bulge} ${y1}, ${x2 + bulge} ${y2}, ${x2} ${y2}`;
      } else {
        const leftToRight = ra.left < rb.left;
        x1 = (leftToRight ? ra.right : ra.left) - base.left;
        y1 = ra.top + ra.height / 2 - base.top;
        x2 = (leftToRight ? rb.left : rb.right) - base.left;
        y2 = rb.top + rb.height / 2 - base.top;
        const span = Math.abs(x2 - x1);
        if (span > 240 && Math.abs(y1 - y2) < 40) {
          // Graceful overhead arc when hopping across intermediate device columns
          const arch = Math.min(54, 24 + span * 0.04);
          const midX = (x1 + x2) / 2;
          d = `M ${x1} ${y1} Q ${midX} ${Math.min(y1, y2) - arch}, ${x2} ${y2}`;
        } else {
          const dx = Math.max(32, span * 0.42);
          const c1x = leftToRight ? x1 + dx : x1 - dx;
          const c2x = leftToRight ? x2 - dx : x2 + dx;
          d = `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`;
        }
      }
      next.push({
        id: edge.id,
        d,
        kind: edge.kind,
        highlighted: !!selectedId && (edge.from === selectedId || edge.to === selectedId),
      });
    }
    setEdgePaths(next);
  }, [edges, selectedId]);

  useLayoutEffect(() => {
    recomputeEdges();
    const root = graphRef.current;
    if (!root) return;
    const ro = new ResizeObserver(recomputeEdges);
    ro.observe(root);
    return () => ro.disconnect();
  }, [recomputeEdges, columns]);

  const peerCandidates = useMemo(
    () => visibleSessions.filter((s) => s.id !== selectedId),
    [visibleSessions, selectedId],
  );
  const effectiveTargetId = peerCandidates.some((s) => s.id === targetId)
    ? targetId
    : peerCandidates[0]?.id || '';
  const targetSession = sessions.find((s) => s.id === effectiveTargetId);

  const contextQuery = useQuery({
    queryKey: ['mesh-context', selectedId],
    enabled: !!selectedId,
    staleTime: 10_000,
    queryFn: async () => {
      const res = (await client.callAgentTool('session_read', {
        sessionId: selectedId,
        turns: 3,
      })) as { conversation?: Conversation };
      return res;
    },
  });

  const peerAction = useMutation({
    mutationFn: async (payload: {
      from: Session;
      to: Session;
      kind: MeshEdgeKind;
      text: string;
    }) => {
      if (payload.kind === 'query') {
        const res = (await client.callAgentTool('session_read', {
          sessionId: payload.to.id,
          turns: 3,
        })) as { conversation?: Conversation };
        return { kind: 'query' as const, payload, conversation: res.conversation };
      }
      await client.callAgentTool('session_send', {
        sessionId: payload.to.id,
        text: payload.text,
        requestId: crypto.randomUUID(),
      });
      return { kind: payload.kind, payload };
    },
    onSuccess: (result) => {
      const { from, to, kind, text } = result.payload;
      onAddEdge({
        id: crypto.randomUUID(),
        from: from.id,
        to: to.id,
        kind,
        label:
          kind === 'query'
            ? isEn
              ? `Read last ${result.conversation?.exchanges?.length ?? 0} turns from "${to.title || to.id}"`
              : `读取「${to.title || to.id}」最近 ${result.conversation?.exchanges?.length ?? 0} 轮上下文`
            : text.slice(0, 96),
        at: new Date().toISOString(),
        status: kind === 'query' ? 'done' : 'active',
      });
      setMessage('');
      setFeedback(
        kind === 'query'
          ? isEn
            ? `Pulled context digest from "${to.title}".`
            : `已拉取「${to.title}」上下文摘要。`
          : isEn
            ? `Dispatched instruction to "${to.title}" via MCP session_send.`
            : `已通过 MCP session_send 向「${to.title}」发送协同指令。`,
      );
      void cache.invalidateQueries({ queryKey: pierKeys.catalog });
      void cache.invalidateQueries({ queryKey: ['mesh-context', to.id] });
    },
  });

  const byId = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const linkedIds = useMemo(() => {
    const set = new Set<string>();
    if (!selectedId) return set;
    for (const e of edges) {
      if (e.from === selectedId) set.add(e.to);
      if (e.to === selectedId) set.add(e.from);
    }
    return set;
  }, [edges, selectedId]);

  const demoPair = useMemo(() => {
    const from = selectedSession ?? visibleSessions[0];
    const to =
      visibleSessions.find((s) => s.id !== from?.id && s.activity.state !== 'running') ??
      visibleSessions.find((s) => s.id !== from?.id);
    return from && to ? { from, to } : undefined;
  }, [selectedSession, visibleSessions]);

  return (
    <section
      className="ops-page"
      aria-label={isEn ? 'All-to-All Mesh Collaboration' : '全会话网状协作'}
    >
      <header className="ops-topbar">
        <div className="ops-topbar-title">
          <h1>{isEn ? 'Session Mesh' : '全会话网状协作'}</h1>
          <span className="ops-topbar-sub">
            {isEn
              ? 'Click any node to pull live session_read context or dispatch cross-device reviews'
              : '点击任意节点即时读取上下文，或跨设备发起交叉 Review'}
          </span>
        </div>

        <div className="ops-topbar-actions">
          <div
            className="triage-tabs"
            role="group"
            aria-label={isEn ? 'Mesh node scope' : '网状节点范围'}
          >
            <button
              type="button"
              className="triage-tab"
              aria-pressed={scope === 'active'}
              onClick={() => setScope('active')}
            >
              {isEn ? 'Active & Collab' : '协同与活跃'}
            </button>
            <button
              type="button"
              className="triage-tab"
              aria-pressed={scope === 'all'}
              onClick={() => setScope('all')}
            >
              {isEn ? `All (${sessions.length})` : `全部 (${sessions.length})`}
            </button>
          </div>
          <input
            type="search"
            aria-label={isEn ? 'Filter mesh nodes' : '筛选网状节点'}
            placeholder={isEn ? 'Filter nodes…' : '筛选节点…'}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{
              height: 28,
              width: 150,
              padding: '0 9px',
              borderRadius: 7,
              border: '1px solid var(--border-default)',
              background: 'var(--bg-subtle)',
              fontSize: 12,
            }}
          />
          {demo && demoPair && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={peerAction.isPending}
              onClick={() => {
                setSelectedId(demoPair.from.id);
                peerAction.mutate({
                  from: demoPair.from,
                  to: demoPair.to,
                  kind: 'review',
                  text: isEn
                    ? `Read the latest context from "${demoPair.from.title}", run a cross-model review, and report a consolidated verdict.`
                    : `请读取「${demoPair.from.title}」的最新上下文，发起跨模型交叉 Review 并汇总超集结论。`,
                });
              }}
            >
              <span>{isEn ? 'Simulate Cross-Device Review' : '一键演练：跨设备交叉 Review'}</span>
            </button>
          )}
          <button type="button" className="btn" onClick={onCreateSession}>
            <Icon name="plus" size={13} />
            <span>{isEn ? 'New Node' : '新建节点'}</span>
          </button>
        </div>
      </header>

      <div className="mesh-stage">
        <div
          className={'mesh-canvas-scroll' + (selectedSession ? ' has-sheet' : '')}
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedId('');
          }}
        >
          <div className="mesh-graph-wrap" ref={graphRef}>
            <svg className="mesh-svg-layer" aria-hidden="true">
              <defs>
                <marker
                  id="mesh-arrow"
                  viewBox="0 0 8 8"
                  refX="7"
                  refY="4"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" fill="currentColor" />
                </marker>
              </defs>
              {edgePaths.map((edge) => (
                <path
                  key={edge.id}
                  d={edge.d}
                  fill="none"
                  stroke={edge.highlighted ? 'var(--dot-mesh)' : 'var(--border-strong)'}
                  strokeWidth={edge.highlighted ? 2 : 1.35}
                  strokeDasharray={edge.kind === 'query' ? '5 4' : undefined}
                  opacity={selectedId && !edge.highlighted ? 0.25 : 0.85}
                  style={{ color: edge.highlighted ? 'var(--dot-mesh)' : 'var(--border-strong)' }}
                  markerEnd="url(#mesh-arrow)"
                />
              ))}
            </svg>

            <div className="mesh-columns">
              {columns.map((col) => (
                <div className="mesh-col" key={col.id} aria-label={col.name}>
                  <div className="mesh-col-head">
                    <span>{col.name}</span>
                    <span>
                      {col.online ? (isEn ? 'Online' : '在线') : isEn ? 'Offline' : '离线'} ·{' '}
                      {col.items.length}
                    </span>
                  </div>
                  {col.items.map((session) => {
                    const isSelected = session.id === selectedId;
                    const isLinked = linkedIds.has(session.id);
                    return (
                      <button
                        type="button"
                        key={session.id}
                        ref={(el) => {
                          if (el) nodeRefs.current.set(session.id, el);
                          else nodeRefs.current.delete(session.id);
                        }}
                        data-testid="mesh-node"
                        className={
                          'mesh-node' +
                          (isSelected ? ' is-selected' : '') +
                          (isLinked ? ' is-linked' : '')
                        }
                        onClick={() => {
                          setSelectedId(session.id);
                          setFeedback('');
                        }}
                      >
                        <div className="mesh-node-top">
                          <AgentLogo
                            agent={session.agent}
                            label={session.agentLabel}
                            size="sm"
                            decorative
                          />
                          <strong title={session.title}>
                            {session.title || (isEn ? 'Untitled Session' : '未命名会话')}
                          </strong>
                          <ActivityBadge activity={session.activity} compact />
                        </div>
                        <div className="mesh-node-sub">
                          <span>{agentName(session.agent, session.agentLabel)}</span>
                          {session.pierMcp && (
                            <>
                              <span className="meta-sep">·</span>
                              <span>
                                {session.pierMcp === 'read-write'
                                  ? isEn
                                    ? 'Collab'
                                    : '可协作'
                                  : isEn
                                    ? 'Read-Only'
                                    : '只读'}
                              </span>
                            </>
                          )}
                          {session.cwd && (
                            <>
                              <span className="meta-sep">·</span>
                              <span className="row-project">{projectBasename(session.cwd)}</span>
                            </>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* On-Demand Floating Peer Sheet (Only Appears When a Node Is Selected) */}
        {selectedSession && (
          <aside
            className="mesh-sheet"
            aria-label={isEn ? 'Peer inspector and collaboration sheet' : '节点互查与协同面板'}
          >
            <div className="mesh-sheet-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <AgentLogo
                  agent={selectedSession.agent}
                  label={selectedSession.agentLabel}
                  size="sm"
                />
                <strong
                  style={{
                    fontSize: 13,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={selectedSession.title}
                >
                  {selectedSession.title || (isEn ? 'Untitled Session' : '未命名会话')}
                </strong>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                <button
                  type="button"
                  className="quiet-link-btn"
                  onClick={() => onInspectThread(selectedSession.id)}
                >
                  {isEn ? 'Inspect' : '看对话'}
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={isEn ? 'Close peer sheet' : '关闭节点面板'}
                  onClick={() => setSelectedId('')}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            </div>

            <div className="mesh-sheet-body">
              <div className="sheet-section">
                <div
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
                >
                  <h4>{isEn ? 'Recent Context (session_read)' : '最近上下文（session_read）'}</h4>
                  <button
                    type="button"
                    className="quiet-link-btn"
                    style={{ fontSize: 11 }}
                    onClick={() => onOpenInConsole(selectedSession.id)}
                  >
                    {isEn ? 'Open in Console →' : '在工作台打开 →'}
                  </button>
                </div>
                {contextQuery.isPending ? (
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)' }}>
                    {isEn ? 'Reading…' : '读取中…'}
                  </p>
                ) : contextQuery.error ? (
                  <p role="alert" className="problem" style={{ margin: 0 }}>
                    {problem(contextQuery.error)}
                  </p>
                ) : (
                  <div className="context-card">
                    {(contextQuery.data?.conversation?.exchanges ?? []).slice(-2).map((ex) => {
                      const rawPrompt = ex.messages.find((m) => m.role === 'user')?.text ?? '';
                      const parsedPrompt = parseMentionEnvelope(rawPrompt);
                      const missingMentions = parsedPrompt.mentions.filter(
                        (m) => !parsedPrompt.text.includes(`@${m.title}`),
                      );
                      const mentionPrefix = missingMentions.map((m) => `@${m.title}`).join(' ');
                      const promptText = [mentionPrefix, parsedPrompt.text]
                        .filter(Boolean)
                        .join(' ');
                      const replyText =
                        [...ex.messages]
                          .reverse()
                          .find(
                            (m) =>
                              m.role === 'assistant' &&
                              m.text.trim() &&
                              !m.text.trim().startsWith('```persona-view'),
                          )?.text ??
                        [...ex.messages].reverse().find((m) => m.role === 'assistant')?.text ??
                        '';
                      return (
                        <div className="context-exchange" key={ex.id}>
                          <strong>{promptText.slice(0, 70) || (isEn ? 'Prompt' : '指令')}</strong>
                          <p>
                            {(replyText || (isEn ? 'Waiting for reply…' : '等待回复…')).slice(
                              0,
                              140,
                            )}
                          </p>
                        </div>
                      );
                    })}
                    {!(contextQuery.data?.conversation?.exchanges?.length ?? 0) && (
                      <p style={{ margin: 0, color: 'var(--ink-muted)' }}>
                        {isEn ? 'No previous turns.' : '暂无历史轮次。'}
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="sheet-section">
                <h4>{isEn ? 'Call or Query Peer Session' : '呼叫或互查其他会话'}</h4>
                <form
                  className="mesh-dispatch-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!targetSession || peerAction.isPending) return;
                    if (intent !== 'query' && !message.trim()) return;
                    peerAction.mutate({
                      from: selectedSession,
                      to: targetSession,
                      kind: intent,
                      text: message.trim(),
                    });
                  }}
                >
                  <SelectMenu
                    variant="field"
                    ariaLabel={isEn ? 'Target peer session' : '协同目标会话'}
                    value={effectiveTargetId}
                    options={peerCandidates.map((s) => ({
                      value: s.id,
                      label: s.title || s.id,
                      badge: s.device?.name ?? centerLabel,
                    }))}
                    onChange={(next) => setTargetId(next)}
                  />

                  <SelectMenu
                    variant="field"
                    ariaLabel={isEn ? 'Collaboration action' : '协同动作类型'}
                    value={intent}
                    options={
                      isEn
                        ? [
                            {
                              value: 'query',
                              label: 'Read Context (session_read)',
                              description: 'Pull compact recent turns read-only',
                            },
                            {
                              value: 'review',
                              label: 'Cross Review (session_send)',
                              description: 'Ask target session to review and report back',
                            },
                            {
                              value: 'dispatch',
                              label: 'Handoff Task (session_send)',
                              description: 'Delegate verification or follow-up work',
                            },
                            {
                              value: 'negotiate',
                              label: 'Peer Align (session_send)',
                              description: 'Coordinate interface boundaries and prevent conflicts',
                            },
                          ]
                        : [
                            {
                              value: 'query',
                              label: '读取上下文（session_read）',
                              description: '只读拉取目标会话最近轮次',
                            },
                            {
                              value: 'review',
                              label: '交叉 Review（session_send）',
                              description: '让目标会话审阅并回报结论',
                            },
                            {
                              value: 'dispatch',
                              label: '派发协同（session_send）',
                              description: '交接验证或子任务执行',
                            },
                            {
                              value: 'negotiate',
                              label: '横向协商（session_send）',
                              description: '对齐接口边界与变更防冲突',
                            },
                          ]
                    }
                    onChange={(next) => setIntent(next as MeshEdgeKind)}
                  />

                  {intent !== 'query' && (
                    <>
                      <div className="quick-templates">
                        {peerTemplates.map((tpl) => (
                          <button
                            key={tpl.label}
                            type="button"
                            className="quick-template-btn"
                            onClick={() => {
                              setIntent(tpl.kind);
                              setMessage(tpl.build(selectedSession));
                            }}
                          >
                            {tpl.label}
                          </button>
                        ))}
                      </div>
                      <textarea
                        rows={3}
                        value={message}
                        placeholder={
                          isEn ? 'Enter message to dispatch to peer…' : '输入要投递的协同消息…'
                        }
                        onChange={(e) => setMessage(e.target.value)}
                      />
                    </>
                  )}

                  {peerAction.error && (
                    <p role="alert" className="problem" style={{ margin: 0 }}>
                      {problem(peerAction.error)}
                    </p>
                  )}
                  {feedback && (
                    <p
                      role="status"
                      style={{ margin: 0, fontSize: 12, color: 'var(--tone-running)' }}
                    >
                      {feedback}
                    </p>
                  )}

                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={
                      peerAction.isPending ||
                      !targetSession ||
                      (intent !== 'query' && !message.trim())
                    }
                  >
                    {peerAction.isPending
                      ? isEn
                        ? 'Dispatching…'
                        : '执行中…'
                      : intent === 'query'
                        ? isEn
                          ? 'Pull Peer Context'
                          : '读取目标上下文'
                        : isEn
                          ? 'Send Instruction'
                          : '发送协同指令'}
                  </button>
                </form>
              </div>
            </div>
          </aside>
        )}

        {/* Quiet Collapsible Bottom Ticker */}
        <details className="mesh-feed-bar">
          <summary>
            <span>
              <strong>{isEn ? 'Collaboration Trail' : '协同轨迹'}</strong> ·{' '}
              {isEn ? `${edges.length} edges` : `${edges.length} 条连线`}
              {edges[0]
                ? ` · ${isEn ? 'Latest: ' : '最新：'}${byId.get(edges[0].from)?.title ?? edges[0].from} → ${byId.get(edges[0].to)?.title ?? edges[0].to}`
                : ''}
            </span>
            <span style={{ color: 'var(--ink-faint)' }}>
              {isEn ? 'Expand log ▾' : '展开记录 ▾'}
            </span>
          </summary>
          <div className="mesh-feed-list">
            {edges.map((edge) => (
              <div className="mesh-feed-row" key={edge.id}>
                <span className="tier-tag">{edgeKindLabels[edge.kind]}</span>
                <strong>{byId.get(edge.from)?.title ?? edge.from}</strong>
                <span>→</span>
                <strong>{byId.get(edge.to)?.title ?? edge.to}</strong>
                <span style={{ flex: 1, color: 'var(--ink-muted)' }}>{edge.label}</span>
                <span className="row-time">{displayTime(edge.at)}</span>
              </div>
            ))}
          </div>
        </details>
      </div>
    </section>
  );
}
