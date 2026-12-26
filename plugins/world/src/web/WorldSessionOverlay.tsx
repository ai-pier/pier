import { useMemo, useState } from 'react';
import type { PierSessionEmbedClient } from '@ai-pier/react';
import { PierSessionOverlay } from '@ai-pier/react';
import { resolveCharacterIdentity } from '../character-identity.ts';
import type { WorldClient } from '../client.ts';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';
import { WorldSessionSubtasksPane } from './WorldSessionSubtasksPane.tsx';

interface WorldSessionOverlayProps {
  api: WorldClient;
  sdkClient: PierSessionEmbedClient;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  building: WorldBuilding;
  worker: WorldWorker;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  onSwitchWorker(worker: WorldWorker): void;
  onBack(): void;
  onClose(): void;
  onActionSettled(): void;
}

export function WorldSessionOverlay({
  api,
  sdkClient,
  pushOverlayLayer,
  building,
  worker,
  skin,
  theme,
  isEn,
  onSwitchWorker,
  onBack,
  onClose,
  onActionSettled,
}: WorldSessionOverlayProps) {
  const [fullscreen, setFullscreen] = useState(false);
  const [subtasksOpen, setSubtasksOpen] = useState(false);

  const identity = useMemo(
    () =>
      resolveCharacterIdentity({
        agent: worker.agent,
        role: worker.role,
        model: worker.model,
        modelLabel: worker.modelLabel,
        effort: worker.effort,
        skin,
        isEn,
      }),
    [worker.agent, worker.role, worker.model, worker.modelLabel, worker.effort, skin, isEn],
  );

  const relatedCount = Math.max(0, building.totalSessions - 1);
  const hasRelated = building.kind !== 'overflow' && relatedCount > 0;

  return (
    <div
      className="pw-session-overlay-host"
      data-testid="world-session-panel"
      data-fullscreen={fullscreen ? 'true' : undefined}
      data-subtasks-open={subtasksOpen ? 'true' : undefined}
    >
      <PierSessionOverlay
        open
        sessionId={worker.sessionId}
        client={sdkClient}
        fullscreen={fullscreen}
        onFullscreenChange={setFullscreen}
        pushOverlayLayer={pushOverlayLayer}
        theme={theme}
        locale={isEn ? 'en' : 'zh'}
        title={worker.title}
        subtitle={`${building.title} · ${worker.agentLabel}`}
        closeOnBackdrop
        onClose={onClose}
        className="pw-session-overlay"
        renderHeader={({ fullscreen: isFull, toggleFullscreen, close }) => (
          <>
            <header className="pw-sp-head">
              <button
                type="button"
                className="pw-icon-btn pw-sp-back-btn"
                data-testid="world-session-back"
                onClick={isFull ? close : onBack}
                title={
                  isFull
                    ? isEn
                      ? 'Back to Pier World'
                      : '返回游戏地图'
                    : isEn
                      ? 'Back to matter overview'
                      : '返回事项列表'
                }
                aria-label={isEn ? 'Back to game' : '返回游戏'}
              >
                ←
              </button>
              <div className="pw-sp-avatar">
                <WorldCharacterAvatar
                  identity={identity}
                  role={worker.role}
                  skin={skin}
                  size={26}
                />
              </div>
              <div className="pw-sp-identity">
                <div className="pw-sp-title-row">
                  {worker.role === 'lead' ? (
                    <span className="pw-sp-lead-badge">★ {isEn ? 'Lead' : '主控'}</span>
                  ) : null}
                  <strong className="pw-sp-title">{worker.title}</strong>
                </div>
                <div className="pw-sp-sub">
                  <span className="pw-sp-sub-matter">{building.title}</span>
                  <span>·</span>
                  <span>{worker.agentLabel}</span>
                  {identity.model.shortLabel ? (
                    <span className="pw-sp-sub-model">· {identity.model.shortLabel}</span>
                  ) : null}
                </div>
              </div>
              <div className="pw-sp-actions">
                {hasRelated ? (
                  <button
                    type="button"
                    className="pw-tool-btn pw-sp-subtasks-btn"
                    data-testid="world-session-subtasks-toggle"
                    data-active={subtasksOpen ? 'true' : undefined}
                    onClick={() => setSubtasksOpen((prev) => !prev)}
                    title={
                      isEn
                        ? 'Inspect related matter subtasks & switch sessions'
                        : '查看该事项下的关联子任务并切换'
                    }
                  >
                    {isEn ? `Subtasks (${relatedCount})` : `子任务 ${relatedCount}`}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="pw-icon-btn"
                  data-testid="world-session-fullscreen"
                  aria-pressed={isFull}
                  onClick={toggleFullscreen}
                  title={
                    isFull
                      ? isEn
                        ? 'Exit fullscreen (stay in game)'
                        : '恢复浮窗'
                      : isEn
                        ? 'Fullscreen session (stay in game)'
                        : '全屏对话'
                  }
                  aria-label={isFull ? 'Exit fullscreen' : 'Fullscreen session'}
                >
                  {isFull ? '⤡' : '⤢'}
                </button>
                <button
                  type="button"
                  className="pw-icon-btn"
                  data-testid="world-session-close"
                  onClick={close}
                  title={isEn ? 'Back to game map' : '返回游戏地图'}
                  aria-label={isEn ? 'Close panel' : '关闭面板'}
                >
                  ×
                </button>
              </div>
            </header>

            {subtasksOpen && hasRelated ? (
              <WorldSessionSubtasksPane
                api={api}
                building={building}
                activeSessionId={worker.sessionId}
                skin={skin}
                isEn={isEn}
                onSwitchWorker={(nextWorker) => {
                  onSwitchWorker(nextWorker);
                  if (typeof window !== 'undefined' && window.innerWidth <= 720) {
                    setSubtasksOpen(false);
                  }
                }}
              />
            ) : null}
          </>
        )}
        embedProps={{
          mode: 'auto',
          showHeader: false,
          enableMentions: true,
          enableImages: true,
          enableReplyControls: true,
          enableDeliveryControls: true,
          enableQuestions: true,
          className: 'pw-native-embed',
          onSent: () => onActionSettled(),
        }}
      />
    </div>
  );
}
