import { useMemo, useState } from 'react';
import { PierClient } from '@ai-pier/sdk';
import { PierSessionEmbed } from '@ai-pier/react';
import { resolveCharacterIdentity } from '../character-identity.ts';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { getSkinCopy } from './themes.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';

interface WorldSessionOverlayProps {
  building: WorldBuilding;
  worker: WorldWorker;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  onBack(): void;
  onClose(): void;
  onPopoutNative?(sessionId: string): void;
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

export function WorldSessionOverlay({
  building,
  worker,
  skin,
  theme,
  isEn,
  onBack,
  onClose,
  onPopoutNative,
  onActionSettled,
}: WorldSessionOverlayProps) {
  const copy = getSkinCopy(skin, isEn);
  const [expanded, setExpanded] = useState(false);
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
      data-expanded={expanded ? 'true' : undefined}
      aria-label={worker.title}
    >
      <header className="pw-sp-head">
        <button
          type="button"
          className="pw-icon-btn"
          data-testid="world-session-back"
          onClick={onBack}
          title={isEn ? 'Back to building' : '返回建筑成员列表'}
          aria-label={isEn ? 'Back to building' : '返回建筑'}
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
            className="pw-icon-btn pw-sp-expand-btn"
            onClick={() => setExpanded((prev) => !prev)}
            title={
              expanded ? (isEn ? 'Compact width' : '收窄面板') : isEn ? 'Wider view' : '加宽面板'
            }
            aria-label={isEn ? 'Toggle width' : '切换宽度'}
          >
            {expanded ? '⇥' : '⇤'}
          </button>
          {onPopoutNative ? (
            <button
              type="button"
              className="pw-icon-btn"
              data-testid="world-session-popout"
              onClick={() => onPopoutNative(worker.sessionId)}
              title={isEn ? 'Open full thread view' : '在完整会话视图打开'}
              aria-label={isEn ? 'Open full thread' : '打开完整会话'}
            >
              ↗
            </button>
          ) : null}
          <button
            type="button"
            className="pw-icon-btn"
            data-testid="world-session-close"
            onClick={onClose}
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
