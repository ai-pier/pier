import { useMemo, useState } from 'react';
import { PierClient } from '@ai-pier/sdk';
import { PierSessionEmbed } from '@ai-pier/react';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { getAgentColor, getSkinCopy } from './themes.ts';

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
        <div className="pw-sp-identity">
          <div className="pw-sp-title-row">
            <span
              className="pw-agent-dot"
              style={{ backgroundColor: getAgentColor(worker.agent) }}
            />
            <strong className="pw-sp-title">{worker.title}</strong>
          </div>
          <div className="pw-sp-sub">
            <span>{building.title}</span>
            <span>·</span>
            <span>{worker.role === 'lead' ? copy.leadTitle : copy.workerTitle}</span>
            <span>·</span>
            <span>{worker.agentLabel}</span>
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
