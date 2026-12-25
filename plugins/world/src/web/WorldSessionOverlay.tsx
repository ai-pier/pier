import { useMemo, useState } from 'react';
import type { PierSessionEmbedClient } from '@ai-pier/react';
import { PierSessionOverlay } from '@ai-pier/react';
import { resolveCharacterIdentity } from '../character-identity.ts';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';

interface WorldSessionOverlayProps {
  sdkClient: PierSessionEmbedClient;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  building: WorldBuilding;
  worker: WorldWorker;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  onBack(): void;
  onClose(): void;
  onActionSettled(): void;
}

export function WorldSessionOverlay({
  sdkClient,
  pushOverlayLayer,
  building,
  worker,
  skin,
  theme,
  isEn,
  onBack,
  onClose,
  onActionSettled,
}: WorldSessionOverlayProps) {
  const [fullscreen, setFullscreen] = useState(false);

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

  return (
    <div
      className="pw-session-overlay-host"
      data-testid="world-session-panel"
      data-fullscreen={fullscreen ? 'true' : undefined}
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
        subtitle={`${building.title} · ${identity.runtimeRoleTitle}`}
        closeOnBackdrop
        onClose={onClose}
        className="pw-session-overlay"
        renderHeader={({ fullscreen: isFull, toggleFullscreen, close }) => (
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
                    ? 'Back to building'
                    : '返回建筑成员列表'
              }
              aria-label={isEn ? 'Back to game' : '返回游戏'}
            >
              ←
            </button>
            <div className="pw-worker-avatar-wrap">
              <WorldCharacterAvatar identity={identity} role={worker.role} skin={skin} size={32} />
            </div>
            <div className="pw-sp-identity">
              <div className="pw-sp-title-row">
                <strong className="pw-sp-title">{worker.title}</strong>
              </div>
              <div className="pw-sp-sub">
                <span>{building.title}</span>
                <span>·</span>
                <span>{identity.runtimeRoleTitle}</span>
                <span>·</span>
                <span>{worker.agentLabel}</span>
                {identity.model.shortLabel ? (
                  <>
                    <span>·</span>
                    <span style={{ color: identity.model.accentColor }}>
                      {identity.model.shortLabel}
                    </span>
                  </>
                ) : null}
              </div>
            </div>
            <div className="pw-sp-actions">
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
                      : '恢复游戏内浮窗'
                    : isEn
                      ? 'Fullscreen session (stay in game)'
                      : '全屏完整会话（不跳出游戏）'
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
