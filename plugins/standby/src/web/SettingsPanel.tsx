import { useState, type DragEvent } from 'react';
import type { StandbyCandidate, StandbyPolicy, StandbyPoolEntry } from '../model.ts';
import { useStandbySnapshot, type StandbyWebStore } from './store.ts';

interface SettingsPanelProps {
  store: StandbyWebStore;
  isEn: boolean;
}

function candidateToPoolEntry(c: StandbyCandidate): StandbyPoolEntry {
  return {
    id: c.id,
    label: c.label,
    agent: c.agent,
    provider: c.provider,
    ...(c.model && { model: c.model }),
    ...(c.effort && { effort: c.effort }),
    ...(c.trustDomain && { trustDomain: c.trustDomain }),
  };
}

export function SettingsPanel({ store, isEn }: SettingsPanelProps) {
  const snap = useStandbySnapshot(store);
  const [saving, setSaving] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | undefined>();
  const [errorMsg, setErrorMsg] = useState<string | undefined>();

  const policy: StandbyPolicy | undefined = snap.policy;

  const commit = async (
    patch: Parameters<StandbyWebStore['savePolicy']>[0],
    savedMessage?: string,
  ) => {
    if (!policy || saving) return;
    setSaving(true);
    setErrorMsg(undefined);
    setNotice(undefined);
    try {
      await store.savePolicy({ ...patch, expectedRevision: policy.revision });
      if (savedMessage) setNotice(savedMessage);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to save changes.'
            : '保存失败，请重试。',
      );
      void store.refresh();
    } finally {
      setSaving(false);
    }
  };

  if (snap.loading && !policy) {
    return (
      <div className="pstb-settings" data-testid="standby-settings-panel">
        <div className="pstb-card">
          <span className="pstb-muted">
            {isEn ? 'Loading standby settings…' : '正在加载自动顶班设置…'}
          </span>
        </div>
      </div>
    );
  }

  if (!policy) {
    return (
      <div className="pstb-settings" data-testid="standby-settings-panel">
        <div className="pstb-card pstb-error-box" role="alert">
          <span>{snap.error || (isEn ? 'Unable to load settings.' : '无法加载设置。')}</span>
          <button type="button" className="pstb-btn" onClick={() => void store.refresh()}>
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      </div>
    );
  }

  const candidateByKey = new Map<string, StandbyCandidate>();
  for (const c of snap.candidates) {
    candidateByKey.set(c.id, c);
    candidateByKey.set(`${c.agent}:${c.provider}`, c);
  }
  const poolKeys = new Set(policy.priorityPool.map((p) => `${p.agent}:${p.provider}`));
  const addableCandidates = snap.candidates.filter(
    (c) => !poolKeys.has(`${c.agent}:${c.provider}`),
  );

  const moveItem = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= policy.priorityPool.length ||
      toIndex >= policy.priorityPool.length
    ) {
      return;
    }
    const next = [...policy.priorityPool];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    void commit({ priorityPool: next }, isEn ? 'Order updated' : '顺位已更新');
  };

  const removeItem = (id: string) => {
    const next = policy.priorityPool.filter((entry) => entry.id !== id);
    void commit({ priorityPool: next }, isEn ? 'Channel removed' : '已移除备用通道');
  };

  const addCandidate = (c: StandbyCandidate) => {
    const next = [...policy.priorityPool, candidateToPoolEntry(c)];
    setPickerOpen(false);
    void commit({ priorityPool: next }, isEn ? 'Backup channel added' : '已添加备用通道');
  };

  const toggleMatter = (matterId: string) => {
    const exists = policy.selectedMatterIds.includes(matterId);
    const next = exists
      ? policy.selectedMatterIds.filter((id) => id !== matterId)
      : [...policy.selectedMatterIds, matterId];
    void commit({ selectedMatterIds: next });
  };

  const handleDragStart = (index: number) => (e: DragEvent<HTMLLIElement>) => {
    setDragIdx(index);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDrop = (targetIndex: number) => (e: DragEvent<HTMLLIElement>) => {
    e.preventDefault();
    if (dragIdx !== null && dragIdx !== targetIndex) {
      moveItem(dragIdx, targetIndex);
    }
    setDragIdx(null);
  };

  return (
    <div className="pstb-settings" data-testid="standby-settings-panel">
      {/* 1. Master switch card */}
      <section className="pstb-card">
        <div className="pstb-head">
          <div className="pstb-copy">
            <h4>{isEn ? 'Auto-switch when quota runs out' : '额度用完时自动换号顶班'}</h4>
            <span className="pstb-muted">
              {isEn
                ? 'Stays invisible normally; only steps in when the current account actually runs out of quota.'
                : '平时无感，只有当前账号真的用完额度才自动接力'}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            className="pstb-switch"
            data-testid="standby-master-toggle"
            aria-checked={policy.enabled}
            aria-label={isEn ? 'Auto-switch when quota runs out' : '额度用完时自动换号顶班'}
            disabled={saving}
            onClick={() =>
              void commit(
                { enabled: !policy.enabled },
                !policy.enabled
                  ? isEn
                    ? 'Auto standby enabled'
                    : '已开启自动顶班'
                  : isEn
                    ? 'Auto standby paused'
                    : '已关闭自动顶班',
              )
            }
          />
        </div>
        {(notice || errorMsg) && (
          <div
            className={errorMsg ? 'pstb-feedback is-error' : 'pstb-feedback is-ok'}
            role={errorMsg ? 'alert' : 'status'}
          >
            {errorMsg || notice}
          </div>
        )}
      </section>

      {/* 2. Linked recipe summary (V5 primary path) + legacy priority pool collapsed */}
      {policy.linkedRecipe && (
        <section className="pstb-card" data-testid="standby-linked-recipe-summary">
          <div className="pstb-head">
            <div className="pstb-copy">
              <h5>{isEn ? 'Linked standby recipe' : '当前关联替补方案'}</h5>
              <span className="pstb-muted">
                {isEn
                  ? `${policy.linkedRecipe.primaryRecipeName ?? policy.linkedRecipe.primaryRecipeId ?? 'Primary'} → ${policy.linkedRecipe.standbyRecipeName ?? policy.linkedRecipe.standbyRecipeId}`
                  : `${policy.linkedRecipe.primaryRecipeName ?? policy.linkedRecipe.primaryRecipeId ?? '当前主力方案'} → ${policy.linkedRecipe.standbyRecipeName ?? policy.linkedRecipe.standbyRecipeId}`}
              </span>
            </div>
            <button
              type="button"
              className="pstb-btn"
              disabled={saving}
              onClick={() =>
                void commit(
                  { linkedRecipe: null },
                  isEn ? 'Unlinked standby recipe' : '已取消关联替补方案',
                )
              }
            >
              {isEn ? 'Unlink' : '取消关联'}
            </button>
          </div>
        </section>
      )}

      <details
        className="pstb-advanced"
        data-testid="standby-legacy-pool-details"
        open={policy.priorityPool.length > 0 && !policy.linkedRecipe}
      >
        <summary>
          <strong>
            {isEn ? 'Advanced: Legacy backup channel pool' : '高级：旧版备用通道顺位池'}
          </strong>
          <span className="pstb-muted">
            {isEn
              ? 'Optional fallback when not using linked collaboration recipes in Quick Config.'
              : '已在「常用配置 → 协作方案」关联替补方案时无需配置此项；仅用于旧版顺位池兼容。'}
          </span>
        </summary>
        <div className="pstb-advanced-body">
          {policy.priorityPool.length === 0 ? (
            <div className="pstb-empty" data-testid="standby-pool-empty">
              {isEn
                ? 'No backup channels added yet. Click below to pick from your available channels.'
                : '还没有配置备用通道，点击下方按钮从本机已有通道中勾选接入。'}
            </div>
          ) : (
            <ul className="pstb-pool-list" data-testid="standby-pool-list">
              {policy.priorityPool.map((entry, idx) => {
                const live =
                  candidateByKey.get(entry.id) ??
                  candidateByKey.get(`${entry.agent}:${entry.provider}`);
                const cooling = live?.status === 'cooling';
                return (
                  <li
                    key={entry.id}
                    className={'pstb-pool-item' + (dragIdx === idx ? ' is-dragging' : '')}
                    data-testid={`standby-pool-item-${idx + 1}`}
                    draggable
                    onDragStart={handleDragStart(idx)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={handleDrop(idx)}
                    onDragEnd={() => setDragIdx(null)}
                  >
                    <span className="pstb-rank" aria-hidden="true">
                      #{idx + 1}
                    </span>
                    <div className="pstb-pool-info">
                      <strong>{entry.label}</strong>
                      <span className="pstb-pool-sub">
                        {entry.model
                          ? `${entry.agent} · ${entry.model}`
                          : `${entry.agent} · ${entry.provider}`}
                      </span>
                    </div>
                    <span
                      className={'pstb-status-pill ' + (cooling ? 'is-cooling' : 'is-available')}
                    >
                      <i aria-hidden="true" />
                      {cooling ? (isEn ? 'Cooling' : '冷却中') : isEn ? 'Available' : '可用'}
                    </span>
                    <div className="pstb-item-controls">
                      <button
                        type="button"
                        className="pstb-icon-btn"
                        data-testid={`standby-move-up-${idx + 1}`}
                        aria-label={isEn ? 'Move up' : '上移'}
                        title={isEn ? 'Move up' : '上移'}
                        disabled={saving || idx === 0}
                        onClick={() => moveItem(idx, idx - 1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="pstb-icon-btn"
                        data-testid={`standby-move-down-${idx + 1}`}
                        aria-label={isEn ? 'Move down' : '下移'}
                        title={isEn ? 'Move down' : '下移'}
                        disabled={saving || idx === policy.priorityPool.length - 1}
                        onClick={() => moveItem(idx, idx + 1)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="pstb-icon-btn is-danger"
                        data-testid={`standby-remove-${idx + 1}`}
                        aria-label={isEn ? 'Remove' : '移除'}
                        title={isEn ? 'Remove' : '移除'}
                        disabled={saving}
                        onClick={() => removeItem(entry.id)}
                      >
                        ×
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="pstb-add-wrap">
            <button
              type="button"
              className="pstb-add-btn"
              data-testid="standby-add-channel-btn"
              disabled={saving}
              onClick={() => {
                void store.refresh();
                setPickerOpen((open) => !open);
              }}
            >
              {isEn ? '+ Add backup channel' : '+ 添加备用通道'}
            </button>

            {pickerOpen && (
              <div className="pstb-picker-panel" data-testid="standby-candidate-picker">
                {addableCandidates.length === 0 ? (
                  <span className="pstb-muted">
                    {isEn
                      ? 'All discovered channels are already in the standby list.'
                      : '本机已发现的通道均已加入顶班顺位。'}
                  </span>
                ) : (
                  addableCandidates.map((cand) => (
                    <button
                      key={cand.id}
                      type="button"
                      className="pstb-picker-option"
                      data-testid={`standby-pick-${cand.id}`}
                      onClick={() => addCandidate(cand)}
                    >
                      <div className="pstb-pool-info">
                        <strong>{cand.label}</strong>
                        <span className="pstb-pool-sub">
                          {cand.agentLabel} · {cand.providerLabel}
                        </span>
                      </div>
                      <span
                        className={
                          'pstb-status-pill ' +
                          (cand.status === 'cooling' ? 'is-cooling' : 'is-available')
                        }
                      >
                        <i aria-hidden="true" />
                        {cand.status === 'cooling'
                          ? isEn
                            ? 'Cooling'
                            : '冷却中'
                          : isEn
                            ? 'Available'
                            : '可用'}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </details>

      {/* 3. Scope */}
      <section className="pstb-card">
        <div className="pstb-head">
          <div className="pstb-copy">
            <h5>{isEn ? 'Applies to' : '生效范围'}</h5>
            <span className="pstb-muted">
              {isEn
                ? 'You can also switch manually anytime from a conversation header.'
                : '默认覆盖全部事项主控与船长，普通对话也可随时在右上角手动换号。'}
            </span>
          </div>
          <div className="pstb-segment" role="radiogroup" aria-label={isEn ? 'Scope' : '生效范围'}>
            <button
              type="button"
              role="radio"
              aria-checked={policy.scope === 'all_coordinators'}
              data-testid="standby-scope-all"
              disabled={saving}
              onClick={() => void commit({ scope: 'all_coordinators' })}
            >
              {isEn ? 'All coordinators & captains' : '全部事项主控与船长'}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={policy.scope === 'selected'}
              data-testid="standby-scope-selected"
              disabled={saving}
              onClick={() => void commit({ scope: 'selected' })}
            >
              {isEn ? 'Selected matters' : '仅指定事项'}
            </button>
          </div>
        </div>

        {policy.scope === 'selected' && (
          <div className="pstb-matter-list" data-testid="standby-matter-selector">
            {snap.matters.length === 0 ? (
              <span className="pstb-muted">
                {isEn ? 'No active coordinator matters found.' : '当前暂无活跃的事项主控或船长。'}
              </span>
            ) : (
              snap.matters.map((m) => {
                const checked = policy.selectedMatterIds.includes(m.id);
                return (
                  <label key={m.id} className="pstb-matter-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={saving}
                      onChange={() => toggleMatter(m.id)}
                    />
                    <span>{m.title}</span>
                  </label>
                );
              })
            )}
          </div>
        )}
      </section>

      {/* 4. Collapsed advanced settings */}
      <details className="pstb-advanced" data-testid="standby-advanced-details">
        <summary>
          <strong>{isEn ? 'Advanced settings' : '高级设置'}</strong>
          <span className="pstb-muted">
            {isEn
              ? 'Safe defaults are already active.'
              : '冷静期、恢复提醒方式与合规通道保护默认已按最稳配置开启'}
          </span>
        </summary>
        <div className="pstb-advanced-body">
          <div className="pstb-adv-row">
            <div className="pstb-copy">
              <strong>{isEn ? 'Cooldown before recovery notice' : '恢复冷静期'}</strong>
              <span className="pstb-muted">
                {isEn
                  ? 'Avoids switching back and forth right after failover.'
                  : '切到顶班号后至少稳定等待这段时间，再提醒切回原号。'}
              </span>
            </div>
            <label className="pstb-unit">
              <input
                type="number"
                min={0}
                max={1440}
                defaultValue={policy.hysteresisMinutes}
                key={`hyst-${policy.revision}-${policy.hysteresisMinutes}`}
                disabled={saving}
                onBlur={(e) => {
                  const val = Math.max(0, Math.min(1440, Math.trunc(Number(e.target.value) || 0)));
                  if (val !== policy.hysteresisMinutes) {
                    void commit({ hysteresisMinutes: val });
                  }
                }}
              />
              <span>{isEn ? 'min' : '分钟'}</span>
            </label>
          </div>

          <div className="pstb-adv-row">
            <div className="pstb-copy">
              <strong>{isEn ? 'When original channel recovers' : '原号恢复后'}</strong>
              <span className="pstb-muted">
                {isEn
                  ? 'Never interrupts an active reply.'
                  : '绝不在回复中途打断，仅在对话空闲时生效。'}
              </span>
            </div>
            <div className="pstb-segment" role="radiogroup">
              <button
                type="button"
                role="radio"
                aria-checked={policy.returnMode === 'confirm'}
                disabled={saving}
                onClick={() => void commit({ returnMode: 'confirm' })}
              >
                {isEn ? 'Remind me to switch back' : '空闲提醒我点一下切回'}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={policy.returnMode === 'auto_idle'}
                disabled={saving}
                onClick={() => void commit({ returnMode: 'auto_idle' })}
              >
                {isEn ? 'Auto-return when idle' : '空闲自动切回'}
              </button>
            </div>
          </div>

          <div className="pstb-adv-row">
            <div className="pstb-copy">
              <strong>{isEn ? 'Compliance channel protection' : '同安全域合规保护'}</strong>
              <span className="pstb-muted">
                {isEn
                  ? 'Keep internal workspace sessions inside internal channels only.'
                  : '内部工作通道仅允许在同安全域合规通道之间自动顶班。'}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              className="pstb-switch"
              aria-checked={policy.strictTrustDomain}
              aria-label={isEn ? 'Compliance channel protection' : '同安全域合规保护'}
              disabled={saving}
              onClick={() => void commit({ strictTrustDomain: !policy.strictTrustDomain })}
            />
          </div>
        </div>
      </details>
    </div>
  );
}
