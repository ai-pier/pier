import { useEffect, useState, useSyncExternalStore } from 'react';
import { formatError, type DispatchMode, type MatterSettings } from './api.ts';
import type { MattersWebStore } from './store.ts';

interface ProfileDraft {
  agent: string;
  model: string;
  effort: string;
}

const MODES: Array<{ key: DispatchMode; zh: string; en: string; descZh: string; descEn: string }> =
  [
    {
      key: 'work',
      zh: '执行干活 (work)',
      en: 'Execution (work)',
      descZh: '可写修改代码与验证的正式干活对话',
      descEn: 'Writable implementation and verification tasks',
    },
    {
      key: 'review',
      zh: '只读审查 / 核查 (review)',
      en: 'Read-only review (review)',
      descZh: '只读审查代码、查事实或核对改动',
      descEn: 'Read-only code review and fact checking',
    },
    {
      key: 'plan',
      zh: '独立盲出方案 (plan)',
      en: 'Independent plan (plan)',
      descZh: '只读独立推导方案，不喂主控草稿',
      descEn: 'Read-only blind design from requirements and code baseline',
    },
  ];

function toDraft(settings: MatterSettings): Record<DispatchMode, ProfileDraft> {
  return {
    work: {
      agent: settings.dispatchProfiles.work?.agent ?? '',
      model: settings.dispatchProfiles.work?.model ?? '',
      effort: settings.dispatchProfiles.work?.effort ?? '',
    },
    review: {
      agent: settings.dispatchProfiles.review?.agent ?? '',
      model: settings.dispatchProfiles.review?.model ?? '',
      effort: settings.dispatchProfiles.review?.effort ?? '',
    },
    plan: {
      agent: settings.dispatchProfiles.plan?.agent ?? '',
      model: settings.dispatchProfiles.plan?.model ?? '',
      effort: settings.dispatchProfiles.plan?.effort ?? '',
    },
  };
}

function cleanProfile(draft: ProfileDraft) {
  const agent = draft.agent.trim();
  const model = draft.model.trim();
  const effort = draft.effort.trim();
  if (!agent && !model && !effort) return undefined;
  return {
    ...(agent && { agent }),
    ...(model && { model }),
    ...(effort && { effort }),
  };
}

