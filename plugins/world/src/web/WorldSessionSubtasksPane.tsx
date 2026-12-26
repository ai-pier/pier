import { useEffect, useMemo, useState } from 'react';
import { resolveCharacterIdentity } from '../character-identity.ts';
import type { WorldClient } from '../client.ts';
import { formatRelativeTime, type WorldBuildingSessionsResponse } from '../inspector-helpers.ts';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { getWorkPhaseVisual } from '../work-phase.ts';
import { formatDelegationStatusLabel } from '../world-capability-types.ts';
import { formatCooldownRemaining } from './iso-math.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';

interface WorldSessionSubtasksPaneProps {
  api: WorldClient;
  building: WorldBuilding;
  activeSessionId: string;
  skin: WorldSkin;
  isEn: boolean;
  onSwitchWorker(worker: WorldWorker): void;
}

export function WorldSessionSubtasksPane({
  api,
  building,
  activeSessionId,
  skin,
  isEn,
  onSwitchWorker,
}: WorldSessionSubtasksPaneProps) {
  const [detail, setDetail] = useState<WorldBuildingSessionsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const nowMs = Date.now();

  useEffect(() => {
    if (building.kind === 'overflow') return;
    const abort = new AbortController();
    setLoading(true);
    void api
      .getBuildingSessions(building.groupKey, abort.signal)
      .then((res) => {
        if (!abort.signal.aborted) setDetail(res);
      })
      .catch((err) => {
        if (!abort.signal.aborted) {
          console.debug('[pier-world] subtasks pane fallback to snapshot workers', err);
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [api, building.groupKey, building.kind, building.updatedAt]);

  const workers = useMemo(
    () => (detail && detail.groupKey === building.groupKey ? detail.workers : building.workers),
    [detail, building.groupKey, building.workers],
  );

  const { leads, activeSubs, idleSubs } = useMemo(() => {
    const l: WorldWorker[] = [];
    const a: WorldWorker[] = [];
    const i: WorldWorker[] = [];
    for (const w of workers) {
      if (w.role === 'lead') l.push(w);
      else if (
        w.state === 'approval' ||
        w.hasAttention ||
        w.state === 'working' ||
        w.state === 'cooldown' ||
        w.unread
      ) {
        a.push(w);
      } else {
        i.push(w);
      }
    }
    return { leads: l, activeSubs: a, idleSubs: i };
  }, [workers]);

  const renderGroup = (title: string, tone: string | undefined, items: readonly WorldWorker[]) => {
    if (items.length === 0) return null;
    return (
      <section className="pw-subtasks-group">
        <h5 className="pw-inspector-sec-head" data-tone={tone}>
          {title} ({items.length})
        </h5>
        <ul className="pw-subtasks-list">
          {items.map((w) => {
            const isCurrent = w.sessionId === activeSessionId;
            const identity = resolveCharacterIdentity({
              agent: w.agent,
              role: w.role,
              model: w.model,
              modelLabel: w.modelLabel,
              effort: w.effort,
              skin,
              isEn,
            });
            const isUnread = Boolean(w.unread) && w.state !== 'working';
            const stateTone =
              w.state === 'approval' || w.hasAttention
                ? 'approval'
                : w.state === 'working'
                  ? 'working'
                  : isUnread
                    ? 'unread'
                    : w.state;
            const stateLabel =
              stateTone === 'approval'
                ? isEn
                  ? 'Needs You'
                  : '待拍板'
                : stateTone === 'working'
                  ? (() => {
                      const v = getWorkPhaseVisual(w.workPhase ?? 'build', skin);
                      return isEn ? v.actionEn : v.actionZh;
                    })()
                  : stateTone === 'unread'
                    ? isEn
                      ? '✓ Ready'
                      : '✓ 好了'
                    : stateTone === 'cooldown'
                      ? `CD ${formatCooldownRemaining(w.cooldownResetsAt, nowMs)}`
                      : isEn
                        ? 'Idle'
                        : '待命';
            const delTag = w.delegationStatus
              ? formatDelegationStatusLabel(w.delegationStatus, isEn)
              : null;
            const summary =
              w.attentionSummary?.trim() ||
              w.goalSummary?.trim() ||
              (w.state === 'working' ? w.focusText?.trim() : undefined);
            const rel = formatRelativeTime(w.updatedAt, nowMs, isEn);

            return (
              <li key={w.sessionId}>
                <button
                  type="button"
                  className="pw-subtask-row"
                  data-testid={`world-subtask-item-${w.sessionId}`}
                  data-current={isCurrent ? 'true' : undefined}
                  data-role={w.role}
                  onClick={() => onSwitchWorker(w)}
                >
                  <div className="pw-subtask-top">
                    <WorldCharacterAvatar identity={identity} role={w.role} skin={skin} size={22} />
                    <span className="pw-subtask-title">
                      {w.role === 'lead' ? '★ ' : ''}
                      {w.title}
                    </span>
                    <span className="pw-state-chip" data-state={stateTone}>
                      {stateLabel}
                    </span>
                  </div>
                  <div className="pw-subtask-meta">
                    <span>{w.agentLabel}</span>
                    {delTag ? (
                      <span className="pw-delegation-pill" data-tone={delTag.tone}>
                        {delTag.label}
                      </span>
                    ) : null}
                    {rel ? <span className="pw-subtask-time">{rel}</span> : null}
                  </div>
                  {summary ? <div className="pw-subtask-summary">{summary}</div> : null}
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    );
  };

  return (
    <aside
      className="pw-subtasks-pane"
      data-testid="world-session-subtasks-pane"
      aria-label={isEn ? 'Matter coordinators and subtasks' : '事项主控与关联子任务'}
    >
      <div className="pw-subtasks-head">
        <strong>{building.title}</strong>
        {building.groupSummary ? <p className="pw-subtasks-goal">{building.groupSummary}</p> : null}
      </div>
      <div className="pw-subtasks-body">
        {loading && workers.length <= 1 ? (
          <div className="pw-empty-note">
            {isEn ? 'Loading matter subtasks…' : '正在加载事项子任务…'}
          </div>
        ) : (
          <>
            {renderGroup(isEn ? 'Lead Coordinator' : '主控', 'lead', leads)}
            {renderGroup(
              isEn ? 'Active & Attention Subtasks' : '活跃 / 待处理子任务',
              undefined,
              activeSubs,
            )}
            {renderGroup(isEn ? 'Other Subtasks' : '其余子任务', undefined, idleSubs)}
          </>
        )}
      </div>
    </aside>
  );
}
