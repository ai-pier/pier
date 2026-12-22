import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type {
  PierWebSlotContexts,
  SidebarSessionPill,
  SidebarSessionRowHandle,
} from '@ai-pier/core/plugin';
import type { DocsOverlayManifest } from '../docs-overlay-sanitize.ts';
import {
  getLiveMatter,
  resolveLiveRuleOptions,
  type LiveMemoryItem,
  type LiveRuleOption,
  type MatterKey,
} from '../live-workbench-data.ts';
import {
  SHOWCASE_MATTER_A_LEAD_ID,
  SHOWCASE_MATTER_A_SESSION_IDS,
  SHOWCASE_MATTER_B_LEAD_ID,
  SHOWCASE_MATTER_B_SESSION_IDS,
} from './showcase-scenarios.ts';

function MountedShowcaseRow({
  session,
  mountSessionRow,
  isLead,
  isEn,
  needsDecision,
}: {
  session: Session;
  mountSessionRow: PierWebSlotContexts['sidebar.top']['mountSessionRow'];
  isLead: boolean;
  isEn: boolean;
  needsDecision: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<SidebarSessionRowHandle | undefined>(undefined);
  const pills = useMemo<SidebarSessionPill[]>(() => {
    const out: SidebarSessionPill[] = [];
    if (isLead) out.push({ label: isEn ? 'Lead' : '主控', tone: 'muted' });
    if (needsDecision) out.push({ label: isEn ? 'Decision' : '待拍板', tone: 'warning' });
    return out;
  }, [isLead, needsDecision, isEn]);

  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    const handle = mountSessionRow(node, { session, pills });
    handleRef.current = handle;
    return () => {
      handle.dispose();
      handleRef.current = undefined;
    };
  }, [mountSessionRow]);

  useEffect(() => {
    handleRef.current?.update({ session, pills });
  }, [session, pills]);

  return (
    <li className="sc-matter-row-wrap">
      <div ref={hostRef} />
    </li>
  );
}