export function PluginSettingsSlot({ store, isEn }: { store: MattersWebStore; isEn: boolean }) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const runtimes = store.host.getState().runtimes;

  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [autoGroupEnabled, setAutoGroupEnabled] = useState(snap.settings?.autoGroupEnabled ?? true);
  const [granularity, setGranularity] = useState<'project' | 'requirement'>(
    snap.settings?.autoGroupGranularity ?? 'project',
  );
  const [profiles, setProfiles] = useState<Record<DispatchMode, ProfileDraft>>(() =>
    toDraft(
      snap.settings ?? {
        autoGroupEnabled: true,
        autoGroupGranularity: 'project',
        dispatchProfiles: {},
      },
    ),
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadFailed(false);
    setError('');
    void store
      .loadSettingsStrict()
      .then((loaded) => {
        if (!alive) return;
        setAutoGroupEnabled(loaded.autoGroupEnabled);
        setGranularity(loaded.autoGroupGranularity);
        setProfiles(toDraft(loaded));
      })
      .catch((err) => {
        if (!alive) return;
        setLoadFailed(true);
        setError(formatError(err, isEn));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [store, isEn, reloadTick]);

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    setSavedNotice('');
    try {
      const work = cleanProfile(profiles.work);
      const review = cleanProfile(profiles.review);
      const plan = cleanProfile(profiles.plan);
      const saved = await store.saveSettings({
        autoGroupEnabled,
        autoGroupGranularity: granularity,
        dispatchProfiles: {
          ...(work && { work }),
          ...(review && { review }),
          ...(plan && { plan }),
        },
      });
      setAutoGroupEnabled(saved.autoGroupEnabled);
      setGranularity(saved.autoGroupGranularity);
      setProfiles(toDraft(saved));
      setSavedNotice(isEn ? 'Settings saved.' : '配置已保存。');
    } catch (err) {
      setError(formatError(err, isEn));
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="mn-settings" role="status">
        {isEn ? 'Loading settings…' : '正在加载配置…'}
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div className="mn-settings" data-testid="mn-settings-panel">
        <p className="mn-alert" role="alert">
          {error || (isEn ? 'Unable to load settings.' : '无法读取配置，请重试。')}
        </p>
        <div>
          <button
            type="button"
            className="mn-btn"
            onClick={() => setReloadTick((prev) => prev + 1)}
          >
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="mn-settings"
      data-testid="mn-settings-panel"
      onSubmit={(e) => void handleSave(e)}
    >
      <section className="mn-settings-card">
        <div className="mn-settings-row">
          <div>
            <strong>{isEn ? 'Automatic grouping' : '自动归组总开关'}</strong>
            <p className="mn-muted">
              {isEn
                ? 'Save your auto-grouping preference (takes effect when automatic intake routing is active; existing matters are unaffected).'
                : '保存自动归组偏好（自动路由接通后按此配置归组；关闭后不影响已有事项与托管）。'}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoGroupEnabled}
            aria-label={isEn ? 'Automatic grouping' : '自动归组总开关'}
            data-testid="mn-setting-auto-group"
            className="mn-switch"
            onClick={() => {
              setAutoGroupEnabled((prev) => !prev);
              setSavedNotice('');
            }}
          >
            <span className="mn-switch-thumb" aria-hidden="true" />
          </button>
        </div>

        <div className="mn-settings-divider" />

        <div className="mn-settings-block">
          <strong>{isEn ? 'Grouping granularity' : '自动归组粒度'}</strong>
          <p className="mn-muted">
            {isEn
              ? 'Changes apply only to newly created chats and will not reorganize existing matters.'
              : '切换粒度仅对之后新开的对话生效，不会重拆或合并已经建好的老事项。'}
          </p>
          <div
            className="mn-choice-grid"
            role="radiogroup"
            data-testid="mn-setting-granularity"
            aria-label={isEn ? 'Grouping granularity' : '自动归组粒度'}
          >
            <label className={'mn-choice-card' + (granularity === 'project' ? ' is-selected' : '')}>
              <input
                type="radio"
                name="mn-granularity"
                value="project"
                checked={granularity === 'project'}
                onChange={() => {
                  setGranularity('project');
                  setSavedNotice('');
                }}
              />
              <strong>{isEn ? 'By project (default)' : '按项目聚合（默认）'}</strong>
              <small>
                {isEn
                  ? 'Parallel goals in the same project share one matter, memory, and conflict visibility.'
                  : '同一项目的并行需求各自开并列主控，共享项目记忆并互相看见在办任务。'}
              </small>
            </label>

            <label
              className={'mn-choice-card' + (granularity === 'requirement' ? ' is-selected' : '')}
            >
              <input
                type="radio"
                name="mn-granularity"
                value="requirement"
                checked={granularity === 'requirement'}
                onChange={() => {
                  setGranularity('requirement');
                  setSavedNotice('');
                }}
              />
              <strong>{isEn ? 'By requirement' : '按独立需求拆分'}</strong>
              <small>
                {isEn
                  ? 'Create a separate matter for each independent requirement.'
                  : '每个独立需求各自建立单独事项。'}
              </small>
            </label>
          </div>
        </div>
      </section>

      <section className="mn-settings-card">
        <div className="mn-settings-block">
          <strong>
            {isEn ? 'Heterogeneous dispatch preferences (optional)' : '派活异构模型偏好（可选）'}
          </strong>
          <p className="mn-muted">
            {isEn
              ? 'Leave blank to inherit the lead session runtime and model.'
              : '按派发模式指定默认运行时、模型与思考深度；留空即继承当前主控，零配置门槛。'}
          </p>
        </div>

        <div className="mn-profiles-grid">
          {MODES.map((item) => {
            const draft = profiles[item.key];
            const runtimeIds = new Set(runtimes.map((r) => r.id));
            return (
              <div
                key={item.key}
                className="mn-profile-card"
                data-testid={`mn-profile-${item.key}`}
              >
                <div className="mn-profile-head">
                  <strong>{isEn ? item.en : item.zh}</strong>
                  <small>{isEn ? item.descEn : item.descZh}</small>
                </div>
                <div className="mn-profile-fields">
                  <label className="mn-field">
                    <span>{isEn ? 'Runtime' : '运行时'}</span>
                    <select
                      data-testid={`mn-profile-${item.key}-agent`}
                      value={draft.agent}
                      onChange={(e) => {
                        const agent = e.target.value;
                        setProfiles((prev) => ({
                          ...prev,
                          [item.key]: { ...prev[item.key], agent },
                        }));
                        setSavedNotice('');
                      }}
                    >
                      <option value="">{isEn ? 'Inherit lead' : '继承主控'}</option>
                      {runtimes.map((rt) => (
                        <option key={rt.id} value={rt.id}>
                          {rt.label}
                        </option>
                      ))}
                      {draft.agent && !runtimeIds.has(draft.agent) && (
                        <option value={draft.agent}>{draft.agent}</option>
                      )}
                    </select>
                  </label>
                  <label className="mn-field">
                    <span>{isEn ? 'Model' : '模型'}</span>
                    <input
                      type="text"
                      data-testid={`mn-profile-${item.key}-model`}
                      value={draft.model}
                      placeholder={isEn ? 'Inherit lead' : '留空继承主控'}
                      onChange={(e) => {
                        const model = e.target.value;
                        setProfiles((prev) => ({
                          ...prev,
                          [item.key]: { ...prev[item.key], model },
                        }));
                        setSavedNotice('');
                      }}
                    />
                  </label>
                  <label className="mn-field">
                    <span>{isEn ? 'Effort' : '思考深度'}</span>
                    <input
                      type="text"
                      data-testid={`mn-profile-${item.key}-effort`}
                      value={draft.effort}
                      placeholder={isEn ? 'e.g. high' : '例如 high / medium'}
                      onChange={(e) => {
                        const effort = e.target.value;
                        setProfiles((prev) => ({
                          ...prev,
                          [item.key]: { ...prev[item.key], effort },
                        }));
                        setSavedNotice('');
                      }}
                    />
                  </label>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {error && (
        <p className="mn-alert" role="alert">
          {error}
        </p>
      )}
      {savedNotice && (
        <p className="mn-status-ok" role="status" data-testid="mn-settings-saved">
          {savedNotice}
        </p>
      )}

      <div className="mn-settings-footer">
        <button
          type="submit"
          className="mn-btn is-primary"
          data-testid="mn-settings-save"
          disabled={saving}
        >
          {saving ? (isEn ? 'Saving…' : '保存中…') : isEn ? 'Save settings' : '保存配置'}
        </button>
      </div>
    </form>
  );
}
