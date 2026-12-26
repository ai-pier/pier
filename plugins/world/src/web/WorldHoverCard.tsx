import { resolveCharacterIdentity } from '../character-identity.ts';
import type { WorldSkin } from '../model.ts';
import { getWorkPhaseVisual } from '../work-phase.ts';
import { formatDelegationStatusLabel } from '../world-capability-types.ts';
import type { HoveredWorkerInfo } from './world-canvas.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';

interface WorldHoverCardProps {
  hovered: HoveredWorkerInfo;
  skin: WorldSkin;
  isEn: boolean;
}

export function WorldHoverCard({ hovered, skin, isEn }: WorldHoverCardProps) {
  const id = resolveCharacterIdentity({
    agent: hovered.worker.agent,
    role: hovered.worker.role,
    model: hovered.worker.model,
    modelLabel: hovered.worker.modelLabel,
    effort: hovered.worker.effort,
    skin,
    isEn,
  });

  const workVis =
    hovered.worker.state === 'working'
      ? getWorkPhaseVisual(hovered.worker.workPhase ?? 'build', skin)
      : null;
  const delegationTag = hovered.worker.delegationStatus
    ? formatDelegationStatusLabel(hovered.worker.delegationStatus, isEn)
    : null;

  return (
    <div
      className="pw-hover-card"
      data-testid="world-worker-hover-card"
      style={{
        left: `${Math.max(130, hovered.x)}px`,
        top: `${Math.max(92, hovered.y)}px`,
      }}
    >
      <WorldCharacterAvatar identity={id} role={hovered.worker.role} skin={skin} size={42} />
      <div className="pw-hover-info">
        <div className="pw-hover-title">{hovered.worker.title}</div>
        <div className="pw-hover-role">
          {id.runtimeRoleTitle} ·{' '}
          {workVis
            ? isEn
              ? workVis.actionEn
              : workVis.actionZh
            : delegationTag
              ? delegationTag.label
              : hovered.building.title}
        </div>
        {hovered.worker.goalSummary ? (
          <div className="pw-hover-goal">{hovered.worker.goalSummary}</div>
        ) : null}
        <div className="pw-hover-badges">
          <span className="pw-runtime-pill" style={{ borderColor: id.runtimeColor }}>
            {hovered.worker.agentLabel}
          </span>
          {id.model.shortLabel ? (
            <span
              className="pw-model-pill"
              style={{ borderColor: id.model.accentColor, color: id.model.accentColor }}
            >
              {id.model.tierStars > 0 ? `${'★'.repeat(id.model.tierStars)} ` : ''}
              {id.model.shortLabel}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