export function ShowcaseMatterSidebar({
  ctx,
  resolvedDecision,
  matterMemories,
}: {
  ctx: PierWebSlotContexts['sidebar.top'];
  resolvedDecision: boolean;
  matterMemories: Readonly<Record<MatterKey, readonly LiveMemoryItem[]>>;
}) {
  const { isEn, sessions, mountSessionRow } = ctx;
  const locale = isEn ? 'en' : 'zh';
  const [supervisorOnly, setSupervisorOnly] = useState(false);
  const [openMemoryMatter, setOpenMemoryMatter] = useState<MatterKey | null>(null);

  const groups: ReadonlyArray<{
    id: MatterKey;
    leadId: string;
    sessionIds: ReadonlySet<string>;
  }> = [
    {
      id: 'matter_a',
      leadId: SHOWCASE_MATTER_A_LEAD_ID,
      sessionIds: SHOWCASE_MATTER_A_SESSION_IDS,
    },
    {
      id: 'matter_b',
      leadId: SHOWCASE_MATTER_B_LEAD_ID,
      sessionIds: SHOWCASE_MATTER_B_SESSION_IDS,
    },
  ];

  const hasAny = sessions.some(
    (s) => SHOWCASE_MATTER_A_SESSION_IDS.has(s.id) || SHOWCASE_MATTER_B_SESSION_IDS.has(s.id),
  );
  if (!hasAny) return null;

  return (
    <div className="sc-matters-stack" data-testid="showcase-matter-sidebar">
      {groups.map((group, index) => {
        const matter = getLiveMatter(group.id);
        const groupSessions = sessions.filter((s) => group.sessionIds.has(s.id));
        if (groupSessions.length === 0) return null;
        const visibleSessions = supervisorOnly
          ? groupSessions.filter((s) => s.id === group.leadId)
          : groupSessions;
        const memories = matterMemories[group.id] ?? matter.initialMemories;
        const hasNew = memories.some((m) => m.isNew);
        const memOpen = openMemoryMatter === group.id;

        return (
          <section
            key={group.id}
            className="sc-matter-sidebar"
            aria-label={matter.title[locale]}
            data-testid={`showcase-matter-group-${group.id}`}
          >
            <div className="sc-matter-sb-head">
              <div className="sc-matter-sb-title">
                <span className="sc-matter-kicker">{isEn ? 'Matter' : '事项'}</span>
                <strong>{matter.title[locale]}</strong>
              </div>
              <div className="sc-matter-sb-actions">
                <button
                  type="button"
                  className={
                    'sc-chip-btn' + (memOpen ? ' is-active' : '') + (hasNew ? ' is-highlight' : '')
                  }
                  aria-expanded={memOpen}
                  data-testid={`sc-matter-mem-toggle-${group.id}`}
                  onClick={() => setOpenMemoryMatter((cur) => (cur === group.id ? null : group.id))}
                >
                  {isEn ? `Mem (${memories.length})` : `记忆 (${memories.length})`}
                  {hasNew ? ' · NEW' : ' ▾'}
                </button>
                {index === 0 && (
                  <button
                    type="button"
                    className={'sc-chip-btn' + (supervisorOnly ? ' is-active' : '')}
                    aria-pressed={supervisorOnly}
                    data-testid="showcase-supervisor-toggle"
                    onClick={() => setSupervisorOnly((v) => !v)}
                  >
                    {isEn ? 'Lead' : '主控'}
                  </button>
                )}
              </div>
            </div>

            {memOpen && (
              <div
                className="sc-matter-mem-drawer"
                data-testid={`sc-matter-mem-drawer-${group.id}`}
              >
                {memories.map((mem) => (
                  <div key={mem.id} className={'sc-matter-mem-item' + (mem.isNew ? ' is-new' : '')}>
                    <span className={'sc-pill ' + (mem.isNew ? 'is-live' : 'is-muted')}>
                      {mem.tag[locale]}
                    </span>
                    <div className="sc-matter-mem-copy">
                      <strong>{mem.title[locale]}</strong>
                      <small>{mem.detail[locale]}</small>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <ul className="session-list sc-matter-list">
              {visibleSessions.map((session) => (
                <MountedShowcaseRow
                  key={session.id}
                  session={session}
                  mountSessionRow={mountSessionRow}
                  isLead={session.id === group.leadId}
                  needsDecision={!resolvedDecision && session.id === SHOWCASE_MATTER_A_LEAD_ID}
                  isEn={isEn}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

export function ShowcaseLiveMatterStrip({
  ctx,
  matterId,
  overlay,
  memories,
  appliedRuleId,
  onApplyRule,
}: {
  readonly ctx: PierWebSlotContexts['thread.top'];
  readonly matterId: MatterKey;
  readonly overlay: DocsOverlayManifest | null;
  readonly memories: readonly LiveMemoryItem[];
  readonly appliedRuleId: string;
  readonly onApplyRule: (matterId: MatterKey, rule: LiveRuleOption) => void;
}) {
  const { isEn, canReply, sendMessage } = ctx;
  const locale = isEn ? 'en' : 'zh';
  const matter = getLiveMatter(matterId);
  const rules = useMemo(() => resolveLiveRuleOptions(overlay, matterId), [overlay, matterId]);
  const [busy, setBusy] = useState(false);
  const [mobileExpanded, setMobileExpanded] = useState(false);

  const activeRule = rules.find((r) => r.id === appliedRuleId) ?? null;

  const handleApplyRule = async (rule: LiveRuleOption) => {
    if (busy || !canReply) return;
    setBusy(true);
    try {
      await sendMessage(rule.userPrompt[locale]);
      onApplyRule(matterId, rule);
    } finally {
      setBusy(false);
    }
  };

  const handleRunNextRound = async () => {
    if (busy || !canReply || !activeRule) return;
    setBusy(true);
    try {
      await sendMessage(activeRule.round2Prompt[locale]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className={'sc-live-strip' + (mobileExpanded ? ' is-mobile-open' : '')}
      data-testid={`showcase-live-strip-${matterId}`}
      aria-label={isEn ? 'Live Matter memory and presets' : '活工作台记忆与一键预设'}
    >
      <div className="sc-live-strip-head">
        <strong>{matter.title[locale]}</strong>
        <span className="sc-pill is-once">
          {isEn
            ? `${memories.length} isolated memories`
            : `${memories.length} 条专属记忆（独立隔离）`}
        </span>
        <button
          type="button"
          className="sc-chip-btn sc-live-mobile-toggle"
          aria-expanded={mobileExpanded}
          onClick={() => setMobileExpanded((v) => !v)}
        >
          {mobileExpanded ? (isEn ? 'Hide ▴' : '收起 ▴') : isEn ? 'Presets ▾' : '快捷写入 ▾'}
        </button>
      </div>

      <div className="sc-live-strip-body">
        <div className="sc-live-mem-row">
          {memories.map((mem) => (
            <span
              key={mem.id}
              className={'sc-live-mem-chip' + (mem.isNew ? ' is-new' : '')}
              data-testid={mem.isNew ? `sc-live-mem-new-${matterId}` : undefined}
            >
              <em>{mem.tag[locale]}</em>
              <span>{mem.title[locale]}</span>
            </span>
          ))}
        </div>

        <div className="sc-live-preset-row">
          <span className="sc-live-preset-label">
            {isEn ? 'Write a live rule to this Matter:' : '一键写入本事项新规矩：'}
          </span>
          <div className="sc-live-chip-list">
            {rules.map((rule) => (
              <button
                key={rule.id}
                type="button"
                className={'sc-chip-btn' + (appliedRuleId === rule.id ? ' is-active' : '')}
                data-testid={`sc-live-rule-${matterId}-${rule.id}`}
                disabled={busy || !canReply}
                onClick={() => void handleApplyRule(rule)}
              >
                {rule.chipLabel[locale]}
              </button>
            ))}
            {activeRule && (
              <button
                type="button"
                className="btn btn-primary sc-wb-mini-btn"
                data-testid={`sc-live-next-${matterId}`}
                disabled={busy || !canReply}
                onClick={() => void handleRunNextRound()}
              >
                {isEn ? 'Run next round with new memory →' : '发下一轮验证新记忆生效 →'}
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
