import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PierClient } from '@ai-pier/sdk';
import { PierSessionEmbed } from '@ai-pier/react';
import { resolveCharacterIdentity } from '../character-identity.ts';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';

interface WorldSessionOverlayProps {
  building: WorldBuilding;
  worker: WorldWorker;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  onBack(): void;
  onClose(): void;
  onActionSettled(): void;
}

function readHostAuthToken(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return (
      window.sessionStorage.getItem('ai-pier.token') ||
      window.localStorage.getItem('ai-pier.password-session') ||
      undefined
    );
  } catch {
    return undefined;
  }
}

interface WorldHistoryState {
  pierWorldOverlay?: boolean;
  [key: string]: unknown;
}

export function WorldSessionOverlay({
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
  const pushedHistoryRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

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

  // Keep browser/mobile Back gestures inside Pier World instead of jumping out of the game.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const current = (window.history.state ?? {}) as WorldHistoryState;
    if (!current.pierWorldOverlay) {
      window.history.pushState({ ...current, pierWorldOverlay: true }, '');
      pushedHistoryRef.current = true;
    }
    const handlePopState = () => {
      pushedHistoryRef.current = false;
      onCloseRef.current();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setFullscreen((wasFull) => {
          if (wasFull) return false;
          onCloseRef.current();
          return false;
        });
      }
    };
    window.addEventListener('popstate', handlePopState);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('keydown', handleKeyDown);
      if (pushedHistoryRef.current) {
        pushedHistoryRef.current = false;
        const top = (window.history.state ?? {}) as WorldHistoryState;
        if (top.pierWorldOverlay) {
          const next = { ...top };
          delete next.pierWorldOverlay;
          window.history.replaceState(next, '');
        }
      }
    };
  }, []);

  const dismissOverlay = useCallback((action: () => void) => {
    if (pushedHistoryRef.current) {
      pushedHistoryRef.current = false;
      const top = (window.history.state ?? {}) as WorldHistoryState;
      if (top.pierWorldOverlay) {
        // Strip our marker cleanly without triggering an extra navigation exit.
        const next = { ...top };
        delete next.pierWorldOverlay;
        window.history.replaceState(next, '');
      }
    }
    action();
  }, []);

  const embedClient = useMemo(() => {
    const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';
    const token = readHostAuthToken();
    const credentialedFetch: typeof fetch = (input, init) =>
      fetch(input, { ...init, credentials: 'include' });
    return new PierClient({
      baseUrl,
      ...(token && { token }),
      fetch: credentialedFetch,
    });
  }, []);

  return (
    <section
      className="pw-session-panel"
      data-testid="world-session-panel"
      data-fullscreen={fullscreen ? 'true' : undefined}
      aria-label={worker.title}
    >
      <header className="pw-sp-head">
        <button
          type="button"
          className="pw-icon-btn pw-sp-back-btn"
          data-testid="world-session-back"
          onClick={() => dismissOverlay(fullscreen ? onClose : onBack)}
          title={
            fullscreen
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
            onClick={() => setFullscreen((prev) => !prev)}
            title={
              fullscreen
                ? isEn
                  ? 'Exit fullscreen (stay in game)'
                  : '恢复游戏内浮窗'
                : isEn
                  ? 'Fullscreen session (stay in game)'
                  : '全屏完整会话（不跳出游戏）'
            }
            aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen session'}
          >
            {fullscreen ? '⤡' : '⤢'}
          </button>
          <button
            type="button"
            className="pw-icon-btn"
            data-testid="world-session-close"
            onClick={() => dismissOverlay(onClose)}
            title={isEn ? 'Back to game map' : '返回游戏地图'}
            aria-label={isEn ? 'Close panel' : '关闭面板'}
          >
            ×
          </button>
        </div>
      </header>

      <div className="pw-sp-embed-body">
        <PierSessionEmbed
          client={embedClient}
          sessionId={worker.sessionId}
          mode="auto"
          showHeader={false}
          enableMentions
          enableImages
          enableReplyControls
          enableDeliveryControls
          enableQuestions
          locale={isEn ? 'en' : 'zh'}
          theme={theme}
          className="pw-native-embed"
          onSent={() => onActionSettled()}
        />
      </div>
    </section>
  );
}
