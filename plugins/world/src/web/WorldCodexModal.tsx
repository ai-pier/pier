import { useMemo, useState } from 'react';
import { summarizeCapabilityCards } from '../capabilities.ts';
import {
  RUNTIME_ARCHETYPES,
  RUNTIME_ARCHETYPE_CATALOG,
  resolveCharacterIdentity,
  type CharacterIdentity,
  type RuntimeArchetypeId,
} from '../character-identity.ts';
import type { WorldBuilding, WorldSkin, WorldSnapshot, WorldWorker } from '../model.ts';
import { WorldCharacterAvatar } from './WorldCharacterAvatar.tsx';

export type WorldCodexTab = 'combos' | 'runtimes' | 'capabilities';

interface WorldCodexModalProps {
  snapshot: WorldSnapshot;
  skin: WorldSkin;
  isEn: boolean;
  initialTab?: WorldCodexTab;
  onInspectWorker(building: WorldBuilding, worker: WorldWorker): void;
  onClose(): void;
}

interface DiscoveredCombo {
  codexKey: string;
  agent: string;
  agentLabel: string;
  identity: CharacterIdentity;
  count: number;
  activeCount: number;
  sampleBuilding: WorldBuilding;
  sampleWorker: WorldWorker;
}

const SHOWCASE_MODELS: Readonly<Record<RuntimeArchetypeId, { model: string; label: string }>> = {
  agy: { model: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  claude: { model: 'claude-opus-4', label: 'Claude Opus' },
  codex: { model: 'gpt-5-codex', label: 'GPT-5 Codex' },
  acp: { model: 'claude-sonnet-4', label: 'Claude Sonnet' },
  pi: { model: 'gemini-2.5-flash', label: 'Gemini Flash' },
  zcode: { model: 'deepseek-r1', label: 'DeepSeek R1' },
  custom: { model: 'qwen-2.5-coder', label: 'Qwen Coder' },
};

export function WorldCodexModal({
  snapshot,
  skin,
  isEn,
  initialTab = 'combos',
  onInspectWorker,
  onClose,
}: WorldCodexModalProps) {
  const [tab, setTab] = useState<WorldCodexTab>(initialTab);
  const capabilityCards = useMemo(
    () => summarizeCapabilityCards(snapshot.capabilities, isEn),
    [snapshot.capabilities, isEn],
  );

  const { combos, discoveredRuntimeCounts } = useMemo(() => {
    const comboMap = new Map<string, DiscoveredCombo>();
    const runtimeCounts = new Map<RuntimeArchetypeId, number>();

    for (const building of snapshot.buildings) {
      for (const worker of building.workers) {
        const identity = resolveCharacterIdentity({
          agent: worker.agent,
          role: worker.role,
          model: worker.model,
          modelLabel: worker.modelLabel,
          effort: worker.effort,
          skin,
          isEn,
        });
        runtimeCounts.set(identity.runtimeId, (runtimeCounts.get(identity.runtimeId) ?? 0) + 1);
        const existing = comboMap.get(identity.codexKey);
        if (existing) {
          existing.count += 1;
          if (worker.state === 'working') existing.activeCount += 1;
        } else {
          comboMap.set(identity.codexKey, {
            codexKey: identity.codexKey,
            agent: worker.agent,
            agentLabel: worker.agentLabel,
            identity,
            count: 1,
            activeCount: worker.state === 'working' ? 1 : 0,
            sampleBuilding: building,
            sampleWorker: worker,
          });
        }
      }
    }

    const sortedCombos = [...comboMap.values()].sort((a, b) => {
      if (b.activeCount !== a.activeCount) return b.activeCount - a.activeCount;
      if (b.count !== a.count) return b.count - a.count;
      return b.identity.model.tierStars - a.identity.model.tierStars;
    });

    return { combos: sortedCombos, discoveredRuntimeCounts: runtimeCounts };
  }, [snapshot, skin, isEn]);

  const discoveredCoreCount = RUNTIME_ARCHETYPES.filter(
    (id) => (discoveredRuntimeCounts.get(id) ?? 0) > 0,
  ).length;

  return (
    <div
      className="pw-modal-backdrop"
      data-testid="world-codex-modal"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? 'Crew Codex' : '角色图鉴'}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="pw-modal">
        <div className="pw-modal-head">
          <div>
            <h3 className="pw-modal-title">
              {isEn ? 'Crew Codex · Runtime × Model' : '角色图鉴 · Runtime × 模型形象'}
            </h3>
            <p className="pw-modal-sub">
              {isEn
                ? `${discoveredCoreCount}/${RUNTIME_ARCHETYPES.length} Runtime classes · ${combos.length} live combinations`
                : `已点亮 ${discoveredCoreCount}/${RUNTIME_ARCHETYPES.length} 种 Runtime 职业 · 当前共 ${combos.length} 种模型组合`}
            </p>
          </div>
          <div className="pw-modal-tabs">
            <button
              type="button"
              className="pw-tool-btn"
              data-testid="world-codex-tab-combos"
              data-active={tab === 'combos' ? 'true' : undefined}
              onClick={() => setTab('combos')}
            >
              {isEn ? `Active Roster (${combos.length})` : `已登场组合 (${combos.length})`}
            </button>
            <button
              type="button"
              className="pw-tool-btn"
              data-testid="world-codex-tab-runtimes"
              data-active={tab === 'runtimes' ? 'true' : undefined}
              onClick={() => setTab('runtimes')}
            >
              {isEn ? 'Profession Guide' : '全职业图鉴'}
            </button>
            <button
              type="button"
              className="pw-tool-btn"
              data-testid="world-codex-tab-capabilities"
              data-active={tab === 'capabilities' ? 'true' : undefined}
              onClick={() => setTab('capabilities')}
            >
              {isEn ? 'Capabilities' : '能力状态'}
            </button>
            <button
              type="button"
              className="pw-icon-btn"
              onClick={onClose}
              aria-label={isEn ? 'Close' : '关闭'}
            >
              ×
            </button>
          </div>
        </div>

        {tab === 'combos' ? (
          <div className="pw-codex-grid" data-testid="world-codex-combos-grid">
            {combos.length === 0 ? (
              <div className="pw-empty-note">
                {isEn
                  ? 'No active characters yet. Start any session to unlock its figurine!'
                  : '当前世界还没有登场角色，新建任意会话即可点亮对应形象！'}
              </div>
            ) : (
              combos.map((item) => (
                <button
                  key={item.codexKey}
                  type="button"
                  className="pw-codex-card"
                  onClick={() => {
                    onClose();
                    onInspectWorker(item.sampleBuilding, item.sampleWorker);
                  }}
                >
                  <div className="pw-codex-avatar-box">
                    <WorldCharacterAvatar
                      identity={item.identity}
                      role={item.sampleWorker.role}
                      skin={skin}
                      size={52}
                    />
                  </div>
                  <div className="pw-codex-info">
                    <div className="pw-codex-title-row">
                      <strong>{item.identity.runtimeRoleTitle}</strong>
                      <span className="pw-codex-count">×{item.count}</span>
                    </div>
                    <div className="pw-codex-badges">
                      <span
                        className="pw-runtime-pill"
                        style={{ borderColor: item.identity.runtimeColor }}
                      >
                        {item.agentLabel}
                      </span>
                      <span
                        className="pw-model-pill"
                        style={{
                          borderColor: item.identity.model.accentColor,
                          color: item.identity.model.accentColor,
                        }}
                      >
                        {item.identity.model.tierStars > 0
                          ? `${'★'.repeat(item.identity.model.tierStars)} `
                          : ''}
                        {item.identity.model.shortLabel || (isEn ? 'Default Model' : '默认模型')}
                      </span>
                    </div>
                    <div className="pw-codex-lore">
                      {item.identity.runtimeGearSummary}
                      {item.activeCount > 0
                        ? isEn
                          ? ` · ${item.activeCount} active`
                          : ` · ${item.activeCount} 位干活中`
                        : ''}
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>
        ) : tab === 'capabilities' ? (
          <div className="pw-cap-list" data-testid="world-capabilities-list">
            {capabilityCards.map((cap) => (
              <div
                key={cap.id}
                className="pw-cap-card"
                data-cap-id={cap.id}
                data-active={cap.active ? 'true' : 'false'}
              >
                <div className="pw-cap-card-head">
                  <strong>{cap.title}</strong>
                  <span className="pw-cap-tag" data-active={cap.active ? 'true' : 'false'}>
                    {cap.statusTag}
                  </span>
                </div>
                <p className="pw-cap-detail">{cap.detail}</p>
              </div>
            ))}
          </div>
        ) : (
          <div className="pw-codex-grid" data-testid="world-codex-runtimes-grid">
            {RUNTIME_ARCHETYPES.map((runtimeId) => {
              const def = RUNTIME_ARCHETYPE_CATALOG[runtimeId];
              const count = discoveredRuntimeCounts.get(runtimeId) ?? 0;
              const showcase = SHOWCASE_MODELS[runtimeId];
              const previewIdentity = resolveCharacterIdentity({
                agent: runtimeId === 'custom' ? 'custom-agent' : runtimeId,
                role: 'member',
                model: showcase.model,
                modelLabel: showcase.label,
                skin,
                isEn,
              });
              return (
                <div
                  key={runtimeId}
                  className="pw-codex-card pw-codex-guide-card"
                  data-discovered={count > 0 ? 'true' : 'false'}
                >
                  <div className="pw-codex-avatar-box">
                    <WorldCharacterAvatar
                      identity={previewIdentity}
                      role="member"
                      skin={skin}
                      size={52}
                    />
                  </div>
                  <div className="pw-codex-info">
                    <div className="pw-codex-title-row">
                      <strong>{previewIdentity.runtimeRoleTitle}</strong>
                      <span className="pw-codex-count">
                        {count > 0 ? `×${count}` : isEn ? 'Unseen' : '待点亮'}
                      </span>
                    </div>
                    <div className="pw-codex-badges">
                      <span className="pw-runtime-pill" style={{ borderColor: def.accentColor }}>
                        {runtimeId === 'custom'
                          ? isEn
                            ? 'Any Custom Runtime'
                            : '任意第三方 Runtime'
                          : runtimeId}
                      </span>
                      <span
                        className="pw-model-pill"
                        style={{
                          borderColor: previewIdentity.model.accentColor,
                          color: previewIdentity.model.accentColor,
                        }}
                      >
                        {previewIdentity.model.tierStars > 0
                          ? `${'★'.repeat(previewIdentity.model.tierStars)} `
                          : ''}
                        {showcase.label}
                      </span>
                    </div>
                    <div className="pw-codex-lore">{previewIdentity.runtimeGearSummary}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
